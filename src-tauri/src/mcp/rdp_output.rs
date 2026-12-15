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

pub(super) fn completed(history: &Recorder, p: &Prompt, command: &str) -> Option<String> {
    // The history worker processes data asynchronously. Usually the next
    // prompt is ready on the first pass. Never wait under a capture lock.
    let deadline = Instant::now() + Duration::from_millis(100);
    let from = p.row.saturating_sub(u64::from(p.include_previous));
    loop {
        let info = history.info();
        let count = (info.end + info.tail).checked_sub(from)?;
        if info.first > from || count > u64::from(MAX_LINES) {
            return None;
        }
        if count >= 2 && history.backlog() == 0 {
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

    #[test]
    fn late_cursor_addressed_output_after_exit_is_recovered() {
        let history = Recorder::new(119, 42, HistoryLimits::default(), None, "rdp-cursor");
        history.feed(b"old\r\nPS C:\\> ");
        wait_for_input(&history);
        let before = anchor(&history, "test").unwrap();
        history.feed(b"test\r\n\x1b]133;C\x07\x1b]133;D;0\x07");
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(12));
                history.feed("\x1b[3;1H中文回显-42\x1b[4;1HPS C:\\> ".as_bytes());
            });
            assert_eq!(
                completed(&history, &before, "test").as_deref(),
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
        assert_eq!(completed(&history, &p, "slow").as_deref(), Some("NX-W1-B"));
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
        assert_eq!(completed(&history, &p, cmd).as_deref(), Some("NX-W1-B"));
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
            completed(&history, &before, "test").as_deref(),
            Some(expected.as_str())
        );
    }
}
