//! Snapshot the live VT grid in the same queue as output, resizes and clears.
//! Only the read plan is made on the worker. Load archived rows on the caller.

use super::{lock, Capture, Msg, ReadPlan, Recorder, MAX_LINES};
use std::sync::mpsc;
use std::time::Duration;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSnapshot {
    pub text: String,
    pub cols: u32,
    pub rows: u32,
    pub cursor_x: u32,
    pub cursor_y: u32,
    pub alternate: bool,
}

pub(super) struct Request {
    scrollback: u32,
    reply: mpsc::Sender<(ScreenSnapshot, Option<Scrollback>)>,
}

struct Scrollback {
    first: u64,
    plan: ReadPlan,
}

impl Request {
    pub(super) fn answer(self, state: &Capture) {
        let (screen, first) = state.screen(self.scrollback);
        let end = state.archive.end();
        let plan = (first < end).then(|| Scrollback { first, plan: state.archive.plan(first, end) });
        let _ = self.reply.send((screen, plan));
    }
}

impl Recorder {
    pub(crate) fn screen(&self, scrollback: u32, timeout: Duration) -> Result<ScreenSnapshot, String> {
        let (reply, rx) = mpsc::channel();
        let request = Request { scrollback: scrollback.min(MAX_LINES), reply };
        lock(&self.tx)
            .send(Msg::Screen(request))
            .map_err(|_| "终端历史已停止")?;
        let (mut screen, plan) = rx
            .recv_timeout(timeout)
            .map_err(|_| "后端终端未及时返回屏幕")?;
        if let Some(Scrollback { first, plan }) = plan {
            let mut text = String::new();
            self.collect(&plan, first, u64::MAX, &mut |_, line| {
                text.push_str(&line.text);
                text.push('\n');
            })?;
            text.push_str(&screen.text);
            screen.text = text;
        }
        Ok(screen)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::HistoryLimits;

    fn snapshot(r: &Recorder, rows: u32) -> ScreenSnapshot {
        r.screen(rows, Duration::from_secs(3)).unwrap()
    }

    #[test]
    fn includes_queued_output_resize_clear_and_cursor_addressing() {
        let r = Recorder::new(22, 6, HistoryLimits::default(), None, "grid");
        r.resize(32, 4);
        r.feed("old\r\n  中文\r\n\r\nsame\x1b[2;3H新\x1b[4;6H".as_bytes());
        let s = snapshot(&r, 0);
        assert_eq!((s.cols, s.rows, s.cursor_x, s.cursor_y), (32, 4, 5, 3));
        assert_eq!(s.text, "old\n  新文\n\nsame");
        r.clear();
        assert_eq!(snapshot(&r, 2000).text, "same");
    }

    #[test]
    fn scrollback_counts_logical_lines_and_keeps_a_wrap_across_the_top_whole() {
        let r = Recorder::new(5, 2, HistoryLimits::default(), None, "wrap");
        r.feed("first\r\na中文12345abcdefgh".as_bytes());
        assert_eq!(snapshot(&r, 0).text, "abcdefgh", "only the rows on screen");
        assert_eq!(snapshot(&r, 1).text, "first\na中文12345abcdefgh");
        r.feed(b"\r\nrow2\r\nrow3");
        assert_eq!(snapshot(&r, 0).text, "row2\nrow3");
        assert_eq!(snapshot(&r, 1).text, "a中文12345abcdefgh\nrow2\nrow3");
        assert_eq!(snapshot(&r, 9).text, "first\na中文12345abcdefgh\nrow2\nrow3");
        r.feed(b"\x1b[3J");
        assert_eq!(snapshot(&r, 2000).text, "row2\nrow3");
    }

    #[test]
    fn alternate_screen_excludes_main_buffer_and_history_and_restores_it() {
        let r = Recorder::new(20, 2, HistoryLimits::default(), None, "alternate");
        r.feed(b"before\r\nshell\r\nready");
        r.feed(b"\x1b[?1049h\x1b[Heditor\x1b[2;3H>");
        let s = snapshot(&r, 40);
        assert!(s.alternate);
        assert_eq!((s.cursor_x, s.cursor_y), (3, 1));
        assert_eq!(s.text, "editor\n  >");
        r.feed(b"\x1b[?1049l");
        let s = snapshot(&r, 1);
        assert!(!s.alternate);
        assert_eq!(s.text, "before\nshell\nready");
    }

    #[test]
    fn scrollback_does_not_expose_extra_lines_from_a_compressed_block() {
        let r = Recorder::new(18, 3, HistoryLimits::default(), None, "sealed");
        let lines = (0..2010).map(|i| i.to_string()).collect::<Vec<_>>();
        r.feed(lines.join("\r\n").as_bytes());
        assert_eq!(snapshot(&r, 9).text, lines[1998..].join("\n"));
        assert_eq!(snapshot(&r, u32::MAX).text, lines[7..].join("\n"));
    }
}
