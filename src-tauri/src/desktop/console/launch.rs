//! Starts the console from the remote Run dialog without the user seeing it.
//!
//! The launch opens Run, types the command one character at a time and presses
//! Enter. The RDP loop holds the picture and drops user input during startup
//! ([`Launch::hides_desktop`]). Connecting the host or stopping the launch
//! releases the desktop immediately, with a bounded wait if neither happens.

use std::collections::VecDeque;
use std::time::Duration;

use tokio::time::Instant;

use super::drive;
use crate::desktop::mcp_keys::{combo_events, Combo, Key};
use crate::desktop::InputEvent;

/// The server has accepted the drive. It can finish mounting while we type.
const DELAY: Duration = Duration::from_millis(100);
/// Let Run take focus and select its previous command.
const OPEN_GAP: Duration = Duration::from_millis(1200);
/// Allow the remote Run edit time to consume each Unicode key pair.
const TYPE_GAP: Duration = Duration::from_millis(8);
/// Before pressing Enter after typing the command.
const ENTER_GAP: Duration = Duration::from_millis(150);
/// Give the launcher time to exit. Do not wait for
/// slow drive reads or leave a dialog inaccessible if startup fails.
const SETTLE: Duration = Duration::from_millis(2500);

const WIN: Key = Key { code: "MetaLeft", ch: "" };
const R: Key = Key { code: "KeyR", ch: "r" };
const ENTER: Key = Key { code: "Enter", ch: "" };

/// Typed into the remote Run dialog, and shown in help for a manual start. It
/// starts Windows PowerShell directly (no cmd.exe, so no Security Warning)
/// with a hidden window. Bypass lets the script load from the redirected share
/// under RemoteSigned / Restricted policies; policies enforced by AppLocker /
/// WDAC still apply.
pub(crate) fn command() -> String {
    // Keep the verified Run quoting: the fixed script path has no spaces.
    // -Launch lets the process that owns the Run console return immediately.
    format!(
        r#""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File {} -Launch"#,
        drive::script_path()
    )
}

/// The launch in flight; idle by default.
#[derive(Debug, Default)]
pub(in crate::desktop) struct Launch {
    /// Keys still to send, each with the pause before it.
    steps: VecDeque<(Duration, Vec<InputEvent>)>,
    /// When [`Launch::step`] next has work.
    due: Option<Instant>,
    /// Win+R is out and the launch still holds the desktop.
    hiding: bool,
}

impl Launch {
    /// Starts over. A launch already hiding the desktop keeps it hidden.
    pub(in crate::desktop) fn start(&mut self, now: Instant) {
        self.steps = steps();
        self.due = self.steps.front().map(|(pause, _)| now + *pause);
    }

    pub(in crate::desktop) fn due(&self) -> Option<Instant> {
        self.due
    }

    /// Arm the next timer after writing this step. True only for Enter,
    /// so the host timeout runs concurrently with the final UI wait.
    pub(in crate::desktop) fn sent(&mut self, now: Instant) -> bool {
        if !self.hiding || self.due.is_some() {
            return false;
        }
        self.due = Some(now + self.steps.front().map_or(SETTLE, |(pause, _)| *pause));
        self.steps.is_empty()
    }

    /// The pane must not show new pictures or send user input to the desktop.
    pub(in crate::desktop) fn hides_desktop(&self) -> bool {
        self.hiding
    }

    /// Drops the rest of the keys and shows the desktop again.
    pub(in crate::desktop) fn cancel(&mut self) {
        *self = Self::default();
    }

    /// The keys due at `now`, if any. `awaiting` is false once the console was
    /// stopped or a host (perhaps started by hand) connected: the rest of the
    /// keys would land in its window. Call [`Self::sent`] after sending nonempty keys.
    pub(in crate::desktop) fn step(&mut self, now: Instant, awaiting: bool) -> Vec<InputEvent> {
        if !self.due.is_some_and(|at| at <= now) {
            return Vec::new();
        }
        if !awaiting {
            self.cancel();
            return Vec::new();
        }
        match self.steps.pop_front() {
            Some((_, keys)) => {
                self.hiding = true;
                self.due = None;
                keys
            }
            // No host yet. Let the user see and handle any error dialog.
            None => {
                self.cancel();
                Vec::new()
            }
        }
    }
}

fn steps() -> VecDeque<(Duration, Vec<InputEvent>)> {
    // Lift what the user still holds: it would join Win+R, and its release is
    // dropped while the desktop is hidden.
    let mut open_run = vec![InputEvent::ReleaseAll];
    open_run.extend(combo_events(&Combo::Keys(vec![WIN, R])));
    let mut steps = VecDeque::from([(DELAY, open_run)]);
    for (i, ch) in command().chars().enumerate() {
        steps.push_back((
            if i == 0 { OPEN_GAP } else { TYPE_GAP },
            vec![InputEvent::Text { text: ch.to_string() }],
        ));
    }
    steps.push_back((ENTER_GAP, combo_events(&Combo::Keys(vec![ENTER]))));
    steps
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    fn codes(events: &[InputEvent]) -> Vec<(&str, bool)> {
        events
            .iter()
            .filter_map(|e| match e {
                InputEvent::Key { code, down, .. } => Some((code.as_str(), *down)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_command_starts_the_script_in_a_hidden_powershell() {
        let command = command();
        assert!(command.starts_with(r#""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe""#));
        assert!(command.contains("-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass"));
        let script = drive::script_path();
        assert!(!script.contains(char::is_whitespace) && !script.contains('"'));
        assert!(command.ends_with(&format!("-File {script} -Launch")));
        let lower = command.to_ascii_lowercase();
        assert!(!lower.contains("cmd.exe") && !lower.contains(".cmd") && !lower.contains("conhost"));
        assert!(!command.chars().any(char::is_control), "one line for the Run dialog");
    }

    #[cfg(windows)]
    #[test]
    fn run_can_separate_the_executable_after_unquoting_the_whole_line() {
        use windows_sys::Win32::Foundation::MAX_PATH;
        use windows_sys::Win32::UI::Shell::{PathRemoveArgsW, PathUnquoteSpacesW};

        for root in [r"C:\WINDOWS", r"D:\Windows Test"] {
            let expanded = command().replace("%SystemRoot%", root);
            let mut line = [0u16; MAX_PATH as usize];
            let units: Vec<_> = expanded.encode_utf16().collect();
            assert!(units.len() < line.len());
            line[..units.len()].copy_from_slice(&units);
            // Model Run stripping outer quotes before splitting off the arguments.
            // SAFETY: both functions shorten a NUL-terminated, writable MAX_PATH buffer.
            unsafe {
                PathUnquoteSpacesW(line.as_mut_ptr());
                PathRemoveArgsW(line.as_mut_ptr());
                PathUnquoteSpacesW(line.as_mut_ptr());
            }
            let end = line.iter().position(|&unit| unit == 0).unwrap();
            assert_eq!(
                String::from_utf16(&line[..end]).unwrap(),
                format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe")
            );
        }
    }

    #[test]
    fn win_r_then_the_command_then_enter_then_the_desktop_again() {
        let now = Instant::now();
        let mut launch = Launch::default();
        assert_eq!(launch.due(), None);
        assert!(!launch.hides_desktop());

        launch.start(now);
        assert_eq!(launch.due(), Some(now + DELAY));
        assert!(!launch.hides_desktop(), "the desktop stays visible until Win+R goes out");
        assert!(launch.step(now + DELAY - MS, true).is_empty());

        let open_run = launch.step(now + DELAY, true);
        assert!(matches!(open_run[0], InputEvent::ReleaseAll), "the user's held keys are lifted first");
        assert_eq!(codes(&open_run), [("MetaLeft", true), ("KeyR", true), ("KeyR", false), ("MetaLeft", false)]);
        assert!(launch.hides_desktop(), "hidden from Win+R on");
        assert!(!launch.sent(now + DELAY));

        let mut at = now + DELAY + OPEN_GAP;
        let mut typed = String::new();
        while typed.len() < command().len() {
            assert_eq!(launch.due(), Some(at));
            let [InputEvent::Text { text }] = &launch.step(at, true)[..] else { panic!("one character") };
            assert_eq!(text.chars().count(), 1);
            typed.push_str(text);
            assert!(launch.hides_desktop());
            assert!(!launch.sent(at));
            at += TYPE_GAP;
        }
        assert_eq!(typed, command());

        at += ENTER_GAP - TYPE_GAP;
        assert_eq!(launch.due(), Some(at));
        assert_eq!(codes(&launch.step(at, true)), [("Enter", true), ("Enter", false)]);
        assert!(at - now < Duration::from_secs(3), "submission budget after the drive is accepted");
        assert!(launch.hides_desktop(), "wait for the launcher to release its console");
        assert!(launch.sent(at));
        assert!(!launch.sent(at), "start the timeout once");

        assert_eq!(launch.due(), Some(at + SETTLE));
        assert!(launch.step(at + SETTLE - MS, true).is_empty());
        assert!(launch.hides_desktop());
        assert!(launch.step(at + SETTLE, true).is_empty());
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);
    }

    #[test]
    fn a_connected_host_releases_the_desktop_without_waiting_for_the_cutoff() {
        let mut launch = Launch::default();
        launch.start(Instant::now());
        while let Some(at) = launch.due() {
            assert!(!launch.step(at, true).is_empty());
            if launch.sent(at) {
                break;
            }
        }
        assert!(launch.hides_desktop());
        launch.cancel(); // the RDP loop has received the host connection
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);
    }

    #[test]
    fn a_stopped_or_connected_console_gets_no_more_keys() {
        let now = Instant::now();
        // Stopped before Win+R: nothing goes out and nothing was hidden.
        let mut launch = Launch::default();
        launch.start(now);
        assert!(launch.step(now + DELAY, false).is_empty());
        assert_eq!(launch.due(), None);

        // Stopped while typing: the desktop shows again at once.
        launch.start(now);
        assert!(!launch.step(now + DELAY, true).is_empty());
        launch.sent(now + DELAY);
        assert!(launch.step(now + DELAY + OPEN_GAP, false).is_empty());
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);

        // A host connected (perhaps started by hand) while hidden.
        launch.start(now);
        assert!(!launch.step(now + DELAY, true).is_empty());
        launch.cancel();
        launch.sent(now + DELAY);
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);
    }

    #[test]
    fn a_delayed_tick_still_sends_only_one_character_then_waits() {
        let mut launch = Launch::default();
        launch.start(Instant::now());
        let mut typed = String::new();
        while let Some(due) = launch.due() {
            // Receiving frames or writing to a slow socket can delay a tick.
            let at = due + Duration::from_millis(400);
            let keys = launch.step(at, true);
            if keys.is_empty() {
                assert!(!launch.hides_desktop());
                break;
            }
            let sent_at = at + Duration::from_millis(150);
            assert!(launch.due().is_none(), "no timer until the write completes");
            assert!(launch.step(sent_at, true).is_empty(), "never catch up with a burst");
            launch.sent(sent_at);
            if let [InputEvent::Text { text }] = &keys[..] {
                assert_eq!(text.chars().count(), 1, "Run must get one character per tick");
                typed.push_str(text);
                assert!(launch.due().unwrap() >= sent_at + TYPE_GAP);
                assert!(launch.step(sent_at + TYPE_GAP - MS, true).is_empty());
            }
        }
        assert_eq!(typed, command());
    }

    #[test]
    fn starting_again_while_hidden_keeps_the_desktop_hidden() {
        let now = Instant::now();
        let mut launch = Launch::default();
        launch.start(now);
        launch.step(now + DELAY, true);
        launch.start(now + DELAY);
        assert!(launch.hides_desktop());
        assert_eq!(launch.due(), Some(now + DELAY + DELAY));
    }
}
