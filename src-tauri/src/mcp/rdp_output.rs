// ConPTY can paint rows with absolute cursor movements and can send OSC 133 D
// before repainting the last row. Use the existing VT renderer, scoped to a
// prompt observed immediately before submission. Never depend on the WebView.
use std::time::{Duration, Instant};

use crate::history::{line::KIND_TEXT, Recorder, MAX_LINES};
use crate::term_capture::rdp_rows::Prompt;

pub(super) fn anchor(history: &Recorder, command: &str) -> Option<Prompt> {
    let info = history.info();
    let row = (info.end + info.tail).checked_sub(1)?;
    let first = row.saturating_sub(1).max(info.first);
    let page = history.lines(first, 2).ok()?;
    let last = page.lines.last()?;
    if page.first != first || last.kind != KIND_TEXT || page.info.end + page.info.tail != row + 1 {
        return None;
    }
    let mut p = Prompt::new(row, &last.text)?;
    p.include_previous = page.lines.len() == 2
        && page.lines[0].kind == KIND_TEXT
        && p.allow_previous(&page.lines[0].text, command);
    Some(p)
}

pub(super) fn rendered(
    history: &Recorder,
    p: &mut Prompt,
    command: &str,
    finished: bool,
) -> Option<String> {
    // The history worker processes data asynchronously. Usually the next
    // prompt is ready on the first pass. Never wait under a capture lock.
    let deadline = Instant::now() + Duration::from_millis(100);
    let from = p.row.saturating_sub(u64::from(p.include_previous));
    let min_rows = if finished { 2 } else { 1 };
    loop {
        let info = history.info();
        let count = (info.end + info.tail).checked_sub(from)?;
        if info.first > from || count > u64::from(MAX_LINES) {
            return None;
        }
        if count >= min_rows && history.backlog() == 0 {
            let page = history.lines(from, count as u32).ok()?;
            if page.first != from || page.lines.iter().any(|l| l.kind != KIND_TEXT) {
                return None;
            }
            if page.first + page.lines.len() as u64 == page.info.end + page.info.tail {
                let text = page
                    .lines
                    .iter()
                    .map(|l| l.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                if !finished {
                    return p.partial(page.first, &text, command);
                }
                if let Some(body) = p.result(page.first, &text, command) {
                    return Some(body.to_owned());
                }
            }
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::HistoryLimits;

    fn wait_for_input(history: &Recorder) {
        let limit = Instant::now() + Duration::from_secs(2);
        while history.backlog() != 0 {
            assert!(Instant::now() < limit);
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// Run with cargo test -p nexterm --lib bundled_host_output -- --ignored --nocapture
    /// on x64 Windows. Real host byte streams, without a remote login.
    #[cfg(all(windows, target_arch = "x86_64"))]
    #[test]
    #[ignore]
    fn bundled_host_output_preserves_scrollback_and_interactive_results() {
        use crate::term_capture::{Capture, CaptureMode, ShellTracker};
        use std::{
            path::Path,
            process::Command,
            sync::{Arc, Mutex},
        };

        let dir = tempfile::tempdir().unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/test-rdp-conpty.ps1");
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(script)
            .arg("-TraceDirectory")
            .arg(dir.path())
            .status()
            .unwrap();
        assert!(status.success());

        let load = |name: &str| std::fs::read(dir.path().join(format!("{name}.bin"))).unwrap();
        let pane = "rdp-bundled-host";
        let history = crate::history::ensure(pane, 120, 30).unwrap();
        let mut tracker = ShellTracker::default();
        let feed = |shell: &mut ShellTracker, bytes: &[u8]| {
            for chunk in bytes.chunks(512) {
                history.feed(chunk);
                shell.feed(chunk, Instant::now());
            }
            wait_for_input(&history);
        };
        let arm = |command: &str| {
            let mut c = Capture::new(CaptureMode::Command, Instant::now());
            c.rdp_command = Some(command.into());
            c.rdp_prompt = Some(anchor(&history, command).expect("prompt before command"));
            Arc::new(Mutex::new(c))
        };
        feed(&mut tracker, &load("bundled-start"));
        history.resize(119, 42);
        feed(&mut tracker, &load("bundled-size"));
        feed(&mut tracker, &load("rows"));
        let rows = (1..=80)
            .map(|i| format!("SCROLL-{i:03}"))
            .collect::<Vec<_>>()
            .join("\n");
        let screen = || history.screen(120, Duration::from_secs(2)).unwrap().text;
        assert!(screen().contains(&rows));

        let long = r#""WRAPPED-A"; Start-Sleep -Seconds 2; "WRAPPED-B"; Start-Sleep -Seconds 2; "WRAPPED-C"; "done""#;
        let cap = arm(long);
        tracker.capture = Some(cap.clone());
        let bytes = load("wrapped");
        let mut rest = bytes.as_slice();
        // Take partial output at each pause, then the completed result.
        for expected in ["WRAPPED-A", "WRAPPED-B", "WRAPPED-C\ndone"] {
            let end = if expected.contains('\n') {
                rest.len()
            } else {
                let marker = format!("{expected}\r\n");
                rest.windows(marker.len())
                    .position(|s| s == marker.as_bytes())
                    .unwrap()
                    + marker.len()
            };
            feed(&mut tracker, &rest[..end]);
            rest = &rest[end..];
            assert!(screen().contains(&rows), "a previous row was lost");
            let text = super::super::take_capture_output(pane, &cap, cap.lock().unwrap(), true);
            assert_eq!(text, expected);
        }
        assert_eq!(cap.lock().unwrap().finished, Some(Some(0)));

        let cap = arm(r#"& { $a=Read-Host "q1"; "answer=[$a]"; "line-2"; "line-3" }"#);
        tracker.capture = Some(cap.clone());
        let take = || super::super::take_capture_output(pane, &cap, cap.lock().unwrap(), true);
        feed(&mut tracker, &load("ask"));
        assert_eq!(take(), "q1:");
        feed(&mut tracker, &load("answer"));
        assert_eq!(take(), "q1: yes\nanswer=[yes]\nline-2\nline-3");
        assert!(screen().contains(&rows));
        crate::history::remove(pane);
    }

    #[test]
    fn read_host_timeout_then_answer_recovers_late_rows() {
        use crate::term_capture::{Capture, CaptureMode, ShellTracker};
        use std::sync::{Arc, Mutex};

        let pane = "rdp-test-read-host";
        let history = crate::history::ensure(pane, 119, 42).unwrap();
        history.feed(b"old output\r\nPS C:\\> ");
        wait_for_input(&history);
        let command = r#"$a = Read-Host "q1"; "answer=[$a]"; "line-2"; "line-3""#;
        let mut capture = Capture::new(CaptureMode::Command, Instant::now());
        capture.rdp_command = Some(command.into());
        capture.rdp_prompt = anchor(&history, command);
        let cap = Arc::new(Mutex::new(capture));
        let mut tracker = ShellTracker::default();
        tracker.capture = Some(cap.clone());
        let mut feed = |data: &[u8]| {
            history.feed(data);
            tracker.feed(data, Instant::now());
        };
        let take = || super::super::take_capture_output(pane, &cap, cap.lock().unwrap(), true);

        // ConPTY repaints the typed command and clears a stray character by
        // addressing the cursor. The byte stream alone still reads "q1: P".
        feed(format!("\x1b]133;C\x07{command}\r\nq1: P\x1b[3;5H\x1b[K").as_bytes());
        wait_for_input(&history);
        assert_eq!(
            cap.lock().unwrap().pending_text(),
            format!("{command}\nq1: P")
        );
        let partial = take();
        assert_eq!(take(), "");
        feed(b"yes\x1b]133;D;0\x07");
        assert_eq!(cap.lock().unwrap().finished, Some(Some(0)));
        let result = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(12));
                history.feed(b"\r\nanswer=[yes]\r\nline-2\r\nline-3\r\nPS C:\\> ");
            });
            take()
        });
        crate::history::remove(pane);
        assert_eq!(result, "q1: yes\nanswer=[yes]\nline-2\nline-3");
        assert_eq!(partial, "q1:");
    }

    #[test]
    fn byte_fragment_fallback_resumes_after_unchanged_rendered_rows() {
        use crate::term_capture::{Capture, CaptureMode};
        use std::sync::{Arc, Mutex};

        let pane = "rdp-test-fragment-fallback";
        let history = crate::history::ensure(pane, 119, 42).unwrap();
        history.feed(b"PS C:\\> ");
        wait_for_input(&history);
        let command = "ask";
        let mut c = Capture::new(CaptureMode::Command, Instant::now());
        c.started = true;
        c.rdp_command = Some(command.into());
        c.rdp_prompt = anchor(&history, command);
        c.raw.extend_from_slice(b"PS C:\\> ask\r\nfirst\r\nq1: P");
        let cap = Arc::new(Mutex::new(c));
        assert_eq!(
            super::super::take_capture_output(pane, &cap, cap.lock().unwrap(), true),
            "first\nq1: P"
        );
        history.feed(b"ask\r\nfirst\r\nq1: yes\r\nanswer=[yes]\r\nPS C:\\> ");
        wait_for_input(&history);
        cap.lock().unwrap().finished = Some(Some(0));
        assert_eq!(
            super::super::take_capture_output(pane, &cap, cap.lock().unwrap(), true),
            "q1: yes\nanswer=[yes]"
        );
        crate::history::remove(pane);
    }

    #[test]
    fn late_cursor_addressed_output_after_exit_is_recovered() {
        let history = Recorder::new(119, 42, HistoryLimits::default(), None, "rdp-cursor");
        history.feed(b"old\r\nPS C:\\> ");
        wait_for_input(&history);
        let mut before = anchor(&history, "test").unwrap();
        history.feed(b"test\r\n\x1b]133;C\x07\x1b]133;D;0\x07");
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(12));
                history.feed("\x1b[3;1H中文回显-42\x1b[4;1HPS C:\\> ".as_bytes());
            });
            assert_eq!(
                rendered(&history, &mut before, "test", true).as_deref(),
                Some("中文回显-42")
            );
        });
    }

    #[test]
    fn shifted_repaint_recovers_completion_without_reusing_a_previous_echo() {
        let history = Recorder::new(119, 8, HistoryLimits::default(), None, "rdp-shift");
        history.feed(b"previous line\r\nPS C:\\> ");
        wait_for_input(&history);
        let mut p = anchor(&history, "slow").unwrap();
        assert!(p.remember("NX-W1-A"));
        history.feed(b"\x1b[1;1HPS C:\\> slow\x1b[K\r\nNX-W1-A\r\nNX-W1-B\r\nPS C:\\> ");
        assert_eq!(
            rendered(&history, &mut p, "slow", true).as_deref(),
            Some("NX-W1-B")
        );
        history.feed(b"again\r\nPS C:\\> ");
        wait_for_input(&history);
        let p = anchor(&history, "again").unwrap();
        assert!(!p.include_previous);
    }

    #[test]
    fn wait_after_silent_command_reads_only_new_output_after_scrolling() {
        let history = Recorder::new(119, 8, HistoryLimits::default(), None, "rdp-silent");
        history.feed(b"PS C:\\> $null = 7*19\r\nPS C:\\> ");
        wait_for_input(&history);
        let cmd = "Write-Output 'NX-W1-A'; Start-Sleep -Seconds 2; Write-Output 'NX-W1-B'";
        let mut p = anchor(&history, cmd).unwrap();
        assert!(p.include_previous);
        assert!(p.remember("NX-W1-A"));
        history.feed(
            format!("\x1b[1;1HPS C:\\> {cmd}\x1b[K\r\nNX-W1-A\r\nNX-W1-B\r\nPS C:\\> ").as_bytes(),
        );
        assert_eq!(
            rendered(&history, &mut p, cmd, true).as_deref(),
            Some("NX-W1-B")
        );
    }

    #[test]
    fn rendered_range_crosses_scrollback_and_reports_only_new_rows() {
        let history = Recorder::new(119, 8, HistoryLimits::default(), None, "rdp-scroll");
        history.feed(b"PS C:\\> test\r\nstale\r\nPS C:\\> ");
        wait_for_input(&history);
        let mut before = anchor(&history, "test").unwrap();
        history.feed(b"test\r\npart1\r\n");
        assert!(before.remember("part1"));
        let expected = (1..=80)
            .map(|i| format!("NX-L{i:03}"))
            .collect::<Vec<_>>()
            .join("\n");
        history.feed(expected.replace('\n', "\r\n").as_bytes());
        history.feed(b"\r\nPS C:\\> ");
        assert_eq!(
            rendered(&history, &mut before, "test", true).as_deref(),
            Some(expected.as_str())
        );
    }
}
