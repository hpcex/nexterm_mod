//! One gRPC call on its own HTTP/2 connection: dial through the [`Connector`], TLS with ALPN
//! `h2` (or h2c with prior knowledge), then the request and the response stream. Messages are
//! raw bytes here; [`super::call`] and [`super::reflection`] put types on them.
//!
//! The call runs in a spawned task. Sending goes through a channel that is the request body, so
//! client and bidi streams can send at any time; closing the channel half-closes the stream.
//! Events come back through a bounded channel, which pushes back on the HTTP/2 flow control when
//! nobody reads them. Cancelling, the deadline or dropping the event receiver drops the request,
//! which resets the stream (`RST_STREAM CANCEL`) and closes the connection.

use std::convert::Infallible;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use bytes::Bytes;
use http::header::{CONTENT_TYPE, TE, USER_AGENT};
use http::{HeaderValue, Method, Request, Version};
use http_body::Frame;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::client::conn::http2::SendRequest;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde::Serialize;
use tokio::sync::{mpsc, watch};

use super::frame::{self, Compression, FrameDecoder};
use super::metadata::{self, RequestMetadata};
use super::status::{self, RawStatus};
use super::target::GrpcTarget;
use crate::net::{tls_connect, Connector, TlsInfo, TlsOptions};

const USER_AGENT_VALUE: &str = concat!("nexterm-grpc/", env!("CARGO_PKG_VERSION"));

/// How long connecting took, in milliseconds.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConnectTiming {
    /// Name resolution, when it happened on this machine.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_ms: Option<f64>,
    /// TCP (and the tunnel, when there is one).
    pub connect_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls_ms: Option<f64>,
    /// The protocol's own setup after that: the HTTP/2 handshake (gRPC), the HTTP upgrade
    /// (WebSocket).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handshake_ms: Option<f64>,
}

/// The connection a call went out on, for the timeline.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectInfo {
    /// The route: "直连", "经 prod-bastion" ...
    pub route: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_addr: Option<String>,
    pub timing: ConnectTiming,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsInfo>,
}

pub(crate) enum RawEvent {
    Connected(Box<ConnectInfo>),
    Headers(Vec<(String, String)>),
    /// A message, decompressed.
    Message(Bytes),
    /// The end: trailers, a trailers-only response, or a status we made up (HTTP error,
    /// cancelled, deadline). Always the last event.
    Trailers(RawStatus),
    /// The end: the connection or the protocol failed. Always the last event.
    Error(String),
}

#[derive(Clone)]
pub(crate) struct RawOptions {
    pub deadline: Option<Duration>,
    pub compression: Compression,
    pub tls: TlsOptions,
    pub max_message_size: usize,
    pub authority: Option<String>,
}

/// The sending half of a call. Clones share the stream.
#[derive(Clone)]
pub(crate) struct RawSender {
    body: Arc<Mutex<Option<mpsc::Sender<Bytes>>>>,
    cancel: Canceller,
    compression: Compression,
}

impl RawSender {
    /// Frames and queues one message; waits while the stream cannot take more.
    pub async fn send(&self, message: &[u8]) -> Result<()> {
        let tx = self.body.lock().unwrap().clone().ok_or_else(|| anyhow!("已结束发送，不能再发送消息"))?;
        let framed = frame::encode_frame(message, self.compression)?;
        tx.send(framed).await.map_err(|_| anyhow!("调用已结束，消息没有发出"))
    }

    /// Half-closes the request stream (END_STREAM after what is queued).
    pub fn close(&self) {
        self.body.lock().unwrap().take();
    }

    pub fn cancel(&self) {
        self.close();
        self.cancel.cancel();
    }

    pub fn canceller(&self) -> Canceller {
        self.cancel.clone()
    }
}

#[derive(Clone)]
pub(crate) struct Canceller(Arc<watch::Sender<bool>>);

impl Canceller {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }
}

/// Starts the call in the background.
pub(crate) fn start_raw(
    connector: Arc<dyn Connector>,
    target: GrpcTarget,
    path: String,
    metadata: RequestMetadata,
    opts: RawOptions,
) -> (RawSender, mpsc::Receiver<RawEvent>) {
    let (body_tx, body_rx) = mpsc::channel::<Bytes>(16);
    let (event_tx, event_rx) = mpsc::channel(64);
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let sender = RawSender { body: Arc::new(Mutex::new(Some(body_tx))), cancel: Canceller(Arc::new(cancel_tx)), compression: opts.compression };
    tokio::spawn(drive(connector, target, path, metadata, opts, body_rx, event_tx, cancel_rx));
    (sender, event_rx)
}

#[allow(clippy::too_many_arguments)]
async fn drive(
    connector: Arc<dyn Connector>,
    target: GrpcTarget,
    path: String,
    metadata: RequestMetadata,
    opts: RawOptions,
    body_rx: mpsc::Receiver<Bytes>,
    events: mpsc::Sender<RawEvent>,
    cancel: watch::Receiver<bool>,
) {
    let started = Instant::now();
    let work = run(&*connector, &target, &path, metadata, &opts, body_rx, events.clone(), started);
    let deadline = async {
        match opts.deadline {
            Some(d) => tokio::time::sleep(d).await,
            None => std::future::pending().await,
        }
    };
    let last = tokio::select! {
        last = work => last,
        _ = cancelled(cancel) => RawEvent::Trailers(RawStatus::local(status::CANCELLED, "调用已取消")),
        _ = deadline => RawEvent::Trailers(RawStatus::local(
            status::DEADLINE_EXCEEDED,
            format!("超过截止时间（{}）", fmt_duration(opts.deadline.unwrap_or_default())),
        )),
        _ = events.closed() => return,
    };
    let _ = events.send(last).await;
}

async fn cancelled(mut rx: watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            // Every sender is gone: nobody can cancel any more.
            std::future::pending::<()>().await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run(
    connector: &dyn Connector,
    target: &GrpcTarget,
    path: &str,
    metadata: RequestMetadata,
    opts: &RawOptions,
    body_rx: mpsc::Receiver<Bytes>,
    events: mpsc::Sender<RawEvent>,
    started: Instant,
) -> RawEvent {
    let (mut sender, info) = match connect(connector, target, &opts.tls).await {
        Ok(c) => c,
        Err(e) => return RawEvent::Error(format!("{e:#}")),
    };
    if events.send(RawEvent::Connected(Box::new(info))).await.is_err() {
        return RawEvent::Error(String::new());
    }
    let request = match build_request(target, path, metadata, opts, started, body_rx) {
        Ok(r) => r,
        Err(e) => return RawEvent::Error(format!("{e:#}")),
    };
    let response = match sender.send_request(request).await {
        Ok(r) => r,
        Err(e) => return RawEvent::Error(format!("发送请求失败：{}", error_chain(&e))),
    };
    let (parts, mut body) = response.into_parts();

    // A trailers-only response has the status in its only header block.
    let trailers_only = parts.headers.contains_key("grpc-status");
    if !trailers_only {
        let content_type = parts.headers.get(CONTENT_TYPE).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).unwrap_or_default();
        if parts.status != http::StatusCode::OK || !content_type.starts_with("application/grpc") {
            // Not gRPC at all (a proxy's error page, a plain HTTP server ...).
            let snippet = body_snippet(&mut body).await;
            let (code, mut message) = if parts.status != http::StatusCode::OK {
                (status::from_http_status(parts.status.as_u16()), format!("HTTP {}", parts.status))
            } else {
                (status::UNKNOWN, format!("响应不是 gRPC（content-type: {}）", if content_type.is_empty() { "无" } else { &content_type }))
            };
            if !snippet.is_empty() {
                message.push('：');
                message.push_str(&snippet);
            }
            let mut st = RawStatus::local(code, message);
            st.metadata = metadata::to_pairs(&parts.headers, &[]);
            return RawEvent::Trailers(st);
        }
        if events.send(RawEvent::Headers(metadata::to_pairs(&parts.headers, &[]))).await.is_err() {
            return RawEvent::Error(String::new());
        }
    }

    let encoding = parts.headers.get("grpc-encoding").map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
    let mut decoder = FrameDecoder::new(opts.max_message_size);
    loop {
        match body.frame().await {
            Some(Ok(f)) => match f.into_data() {
                Ok(data) => {
                    decoder.push(&data);
                    loop {
                        match decoder.next_frame() {
                            Ok(Some((compressed, message))) => {
                                let message = if compressed {
                                    match frame::decompress(encoding.as_deref(), &message, opts.max_message_size) {
                                        Ok(m) => m,
                                        Err(e) => return RawEvent::Error(format!("{e:#}")),
                                    }
                                } else {
                                    message
                                };
                                if events.send(RawEvent::Message(message)).await.is_err() {
                                    return RawEvent::Error(String::new());
                                }
                            }
                            Ok(None) => break,
                            Err(e) => return RawEvent::Error(format!("{e:#}")),
                        }
                    }
                }
                Err(f) => {
                    let Ok(trailers) = f.into_trailers() else { continue };
                    if decoder.pending() > 0 {
                        return RawEvent::Error("响应在一条消息的中途结束".into());
                    }
                    return RawEvent::Trailers(RawStatus::from_headers(&trailers).unwrap_or_else(|| {
                        let mut st = RawStatus::local(status::INTERNAL, "响应的 trailers 中没有 grpc-status");
                        st.metadata = metadata::to_pairs(&trailers, &[]);
                        st
                    }));
                }
            },
            Some(Err(e)) => return RawEvent::Error(format!("接收响应失败：{}", error_chain(&e))),
            None => {
                if trailers_only {
                    if let Some(st) = RawStatus::from_headers(&parts.headers) {
                        return RawEvent::Trailers(st);
                    }
                }
                if decoder.pending() > 0 {
                    return RawEvent::Error("响应在一条消息的中途结束".into());
                }
                return RawEvent::Error("服务器没有返回 grpc-status 就结束了响应".into());
            }
        }
    }
}

async fn connect(connector: &dyn Connector, target: &GrpcTarget, tls: &TlsOptions) -> Result<(SendRequest<RequestBody>, ConnectInfo)> {
    let dialed = connector.dial(&target.host, target.port).await?;
    let route = dialed.route.unwrap_or_else(|| connector.describe());
    let mut timing = ConnectTiming { dns_ms: dialed.dns.map(ms), connect_ms: ms(dialed.connect), tls_ms: None, handshake_ms: None };
    let (stream, tls_info) = if target.tls {
        let mut opts = tls.clone();
        opts.alpn = vec!["h2".into()];
        let t = Instant::now();
        let (stream, info) = tls_connect(dialed.stream, &target.host, &opts).await?;
        timing.tls_ms = Some(ms(t.elapsed()));
        if let Some(proto) = info.alpn.as_deref() {
            if proto != "h2" {
                bail!("服务器不支持 HTTP/2（ALPN 协商结果为 {proto}），无法进行 gRPC 调用");
            }
        }
        (stream, Some(info))
    } else {
        (dialed.stream, None)
    };
    let handshake = Instant::now();
    let (sender, connection) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .max_header_list_size(1 << 20)
        .handshake::<_, RequestBody>(TokioIo::new(stream))
        .await
        .map_err(|e| anyhow!("HTTP/2 握手失败：{}", error_chain(&e)))?;
    timing.handshake_ms = Some(ms(handshake.elapsed()));
    // Ends once the request is done and the sender dropped, or when the connection fails.
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok((sender, ConnectInfo { route, remote_addr: dialed.remote_addr, timing, tls: tls_info }))
}

fn build_request(
    target: &GrpcTarget,
    path: &str,
    metadata: RequestMetadata,
    opts: &RawOptions,
    started: Instant,
    body_rx: mpsc::Receiver<Bytes>,
) -> Result<Request<RequestBody>> {
    let authority = metadata.authority.clone().or_else(|| opts.authority.clone()).filter(|a| !a.is_empty()).unwrap_or_else(|| target.authority.clone());
    let scheme = if target.tls { "https" } else { "http" };
    let uri: http::Uri = format!("{scheme}://{authority}{path}").parse().map_err(|_| anyhow!("无效的请求地址：{scheme}://{authority}{path}"))?;
    let mut request = Request::builder().method(Method::POST).uri(uri).version(Version::HTTP_2).body(RequestBody { rx: body_rx })?;
    let headers = request.headers_mut();
    headers.insert(TE, HeaderValue::from_static("trailers"));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/grpc"));
    let ua = match metadata.user_agent.as_deref() {
        Some(u) if !u.is_empty() => format!("{u} {USER_AGENT_VALUE}"),
        _ => USER_AGENT_VALUE.to_string(),
    };
    headers.insert(USER_AGENT, HeaderValue::from_str(&ua).map_err(|_| anyhow!("user-agent 的值无效"))?);
    if let Some(deadline) = opts.deadline {
        let left = deadline.saturating_sub(started.elapsed());
        headers.insert("grpc-timeout", HeaderValue::from_str(&frame::encode_timeout(left)).expect("ascii"));
    }
    if let Some(enc) = opts.compression.header() {
        headers.insert("grpc-encoding", HeaderValue::from_static(enc));
    }
    headers.insert("grpc-accept-encoding", HeaderValue::from_static(frame::ACCEPT_ENCODING));
    let mut last = None;
    for (name, value) in metadata.headers {
        if let Some(n) = name {
            last = Some(n);
        }
        if let Some(n) = &last {
            headers.append(n.clone(), value);
        }
    }
    Ok(request)
}

/// The start of a non-gRPC body, for the error message.
async fn body_snippet(body: &mut Incoming) -> String {
    let mut buf = Vec::new();
    let read = async {
        while buf.len() < 512 {
            match body.frame().await {
                Some(Ok(f)) => {
                    if let Ok(d) = f.into_data() {
                        buf.extend_from_slice(&d);
                    }
                }
                _ => break,
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), read).await;
    let text = String::from_utf8_lossy(&buf[..buf.len().min(512)]).split_whitespace().collect::<Vec<_>>().join(" ");
    text.chars().take(200).collect()
}

/// The request body: whatever the sender queues, until it closes.
pub(crate) struct RequestBody {
    rx: mpsc::Receiver<Bytes>,
}

impl http_body::Body for RequestBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.rx.poll_recv(cx).map(|m| m.map(|b| Ok(Frame::data(b))))
    }
}

/// An error and its causes, without repeating the same text.
fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut out = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        let s = c.to_string();
        if !out.contains(&s) {
            out.push_str(": ");
            out.push_str(&s);
        }
        cur = c.source();
    }
    out
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn fmt_duration(d: Duration) -> String {
    if d.as_millis() < 1000 {
        format!("{} 毫秒", d.as_millis())
    } else {
        format!("{:.1} 秒", d.as_secs_f64())
    }
}
