//! Starts the console from the remote Run dialog without the user seeing it.
//!
//! The launch is a fixed list of timed key steps: Win+R, the command in
//! pieces, Enter. From Win+R until the dialog has closed the RDP loop shows no
//! new picture and drops user input ([`Launch::hides_desktop`]), so neither
//! the dialog nor the typed command reaches the pane and no stray key lands in
//! the dialog. The held picture goes out with the loop's next paint. This
//! module owns only the timeline.

use std::collections::VecDeque;
use std::time::Duration;

use tokio::time::Instant;

use super::drive;
use crate::desktop::mcp_keys::{combo_events, split_typed_text, Combo, Key};
use crate::desktop::InputEvent;

/// Before Win+R: let the desktop settle after the drive was accepted.
const DELAY: Duration = Duration::from_millis(1500);
/// Before the first piece of the command and before Enter.
const STEP_GAP: Duration = Duration::from_millis(1200);
/// Between pieces of the command. The whole command in one burst arrived in
/// the Run dialog as fragments in the wrong order; the MCP typer's pieces
/// ([`crate::desktop::mcp_keys::TEXT_CHUNK`]) with this pause arrive intact.
const TYPE_GAP: Duration = Duration::from_millis(20);
/// After Enter: let the Run dialog close before showing the desktop again.
const SETTLE: Duration = Duration::from_millis(500);

const WIN: Key = Key { code: "MetaLeft", ch: "" };
const R: Key = Key { code: "KeyR", ch: "r" };
const ENTER: Key = Key { code: "Enter", ch: "" };

/// Typed into the remote Run dialog, and shown in help for a manual start. It
/// starts Windows PowerShell directly (no cmd.exe, so no Security Warning)
/// with a hidden window. Bypass lets the script load from the redirected share
/// under RemoteSigned / Restricted policies; policies enforced by AppLocker /
/// WDAC still apply.
pub(crate) fn command() -> String {
    format!(
        r#""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{}""#,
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
    /// Win+R is out and the Run dialog has not closed yet.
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
    /// keys would land in its window.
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
                self.due = Some(now + self.steps.front().map_or(SETTLE, |(pause, _)| *pause));
                keys
            }
            // Enter went out SETTLE ago: the dialog has closed.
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
    let (pieces, _) = split_typed_text(&command());
    for (i, piece) in pieces.iter().enumerate() {
        steps.push_back((if i == 0 { STEP_GAP } else { TYPE_GAP }, piece.events()));
    }
    steps.push_back((STEP_GAP, combo_events(&Combo::Keys(vec![ENTER]))));
    steps
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::mcp_keys::TEXT_CHUNK;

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
        assert!(command.ends_with(&format!(r#"-File "{}""#, drive::script_path())));
        let lower = command.to_ascii_lowercase();
        assert!(!lower.contains("cmd.exe") && !lower.contains(".cmd") && !lower.contains("conhost"));
        assert!(!command.chars().any(char::is_control), "one line for the Run dialog");
    }

    #[test]
    fn win_r_then_the_command_in_pieces_then_enter_then_the_desktop_again() {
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

        let mut at = now + DELAY + STEP_GAP;
        let mut typed = String::new();
        while typed.len() < command().len() {
            assert_eq!(launch.due(), Some(at));
            let [InputEvent::Text { text }] = &launch.step(at, true)[..] else { panic!("one text piece") };
            assert!(text.chars().count() <= TEXT_CHUNK);
            typed.push_str(text);
            assert!(launch.hides_desktop());
            at += TYPE_GAP;
        }
        assert_eq!(typed, command());
        assert!(typed.chars().count() > TEXT_CHUNK, "typed in more than one piece");

        at += STEP_GAP - TYPE_GAP;
        assert_eq!(launch.due(), Some(at));
        assert_eq!(codes(&launch.step(at, true)), [("Enter", true), ("Enter", false)]);
        assert!(launch.hides_desktop(), "hidden until the Run dialog has closed");

        assert_eq!(launch.due(), Some(at + SETTLE));
        assert!(launch.step(at + SETTLE - MS, true).is_empty());
        assert!(launch.hides_desktop());
        assert!(launch.step(at + SETTLE, true).is_empty());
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
        assert!(launch.step(now + DELAY + STEP_GAP, false).is_empty());
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);

        // A host connected (perhaps started by hand) while hidden.
        launch.start(now);
        assert!(!launch.step(now + DELAY, true).is_empty());
        launch.cancel();
        assert!(!launch.hides_desktop());
        assert_eq!(launch.due(), None);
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
