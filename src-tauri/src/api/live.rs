//! A response while it arrives (`api_send`'s `events` channel):
//! - `start`: status and headers, and whether the body is an event stream;
//! - `sse`: the server-sent events of a chunk, batched with flow control (`flow.rs`: acknowledge
//!   `seq` with `api_stream_ack(requestId, seq)`; `{type: "skipped", count}` among the events where
//!   some were left out), with the stream's `lastId` / `retry` for reconnecting;
//! - `body`: the text of a text response as it arrives, decoded in its charset (the first
//!   [`LIVE_BODY_LIMIT`] bytes, then `cut`); the complete body still comes from
//!   `api_response_body`, so spilling large bodies to a file is unchanged;
//! - `progress`: bytes received, every 256 KB.
//!
//! Also the charset of a finished text response ([`body_charset`]), which the viewer decodes with.

use std::sync::{Arc, Mutex};

use nexterm_api::charset::{self, Source};
use nexterm_api::http::{ClientConfig, HttpResponse, ResponseBody};
use nexterm_api::sse::SseParser;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;

use super::flow::{self, Batcher};

/// Bytes of a text body shown while it arrives.
pub const LIVE_BODY_LIMIT: usize = 2 * 1024 * 1024;
const PROGRESS_STEP: u64 = 256 * 1024;

/// Whether a body is text worth showing as such: by `Content-Type`, else by its first bytes.
pub fn textual(content_type: &str, head: &[u8]) -> bool {
    let ct = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if ct.starts_with("text/") || ["json", "xml", "javascript", "ecmascript", "x-www-form-urlencoded", "graphql", "yaml", "csv"].iter().any(|k| ct.contains(k)) {
        return true;
    }
    if ct.starts_with("image/") || ct.starts_with("audio/") || ct.starts_with("video/") || ct.starts_with("font/") || (!ct.is_empty() && ct != "application/octet-stream" && ct.starts_with("application/")) {
        return false;
    }
    let sample = &head[..head.len().min(2048)];
    if sample.contains(&0) {
        return false;
    }
    let control = sample.iter().filter(|&&b| b < 8 || (b > 13 && b < 32 && b != 27)).count();
    control * 10 <= sample.len()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Charset {
    /// WHATWG name (`UTF-8`, `GBK` ...), a `TextDecoder` label.
    pub name: String,
    pub source: Source,
}

/// The charset of a finished response's body, when it is text.
pub fn body_charset(r: &HttpResponse) -> Option<Charset> {
    let head: Vec<u8> = match &r.body {
        ResponseBody::Memory(b) => b[..b.len().min(64 * 1024)].to_vec(),
        ResponseBody::File { path, .. } => {
            use std::io::Read;
            let mut buf = Vec::new();
            std::fs::File::open(path).ok()?.take(64 * 1024).read_to_end(&mut buf).ok()?;
            buf
        }
    };
    let ct = r.header("content-type").unwrap_or("");
    if head.is_empty() || nexterm_api::sse::is_event_stream(ct) || !textual(ct, &head) {
        return None;
    }
    let d = charset::detect(Some(ct), &head);
    Some(Charset { name: d.name().to_string(), source: d.source })
}

struct TextStream {
    decoder: charset::encoding_rs::Decoder,
    taken: usize,
    cut: bool,
}

#[derive(Default)]
struct State {
    content_type: String,
    sse: Option<SseParser>,
    /// `lastId` / `retry` last sent.
    reported: (Option<String>, Option<u64>),
    /// Decided on the first chunk; `None` for a body that is not text.
    text: Option<Option<TextStream>>,
    received: u64,
    progress_at: u64,
}

pub struct LiveStream {
    state: Arc<Mutex<State>>,
    batcher: Arc<Mutex<Batcher>>,
    events: Channel<Value>,
    flow_id: Option<String>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl LiveStream {
    /// Hooks the live events into `client`. `request_id` names the flow the frontend
    /// acknowledges; without one nothing is skipped.
    pub fn attach(client: &mut ClientConfig, events: Channel<Value>, request_id: &str) -> Self {
        let flow_id = (!request_id.is_empty()).then(|| request_id.to_string());
        let batcher = match &flow_id {
            Some(id) => Batcher::new(flow::register(id)),
            None => Batcher::unbounded(),
        };
        let live = LiveStream { state: Arc::new(Mutex::new(State::default())), batcher: Arc::new(Mutex::new(batcher)), events, flow_id };
        let (state, ch) = (Arc::clone(&live.state), live.events.clone());
        client.on_response_start = Some(Arc::new(move |status, headers| {
            let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.clone()).unwrap_or_default();
            let sse = nexterm_api::sse::is_event_stream(&ct);
            *lock(&state) = State { content_type: ct, sse: sse.then(SseParser::new), ..Default::default() };
            let _ = ch.send(json!({ "type": "start", "status": status, "headers": headers, "sse": sse }));
        }));
        let (state, batcher, ch) = (Arc::clone(&live.state), Arc::clone(&live.batcher), live.events.clone());
        client.on_chunk = Some(Arc::new(move |chunk: &[u8]| {
            let mut s = lock(&state);
            if s.sse.is_some() {
                sse_chunk(&mut s, &mut lock(&batcher), &ch, chunk);
            } else {
                text_chunk(&mut s, &ch, chunk);
            }
            s.received += chunk.len() as u64;
            if s.received - s.progress_at >= PROGRESS_STEP {
                s.progress_at = s.received;
                let _ = ch.send(json!({ "type": "progress", "received": s.received }));
            }
        }));
        live
    }

    /// The response ended: report skipped events still unreported, forget the flow.
    pub fn finish(&self) {
        let mut b = lock(&self.batcher);
        if b.skipped() > 0 {
            b.report();
            if let Some((seq, events)) = b.take_events() {
                let _ = self.events.send(json!({ "type": "sse", "seq": seq, "events": events }));
            }
        }
        if let Some(id) = &self.flow_id {
            flow::unregister(id);
        }
    }
}

fn sse_chunk(s: &mut State, b: &mut Batcher, ch: &Channel<Value>, chunk: &[u8]) {
    let Some(parser) = s.sse.as_mut() else { return };
    for ev in parser.push(chunk) {
        let size = ev.data.len() as u64;
        b.message_with(size, || serde_json::to_value(&ev).unwrap_or(Value::Null));
    }
    let now = (parser.last_id().map(str::to_string), parser.retry());
    let changed = now != s.reported;
    let batch = b.take_events();
    if batch.is_none() && !changed {
        return;
    }
    let (seq, events) = batch.unwrap_or_else(|| (b.seq(), Vec::new()));
    let mut msg = json!({ "type": "sse", "seq": seq, "events": events });
    if let Some(id) = &now.0 {
        msg["lastId"] = Value::String(id.clone());
    }
    if let Some(ms) = now.1 {
        msg["retry"] = Value::from(ms);
    }
    s.reported = now;
    let _ = ch.send(msg);
}

fn text_chunk(s: &mut State, ch: &Channel<Value>, chunk: &[u8]) {
    if s.text.is_none() {
        let stream = textual(&s.content_type, chunk).then(|| {
            let d = charset::detect(Some(&s.content_type), chunk);
            TextStream { decoder: d.encoding.new_decoder_with_bom_removal(), taken: 0, cut: false }
        });
        s.text = Some(stream);
    }
    let Some(Some(t)) = s.text.as_mut() else { return };
    if t.cut {
        return;
    }
    let room = LIVE_BODY_LIMIT - t.taken;
    let part = &chunk[..chunk.len().min(room)];
    t.taken += part.len();
    let cut = part.len() < chunk.len() || t.taken >= LIVE_BODY_LIMIT;
    let mut text = String::with_capacity(t.decoder.max_utf8_buffer_length(part.len()).unwrap_or(part.len() * 3));
    let _ = t.decoder.decode_to_string(part, &mut text, cut);
    t.cut = cut;
    if text.is_empty() && !cut {
        return;
    }
    let mut msg = json!({ "type": "body", "text": text });
    if cut {
        msg["cut"] = Value::Bool(true);
    }
    let _ = ch.send(msg);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture() -> (Channel<Value>, Arc<Mutex<Vec<Value>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = Arc::clone(&got);
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                g.lock().unwrap().push(serde_json::from_str(&s).unwrap());
            }
            Ok(())
        });
        (ch, got)
    }

    #[test]
    fn streams_text_in_its_charset_up_to_the_limit() {
        let (ch, got) = capture();
        let mut s = State { content_type: "text/plain; charset=gbk".into(), ..Default::default() };
        let gbk = charset::encoding_rs::GBK.encode("你好世界").0.into_owned();
        // Split inside a character.
        text_chunk(&mut s, &ch, &gbk[..3]);
        text_chunk(&mut s, &ch, &gbk[3..]);
        let text: String = got.lock().unwrap().iter().map(|v| v["text"].as_str().unwrap().to_string()).collect();
        assert_eq!(text, "你好世界");

        let (ch, got) = capture();
        let mut s = State { content_type: "text/plain".into(), ..Default::default() };
        text_chunk(&mut s, &ch, &vec![b'a'; LIVE_BODY_LIMIT - 4]);
        text_chunk(&mut s, &ch, b"0123456789");
        text_chunk(&mut s, &ch, b"more");
        let msgs = got.lock().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1], json!({ "type": "body", "text": "0123", "cut": true }));

        // Not text: nothing live.
        let (ch, got) = capture();
        let mut s = State { content_type: "image/png".into(), ..Default::default() };
        text_chunk(&mut s, &ch, b"\x89PNG\r\n");
        assert!(got.lock().unwrap().is_empty());
    }

    #[test]
    fn batches_events_with_flow_control() {
        let (ch, got) = capture();
        let flow = flow::register("live-test");
        let mut b = Batcher::new(Arc::clone(&flow));
        let mut s = State { content_type: "text/event-stream".into(), sse: Some(SseParser::new()), ..Default::default() };
        let mut stream = String::from("retry: 2000\n");
        for i in 0..1005 {
            stream.push_str(&format!("id: {i}\ndata: {i}\n\n"));
        }
        sse_chunk(&mut s, &mut b, &ch, stream.as_bytes());
        {
            let msgs = got.lock().unwrap();
            assert_eq!(msgs.len(), 1);
            assert_eq!(msgs[0]["events"].as_array().unwrap().len(), 1000);
            assert_eq!((msgs[0]["seq"].as_u64(), msgs[0]["lastId"].as_str(), msgs[0]["retry"].as_u64()), (Some(1000), Some("1004"), Some(2000)));
        }
        // The webview caught up: the skipped count goes before the next event.
        super::flow::api_stream_ack("live-test".into(), 1000);
        sse_chunk(&mut s, &mut b, &ch, b"data: last\n\n");
        let msgs = got.lock().unwrap();
        assert_eq!(msgs[1]["events"][0], json!({ "type": "skipped", "count": 5 }));
        assert_eq!(msgs[1]["events"][1]["data"], "last");
        assert_eq!(msgs[1]["seq"], 1001);
        flow::unregister("live-test");
    }

    #[test]
    fn decides_what_is_text() {
        assert!(textual("application/json; charset=utf-8", b"{}"));
        assert!(textual("application/x-ndjson", b"{}\n"));
        assert!(textual("text/html", b"\0"));
        assert!(!textual("application/octet-stream", b"\x00\x01\x02"));
        assert!(textual("application/octet-stream", b"plain text body"));
        assert!(!textual("application/pdf", b"%PDF-1.7"));
        assert!(!textual("image/png", b"\x89PNG"));
        assert!(textual("", "中文".as_bytes()));
        assert!(!textual("", &[1, 2, 3, 4, 5, 6, 7, 8]));
    }
}
