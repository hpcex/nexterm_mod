//! Server-sent events (`text/event-stream`), parsed incrementally as the body arrives
//! (WHATWG HTML "event stream interpretation").

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SseEvent {
    /// `message` when the stream named none.
    pub event: String,
    pub data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<u64>,
}

#[derive(Debug, Default)]
pub struct SseParser {
    /// Bytes of an unfinished line (UTF-8 may be split between chunks).
    pending: Vec<u8>,
    /// The previous chunk ended with `\r`: a `\n` starting this one belongs to it.
    after_cr: bool,
    event: String,
    data: String,
    has_data: bool,
    last_id: Option<String>,
    retry: Option<u64>,
    /// The reconnection time the stream asked for last (kept; `retry` goes with one event).
    reconnect: Option<u64>,
    bom_checked: bool,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// The last event ID seen (for `Last-Event-ID` when reconnecting); `Some("")` after an
    /// empty `id:` reset it.
    pub fn last_id(&self) -> Option<&str> {
        self.last_id.as_deref()
    }

    /// The reconnection time in milliseconds the stream set with `retry:` (even on a line with
    /// no event after it).
    pub fn retry(&self) -> Option<u64> {
        self.reconnect
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        let mut out = Vec::new();
        let mut data = chunk;
        if !self.bom_checked && !data.is_empty() {
            self.bom_checked = true;
            if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
                data = &data[3..];
            }
        }
        for &b in data {
            if self.after_cr {
                self.after_cr = false;
                if b == b'\n' {
                    continue;
                }
            }
            match b {
                b'\r' => {
                    self.after_cr = true;
                    self.line(&mut out);
                }
                b'\n' => self.line(&mut out),
                _ => self.pending.push(b),
            }
        }
        out
    }

    fn line(&mut self, out: &mut Vec<SseEvent>) {
        let line = String::from_utf8_lossy(&std::mem::take(&mut self.pending)).into_owned();
        if line.is_empty() {
            // Dispatch.
            if self.has_data {
                let mut data = std::mem::take(&mut self.data);
                if data.ends_with('\n') {
                    data.pop();
                }
                out.push(SseEvent {
                    event: if self.event.is_empty() { "message".into() } else { std::mem::take(&mut self.event) },
                    data,
                    id: self.last_id.clone(),
                    retry: self.retry.take(),
                });
            }
            self.event.clear();
            self.data.clear();
            self.has_data = false;
            return;
        }
        if line.starts_with(':') {
            return; // comment
        }
        let (field, value) = match line.find(':') {
            Some(i) => {
                let v = &line[i + 1..];
                (&line[..i], v.strip_prefix(' ').unwrap_or(v))
            }
            None => (line.as_str(), ""),
        };
        match field {
            "event" => self.event = value.to_string(),
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
                self.has_data = true;
            }
            "id" => {
                if !value.contains('\0') {
                    self.last_id = Some(value.to_string());
                }
            }
            "retry" => {
                // Only ASCII digits count (no sign, no spaces).
                if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(n) = value.parse::<u64>() {
                        self.retry = Some(n);
                        self.reconnect = Some(n);
                    }
                }
            }
            _ => {}
        }
    }
}

/// Whether a `Content-Type` is an event stream.
pub fn is_event_stream(content_type: &str) -> bool {
    content_type.split(';').next().is_some_and(|m| m.trim().eq_ignore_ascii_case("text/event-stream"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_across_chunks() {
        let mut p = SseParser::new();
        let mut events = Vec::new();
        let stream = "\u{feff}: comment\nevent: tick\ndata: one\ndata: two\nid: 7\n\ndata:plain\r\n\r\nretry: 3000\ndata: x\n\nid\ndata: y\n\n";
        for chunk in stream.as_bytes().chunks(3) {
            events.extend(p.push(chunk));
        }
        assert_eq!(events.len(), 4);
        assert_eq!(events[0], SseEvent { event: "tick".into(), data: "one\ntwo".into(), id: Some("7".into()), retry: None });
        assert_eq!(events[1].event, "message");
        assert_eq!(events[1].data, "plain");
        assert_eq!(events[1].id.as_deref(), Some("7"));
        assert_eq!(events[2].retry, Some(3000));
        // `id` without a value resets the last ID.
        assert_eq!(events[3].id.as_deref(), Some(""));
        assert!(is_event_stream("text/event-stream; charset=utf-8"));
        assert!(!is_event_stream("text/plain"));
    }

    #[test]
    fn keeps_retry_and_id_for_reconnecting() {
        let mut p = SseParser::new();
        assert_eq!((p.retry(), p.last_id()), (None, None));
        // `retry:` and `id:` count without an event after them; `+5` is not a number.
        assert!(p.push(b"retry: 1500\nid: 41\n\nretry: +5\n\n").is_empty());
        assert_eq!((p.retry(), p.last_id()), (Some(1500), Some("41")));
        let ev = p.push(b"data: x\n\ndata: y\n\n");
        assert_eq!((ev[0].retry, ev[1].retry), (Some(1500), None));
        assert_eq!(p.retry(), Some(1500));
    }

    #[test]
    fn utf8_split_between_chunks() {
        let mut p = SseParser::new();
        let bytes = "data: 日本\n\n".as_bytes();
        let mut events = p.push(&bytes[..8]);
        events.extend(p.push(&bytes[8..]));
        assert_eq!(events[0].data, "日本");
    }
}
