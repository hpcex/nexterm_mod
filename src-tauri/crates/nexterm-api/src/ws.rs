//! WebSocket client over a [`Connector`]: the handshake runs on the stream we dial (and wrap in
//! TLS for `wss://`), so proxies, SSH jump hosts, remote nodes and saved sessions work like for
//! HTTP. Messages come out as [`WsEvent`]s; [`WsSender`] sends, pings and closes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::http::DomainIdentity;
use crate::net::{tls_connect, Connector, TlsInfo, TlsOptions};

#[derive(Clone, Default)]
pub struct WsOptions {
    /// Handshake headers (after interpolation and auth).
    pub headers: Vec<(String, String)>,
    pub subprotocols: Vec<String>,
    pub insecure: bool,
    pub roots: Vec<Arc<native_tls::Certificate>>,
    pub identities: Vec<DomainIdentity>,
    /// Connecting and the handshake.
    pub timeout: Option<Duration>,
    /// Send a ping this often (0 / none: never).
    pub keepalive: Option<Duration>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WsConnectInfo {
    pub url: String,
    pub status: u16,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subprotocol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsInfo>,
    pub route: String,
    /// Everything up to the open connection (the phases below and what is between them).
    pub connect_ms: f64,
    /// DNS, connect (with the route's tunnel), TLS and the HTTP upgrade.
    pub timing: crate::grpc::ConnectTiming,
    /// When connecting began (Unix milliseconds).
    pub started_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsEvent {
    Message {
        /// `text` or `binary` (`data` is base64 then).
        kind: &'static str,
        data: String,
        size: usize,
        /// Unix milliseconds.
        at: i64,
    },
    Ping {
        at: i64,
    },
    Pong {
        at: i64,
    },
    Closed {
        code: u16,
        reason: String,
        at: i64,
    },
    Error {
        message: String,
        at: i64,
    },
}

enum Out {
    Message(Message),
    Close(u16, String),
}

/// Sends on an open connection.
#[derive(Clone)]
pub struct WsSender {
    tx: mpsc::UnboundedSender<Out>,
}

impl WsSender {
    pub fn send_text(&self, text: &str) -> Result<()> {
        self.tx.send(Out::Message(Message::Text(text.into()))).map_err(|_| anyhow!("连接已关闭"))
    }

    pub fn send_binary(&self, data: Vec<u8>) -> Result<()> {
        self.tx.send(Out::Message(Message::Binary(data.into()))).map_err(|_| anyhow!("连接已关闭"))
    }

    pub fn ping(&self) -> Result<()> {
        self.tx.send(Out::Message(Message::Ping(Vec::new().into()))).map_err(|_| anyhow!("连接已关闭"))
    }

    pub fn close(&self, code: u16, reason: &str) {
        let _ = self.tx.send(Out::Close(code, reason.to_string()));
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }
}

pub struct WsConnection {
    pub info: WsConnectInfo,
    pub sender: WsSender,
    pub events: mpsc::UnboundedReceiver<WsEvent>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

/// `http(s)://` is accepted as `ws(s)://`.
pub fn normalize_url(url: &str) -> Result<Url> {
    let trimmed = url.trim();
    let with_scheme = if trimmed.contains("://") { trimmed.to_string() } else { format!("ws://{trimmed}") };
    let mut u = Url::parse(&with_scheme).with_context(|| format!("无效的 WebSocket 地址：{url}"))?;
    let scheme = match u.scheme() {
        "ws" | "http" => "ws",
        "wss" | "https" => "wss",
        s => bail!("不支持的协议：{s}"),
    };
    let _ = u.set_scheme(scheme);
    Ok(u)
}

pub async fn connect(connector: Arc<dyn Connector>, url: &str, opts: WsOptions) -> Result<WsConnection> {
    let url = normalize_url(url)?;
    let host = url.host_str().ok_or_else(|| anyhow!("地址缺少主机名"))?.to_string();
    let tls = url.scheme() == "wss";
    let port = url.port().unwrap_or(if tls { 443 } else { 80 });
    let started = Instant::now();
    let started_at = now_ms();
    let fut = async {
        let dialed = connector.dial(&host, port).await?;
        let route = dialed.route.unwrap_or_else(|| connector.describe());
        let mut timing = crate::grpc::ConnectTiming { dns_ms: dialed.dns.map(ms), connect_ms: ms(dialed.connect), tls_ms: None, handshake_ms: None };
        let mut stream = dialed.stream;
        let mut tls_info = None;
        if tls {
            let identity = opts.identities.iter().find(|d| d.domain == "*" || d.domain.eq_ignore_ascii_case(&host)).map(|d| d.identity.clone());
            let t = TlsOptions { insecure: opts.insecure, alpn: vec!["http/1.1".into()], identity, roots: opts.roots.clone() };
            let tls_started = Instant::now();
            let (s, info) = tls_connect(stream, &host, &t).await?;
            timing.tls_ms = Some(ms(tls_started.elapsed()));
            stream = s;
            tls_info = Some(info);
        }
        let mut request = url.as_str().into_client_request().context("无效的 WebSocket 地址")?;
        {
            let h = request.headers_mut();
            for (k, v) in &opts.headers {
                let name = http::header::HeaderName::from_bytes(k.trim().as_bytes()).map_err(|_| anyhow!("无效的请求头名称：{k}"))?;
                let value = http::header::HeaderValue::from_bytes(v.as_bytes()).map_err(|_| anyhow!("请求头 {k} 的值含有不允许的字符"))?;
                h.insert(name, value);
            }
            if !opts.subprotocols.is_empty() {
                h.insert(
                    http::header::SEC_WEBSOCKET_PROTOCOL,
                    http::header::HeaderValue::from_str(&opts.subprotocols.join(", ")).map_err(|_| anyhow!("无效的子协议"))?,
                );
            }
            if !h.contains_key(http::header::USER_AGENT) {
                h.insert(http::header::USER_AGENT, http::header::HeaderValue::from_static(concat!("Nexterm/", env!("CARGO_PKG_VERSION"))));
            }
        }
        let request_headers: Vec<(String, String)> =
            request.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
        let config = WebSocketConfig::default().max_message_size(Some(64 << 20)).max_frame_size(Some(16 << 20));
        let upgrade = Instant::now();
        let (ws, response) = tokio_tungstenite::client_async_with_config(request, stream, Some(config))
            .await
            .map_err(|e| match e {
                tokio_tungstenite::tungstenite::Error::Http(resp) => {
                    let body = resp.body().as_ref().map(|b| String::from_utf8_lossy(b).chars().take(300).collect::<String>()).unwrap_or_default();
                    anyhow!("服务器拒绝了 WebSocket 握手：HTTP {} {}", resp.status(), body)
                }
                other => anyhow!("WebSocket 握手失败：{other}"),
            })?;
        timing.handshake_ms = Some(ms(upgrade.elapsed()));
        anyhow::Ok((ws, response, tls_info, request_headers, route, timing))
    };
    let (ws, response, tls_info, request_headers, route, timing) = match opts.timeout.filter(|t| !t.is_zero()) {
        Some(t) => tokio::time::timeout(t, fut).await.map_err(|_| anyhow!("连接超时"))??,
        None => fut.await?,
    };
    let info = WsConnectInfo {
        url: url.to_string(),
        status: response.status().as_u16(),
        request_headers,
        response_headers: response
            .headers()
            .iter()
            .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
            .collect(),
        subprotocol: response.headers().get(http::header::SEC_WEBSOCKET_PROTOCOL).and_then(|v| v.to_str().ok()).map(str::to_string),
        tls: tls_info,
        route,
        connect_ms: ms(started.elapsed()),
        timing,
        started_at,
    };
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Out>();
    let (ev_tx, ev_rx) = mpsc::unbounded_channel::<WsEvent>();
    let (mut sink, mut stream) = ws.split();
    let keepalive = opts.keepalive.filter(|k| !k.is_zero());
    tokio::spawn(async move {
        let mut ticker = keepalive.map(tokio::time::interval);
        if let Some(t) = ticker.as_mut() {
            t.tick().await; // the first tick is immediate
        }
        loop {
            let tick = async {
                match ticker.as_mut() {
                    Some(t) => {
                        t.tick().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                incoming = stream.next() => match incoming {
                    Some(Ok(msg)) => {
                        let ev = match msg {
                            Message::Text(t) => WsEvent::Message { kind: "text", size: t.len(), data: t.to_string(), at: now_ms() },
                            Message::Binary(b) => WsEvent::Message { kind: "binary", size: b.len(), data: base64::engine::general_purpose::STANDARD.encode(&b), at: now_ms() },
                            Message::Ping(_) => WsEvent::Ping { at: now_ms() },
                            Message::Pong(_) => WsEvent::Pong { at: now_ms() },
                            Message::Close(frame) => {
                                let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
                                let _ = ev_tx.send(WsEvent::Closed { code, reason, at: now_ms() });
                                break;
                            }
                            Message::Frame(_) => continue,
                        };
                        if ev_tx.send(ev).is_err() {
                            break;
                        }
                    }
                    Some(Err(e)) => {
                        let _ = ev_tx.send(WsEvent::Error { message: e.to_string(), at: now_ms() });
                        let _ = ev_tx.send(WsEvent::Closed { code: 1006, reason: String::new(), at: now_ms() });
                        break;
                    }
                    None => {
                        let _ = ev_tx.send(WsEvent::Closed { code: 1006, reason: String::new(), at: now_ms() });
                        break;
                    }
                },
                out = out_rx.recv() => match out {
                    Some(Out::Message(m)) => {
                        if let Err(e) = sink.send(m).await {
                            let _ = ev_tx.send(WsEvent::Error { message: e.to_string(), at: now_ms() });
                        }
                    }
                    Some(Out::Close(code, reason)) => {
                        let _ = sink.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.clone().into() }))).await;
                        // Wait (briefly) for the server's close frame.
                        let wait = tokio::time::timeout(Duration::from_secs(3), async {
                            while let Some(Ok(m)) = stream.next().await {
                                if let Message::Close(frame) = m {
                                    return frame.map(|f| (u16::from(f.code), f.reason.to_string()));
                                }
                            }
                            None
                        }).await.ok().flatten();
                        let (code, reason) = wait.unwrap_or((code, reason));
                        let _ = ev_tx.send(WsEvent::Closed { code, reason, at: now_ms() });
                        break;
                    }
                    None => {
                        let _ = sink.send(Message::Close(None)).await;
                        break;
                    }
                },
                _ = tick => {
                    let _ = sink.send(Message::Ping(Vec::new().into())).await;
                }
            }
        }
    });
    Ok(WsConnection { info, sender: WsSender { tx: out_tx }, events: ev_rx })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::DirectConnector;

    #[tokio::test]
    async fn echo_round_trip() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (s, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_hdr_async(s, |req: &http::Request<()>, mut resp: http::Response<()>| {
                if let Some(p) = req.headers().get("sec-websocket-protocol") {
                    let first = p.to_str().unwrap().split(',').next().unwrap().trim().to_string();
                    resp.headers_mut().insert("sec-websocket-protocol", first.parse().unwrap());
                }
                assert_eq!(req.headers().get("x-token").unwrap(), "t");
                Ok(resp)
            })
            .await
            .unwrap();
            while let Some(Ok(m)) = ws.next().await {
                match m {
                    Message::Text(_) | Message::Binary(_) => ws.send(m).await.unwrap(),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });
        let opts = WsOptions { headers: vec![("X-Token".into(), "t".into())], subprotocols: vec!["chat".into(), "v2".into()], ..Default::default() };
        let mut conn = connect(Arc::new(DirectConnector::default()), &format!("http://{addr}/socket"), opts).await.unwrap();
        assert_eq!(conn.info.status, 101);
        assert_eq!(conn.info.subprotocol.as_deref(), Some("chat"));
        conn.sender.send_text("hello").unwrap();
        conn.sender.send_binary(vec![1, 2, 3]).unwrap();
        let WsEvent::Message { kind, data, .. } = conn.events.recv().await.unwrap() else { panic!() };
        assert_eq!((kind, data.as_str()), ("text", "hello"));
        let WsEvent::Message { kind, data, size, .. } = conn.events.recv().await.unwrap() else { panic!() };
        assert_eq!((kind, data.as_str(), size), ("binary", "AQID", 3));
        conn.sender.close(1000, "bye");
        let WsEvent::Closed { code, .. } = conn.events.recv().await.unwrap() else { panic!() };
        assert_eq!(code, 1000);
    }

    #[test]
    fn urls() {
        assert_eq!(normalize_url("https://a/b").unwrap().as_str(), "wss://a/b");
        assert_eq!(normalize_url("localhost:8080/x").unwrap().as_str(), "ws://localhost:8080/x");
        assert!(normalize_url("ftp://a").is_err());
    }
}
