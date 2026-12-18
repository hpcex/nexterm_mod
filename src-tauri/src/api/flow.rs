//! Flow control of streamed messages (gRPC calls, WebSocket connections, server-sent events) on
//! their way to the webview, in the spirit of `output.rs`: the frontend acknowledges what it has
//! taken in (`api_stream_ack` with the `seq` of the last batch it handled), and while too much is
//! unacknowledged, messages are counted instead of sent. Unlike terminal output the connection is
//! never held up: a fast server keeps being read, the webview gets `skipped` markers ("N messages
//! not shown") once it catches up. Events that change the state (connected, closed, trailers,
//! errors) always go through.
//!
//! Messages go out in batches: `{ "type": "batch", "seq": n, "events": [...] }`, `seq` counting
//! the messages that could have been left out; a skipped run is `{ "type": "skipped", "count": n }`
//! among the events, where the messages were.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, LazyLock, Mutex};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio::sync::Notify;

/// Messages sent and not yet acknowledged; beyond this, messages are skipped.
const WINDOW_MESSAGES: u64 = 1000;
/// Bytes of messages sent and not yet acknowledged (one larger message still goes when nothing
/// is outstanding).
const WINDOW_BYTES: u64 = 16 * 1024 * 1024;
/// Events put in one batch at most.
pub const BATCH_MAX: usize = 256;

/// What the webview owes: a pure counter, for tests.
#[derive(Debug, Default)]
pub struct Window {
    /// Messages sent so far (the `seq` of the last batch).
    sent: u64,
    sent_bytes: u64,
    acked: u64,
    acked_bytes: u64,
    /// `(seq, bytes sent up to it)` of batches not acknowledged yet.
    inflight: VecDeque<(u64, u64)>,
}

impl Window {
    /// The webview took in everything up to `seq`.
    pub fn ack(&mut self, seq: u64) {
        let seq = seq.min(self.sent);
        if seq <= self.acked {
            return;
        }
        self.acked = seq;
        while let Some(&(s, b)) = self.inflight.front() {
            if s > seq {
                break;
            }
            self.acked_bytes = b;
            self.inflight.pop_front();
        }
    }

    /// Whether a message of `bytes` may be sent now (counting `pending` messages / bytes already
    /// put in the batch being built).
    pub fn room(&self, pending: u64, pending_bytes: u64, bytes: u64) -> bool {
        let msgs = self.sent - self.acked + pending;
        let out = self.sent_bytes - self.acked_bytes + pending_bytes;
        msgs == 0 || (msgs < WINDOW_MESSAGES && out + bytes <= WINDOW_BYTES)
    }

    /// A batch with `messages` / `bytes` went out; returns its `seq`.
    pub fn sent(&mut self, messages: u64, bytes: u64) -> u64 {
        if messages > 0 {
            self.sent += messages;
            self.sent_bytes += bytes;
            self.inflight.push_back((self.sent, self.sent_bytes));
        }
        self.sent
    }

    pub fn outstanding(&self) -> u64 {
        self.sent - self.acked
    }
}

pub struct Flow {
    window: Mutex<Window>,
    /// Woken by acknowledgements (to report skipped messages without waiting for the next one).
    acked: Notify,
}

impl Flow {
    fn window(&self) -> std::sync::MutexGuard<'_, Window> {
        self.window.lock().unwrap_or_else(|e| e.into_inner())
    }
}

static FLOWS: LazyLock<Mutex<HashMap<String, Arc<Flow>>>> = LazyLock::new(Default::default);

fn flows() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Flow>>> {
    FLOWS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The flow of a stream (`id`: the stream id, or the request id of a send).
pub fn register(id: &str) -> Arc<Flow> {
    let flow = Arc::new(Flow { window: Mutex::new(Window::default()), acked: Notify::new() });
    flows().insert(id.to_string(), Arc::clone(&flow));
    flow
}

pub fn unregister(id: &str) {
    flows().remove(id);
}

/// The webview handled the messages up to `seq` of stream `id`.
#[tauri::command]
pub fn api_stream_ack(id: String, seq: u64) {
    let flow = flows().get(&id).cloned();
    if let Some(f) = flow {
        f.window().ack(seq);
        f.acked.notify_one();
    }
}

/// Builds the batches of one stream.
pub struct Batcher {
    flow: Arc<Flow>,
    /// No acknowledgements are coming (a caller without a request id): nothing is skipped.
    unbounded: bool,
    events: Vec<Value>,
    /// Messages / bytes in `events` that count against the window.
    messages: u64,
    bytes: u64,
    /// Messages left out since the last `skipped` marker.
    skipped: u64,
}

impl Batcher {
    pub fn new(flow: Arc<Flow>) -> Self {
        Self { flow, unbounded: false, events: Vec::new(), messages: 0, bytes: 0, skipped: 0 }
    }

    /// A batcher that never skips (nobody acknowledges).
    pub fn unbounded() -> Self {
        let flow = Arc::new(Flow { window: Mutex::new(Window::default()), acked: Notify::new() });
        Self { unbounded: true, ..Self::new(flow) }
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// `seq` of the last batch sent.
    pub fn seq(&self) -> u64 {
        self.flow.window().sent
    }

    fn marker(&mut self) {
        if self.skipped > 0 {
            self.events.push(json!({ "type": "skipped", "count": self.skipped }));
            self.skipped = 0;
        }
    }

    /// A message that is left out (counted) while the webview is behind.
    pub fn message(&mut self, ev: Value, bytes: u64) {
        self.message_with(bytes, || ev);
    }

    /// Like `message`, building the value only when it is sent (a flood is not serialized).
    pub fn message_with(&mut self, bytes: u64, ev: impl FnOnce() -> Value) {
        let room = self.unbounded || self.flow.window().room(self.messages, self.bytes, bytes);
        if !room {
            self.skipped += 1;
            return;
        }
        self.marker();
        self.events.push(ev());
        self.messages += 1;
        self.bytes += bytes;
    }

    /// An event that always goes (connection state, the end of the stream).
    pub fn event(&mut self, ev: Value) {
        self.marker();
        self.events.push(ev);
    }

    /// Messages were skipped and the webview has caught up with everything (the batch being
    /// built included): the marker can go, with every message skipped until then in one count.
    pub fn report_due(&self) -> bool {
        self.skipped > 0 && self.messages == 0 && self.flow.window().outstanding() == 0
    }

    /// Waits for an acknowledgement when skipped messages are waiting to be reported (forever
    /// otherwise). Cancel-safe.
    pub fn acked(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let flow = (self.skipped > 0).then(|| Arc::clone(&self.flow));
        async move {
            match flow {
                Some(f) => f.acked.notified().await,
                None => std::future::pending().await,
            }
        }
    }

    /// The events of the batch built so far and its `seq` (`None` when empty); the skipped count
    /// is reported once the webview caught up.
    pub fn take_events(&mut self) -> Option<(u64, Vec<Value>)> {
        if self.report_due() {
            self.marker();
        }
        if self.events.is_empty() {
            return None;
        }
        let seq = self.flow.window().sent(self.messages, self.bytes);
        self.messages = 0;
        self.bytes = 0;
        Some((seq, std::mem::take(&mut self.events)))
    }

    /// The batch built so far, as the value to send (`None` when empty).
    pub fn take(&mut self) -> Option<Value> {
        self.take_events().map(|(seq, events)| json!({ "type": "batch", "seq": seq, "events": events }))
    }

    /// Sends the batch built so far; `Err` when the webview side is gone.
    pub fn flush(&mut self, channel: &Channel<Value>) -> Result<(), ()> {
        match self.take() {
            Some(v) => channel.send(v).map_err(|_| ()),
            None => Ok(()),
        }
    }

    /// Messages skipped and not reported yet (sent with the stream's last batch).
    pub fn skipped(&self) -> u64 {
        self.skipped
    }

    /// Reports the skipped messages now (the stream ended).
    pub fn report(&mut self) {
        self.marker();
    }
}

/// Where a forwarded stream's events come from.
pub trait Source: Send {
    type Event: serde::Serialize + Send;
    /// The next event; `None` once the stream ended. Cancel-safe.
    fn next(&mut self) -> impl std::future::Future<Output = Option<Self::Event>> + Send + '_;
}

impl Source for nexterm_api::grpc::CallEvents {
    type Event = nexterm_api::grpc::CallEvent;
    fn next(&mut self) -> impl std::future::Future<Output = Option<Self::Event>> + Send + '_ {
        nexterm_api::grpc::CallEvents::next(self)
    }
}

impl Source for tokio::sync::mpsc::UnboundedReceiver<nexterm_api::ws::WsEvent> {
    type Event = nexterm_api::ws::WsEvent;
    fn next(&mut self) -> impl std::future::Future<Output = Option<Self::Event>> + Send + '_ {
        self.recv()
    }
}

/// Forwards the events of stream `id` to the webview in acknowledged batches until the stream
/// ends, `last(event)` says it ended, or the webview side is gone. `size(event)`: the size of a
/// message that may be skipped; `None` for events that always go.
pub async fn forward<S: Source>(id: &str, mut src: S, channel: Channel<Value>, size: fn(&S::Event) -> Option<u64>, last: fn(&S::Event) -> bool) {
    use futures_util::FutureExt;
    let mut out = Batcher::new(register(id));
    loop {
        let first = tokio::select! {
            ev = src.next() => ev,
            _ = out.acked() => {
                if out.flush(&channel).is_err() {
                    break;
                }
                continue;
            }
        };
        let mut done = first.is_none();
        let mut next = first;
        // This event and whatever else is ready, as one batch.
        let mut taken = 0;
        while let Some(ev) = next.take() {
            match size(&ev) {
                Some(bytes) => out.message_with(bytes, || serde_json::to_value(&ev).unwrap_or(Value::Null)),
                None => out.event(serde_json::to_value(&ev).unwrap_or(Value::Null)),
            }
            taken += 1;
            if last(&ev) {
                done = true;
                break;
            }
            if taken >= BATCH_MAX || out.len() >= BATCH_MAX {
                break;
            }
            match src.next().now_or_never() {
                Some(Some(e)) => next = Some(e),
                Some(None) => done = true,
                None => {}
            }
        }
        if done {
            out.report();
        }
        if out.flush(&channel).is_err() || done {
            break;
        }
    }
    unregister(id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn batcher() -> Batcher {
        Batcher::new(Arc::new(Flow { window: Mutex::new(Window::default()), acked: Notify::new() }))
    }

    #[test]
    fn window_counts_messages_and_bytes() {
        let mut w = Window::default();
        assert!(w.room(0, 0, WINDOW_BYTES * 2), "one large message goes when nothing is out");
        assert_eq!(w.sent(10, 100), 10);
        assert_eq!(w.sent(5, 50), 15);
        assert_eq!(w.outstanding(), 15);
        w.ack(10);
        assert_eq!((w.outstanding(), w.sent_bytes - w.acked_bytes), (5, 50));
        // Old and future acknowledgements change nothing.
        w.ack(3);
        w.ack(99);
        assert_eq!(w.outstanding(), 0);
        assert!(w.room(WINDOW_MESSAGES - 1, 0, 1));
        assert!(!w.room(WINDOW_MESSAGES, 0, 1));
        w.sent(1, WINDOW_BYTES - 10);
        assert!(w.room(0, 0, 10));
        assert!(!w.room(0, 0, 11));
    }

    #[test]
    fn skips_beyond_the_window_and_reports_after_the_ack() {
        let mut b = batcher();
        for i in 0..WINDOW_MESSAGES + 5 {
            b.message(json!({ "n": i }), 1);
        }
        b.event(json!({ "type": "closed" }));
        let first = b.take().unwrap();
        let events = first["events"].as_array().unwrap();
        assert_eq!(first["seq"], WINDOW_MESSAGES);
        assert_eq!(events.len() as u64, WINDOW_MESSAGES + 2);
        // The marker sits where the messages were left out, before the state event.
        assert_eq!(events[WINDOW_MESSAGES as usize], json!({ "type": "skipped", "count": 5 }));
        assert_eq!(events[WINDOW_MESSAGES as usize + 1]["type"], "closed");
        // Still behind: more messages are counted, nothing to send.
        b.message(json!({ "n": "x" }), 1);
        assert!(b.take().is_none());
        assert_eq!(b.skipped(), 1);
        // After the acknowledgement the count goes out even without a new message.
        b.flow.window().ack(WINDOW_MESSAGES);
        assert!(b.report_due());
        let next = b.take().unwrap();
        assert_eq!(next["events"], json!([{ "type": "skipped", "count": 1 }]));
        assert_eq!(next["seq"], WINDOW_MESSAGES);
    }
}
