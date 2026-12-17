//! The active terminal screen for read_screen, regardless of UI scroll position.
//! With the pane's history the backend VT grid answers: it is queued behind
//! every byte received, so it never lags the connection and does not depend
//! on a covered WebView. Without history, the window showing the pane answers
//! an `mcp-read-screen` event.

use super::{control_error, lock};
use crate::history::Recorder;
pub use crate::history::ScreenSnapshot;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const SCREEN_TIMEOUT: Duration = Duration::from_secs(3);

fn pending() -> &'static Mutex<HashMap<String, mpsc::Sender<ScreenSnapshot>>> {
    static P: OnceLock<Mutex<HashMap<String, mpsc::Sender<ScreenSnapshot>>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

pub fn screen_reply(request_id: &str, snapshot: ScreenSnapshot) {
    if let Some(tx) = lock(pending()).remove(request_id) {
        let _ = tx.send(snapshot);
    }
}

pub(super) fn read_screen(app: &AppHandle, pane: &str, scrollback: u32) -> Result<String, String> {
    let history = crate::history::get(pane);
    let result = snapshot(history.as_deref(), scrollback, |id| {
        app.emit("mcp-read-screen", json!({ "requestId": id, "instanceId": pane, "scrollback": scrollback }))
            .map_err(|err| err.to_string())
    });
    // Control may have been revoked while waiting for the screen.
    if let Some(err) = control_error(pane) {
        return Err(err);
    }
    result.map(|s| format_screen(&s))
}

fn snapshot(
    history: Option<&Recorder>,
    scrollback: u32,
    emit: impl FnOnce(&str) -> Result<(), String>,
) -> Result<ScreenSnapshot, String> {
    if let Some(history) = history {
        return history.screen(scrollback, SCREEN_TIMEOUT);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    lock(pending()).insert(id.clone(), tx);
    let got = emit(&id).and_then(|()| {
        rx.recv_timeout(SCREEN_TIMEOUT)
            .map_err(|_| "读取屏幕超时（窗格所在窗口没有响应）。请将窗口切到前台后重试。".to_string())
    });
    lock(pending()).remove(&id);
    got
}

/// The write has already succeeded. A snapshot failure must not prompt an
/// agent to repeat a command, confirmation or keystroke.
pub(super) fn screen_after_input(app: &AppHandle, pane: &str, sent: &str) -> Result<String, String> {
    if crate::history::get(pane).is_none() {
        // Let the pane's xterm.js receive what just arrived.
        std::thread::sleep(Duration::from_millis(80));
    }
    after_input(pane, sent, read_screen(app, pane, 0))
}

fn after_input(pane: &str, sent: &str, screen: Result<String, String>) -> Result<String, String> {
    match screen {
        Err(err) if control_error(pane).is_none() => Ok(format!(
            "{sent}已发送，未能获取屏幕快照。请勿重复发送，可用 wait_for 或 read_screen 核对。{err}"
        )),
        result => result,
    }
}

fn format_screen(s: &ScreenSnapshot) -> String {
    format!(
        "[屏幕 {}x{}，光标在第 {} 行第 {} 列{}]\n{}",
        s.cols,
        s.rows,
        s.cursor_y.saturating_add(1),
        s.cursor_x.saturating_add(1),
        if s.alternate { "，全屏程序（备用屏幕）" } else { "" },
        s.text.trim_end()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::HistoryLimits;

    fn frontend() -> ScreenSnapshot {
        ScreenSnapshot { text: "viewport".into(), cols: 80, rows: 24, cursor_x: 0, cursor_y: 1, alternate: false }
    }

    #[test]
    fn history_answers_without_asking_the_window() {
        let r = Recorder::new(119, 42, HistoryLimits::default(), None, "backend-screen");
        r.feed(b"PS C:\\> ask\r\nq1: ");
        let s = snapshot(Some(&r), 0, |_| panic!("the window was asked")).unwrap();
        assert_eq!(format_screen(&s), "[屏幕 119x42，光标在第 2 行第 5 列]\nPS C:\\> ask\nq1:");
        r.feed(b"yes\r\nanswer=[yes]\r\nPS C:\\> ");
        let s = snapshot(Some(&r), 0, |_| panic!("the window was asked")).unwrap();
        assert!(s.text.ends_with("q1: yes\nanswer=[yes]\nPS C:\\>"));
    }

    #[test]
    fn without_history_the_window_answers_and_late_replies_are_dropped() {
        let s = snapshot(None, 0, |id| {
            screen_reply(id, frontend());
            Ok(())
        })
        .unwrap();
        assert_eq!(format_screen(&s), "[屏幕 80x24，光标在第 2 行第 1 列]\nviewport");
        let mut previous = String::new();
        let err = snapshot(None, 0, |id| {
            previous = id.to_owned();
            Err("no window".into())
        })
        .unwrap_err();
        assert_eq!(err, "no window");
        assert!(!lock(pending()).contains_key(&previous));
    }

    #[test]
    fn unavailable_screen_does_not_report_a_failed_write_or_ignore_revocation() {
        let pane = "screen-sent";
        let failed = || snapshot(None, 0, |_| Err("no window".into())).map(|s| format_screen(&s));
        crate::mcp::set_control(pane, Some(crate::mcp::ControlMode::Active), "test");
        for what in ["按键", "命令"] {
            let msg = after_input(pane, what, failed()).unwrap();
            assert!(msg.contains("已发送") && msg.contains("请勿重复发送"));
        }
        crate::mcp::forget(pane);
        assert!(after_input(pane, "按键", failed()).is_err());
    }
}
