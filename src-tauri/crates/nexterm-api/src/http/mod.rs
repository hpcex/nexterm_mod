//! The HTTP client: hyper connections over a [`Connector`], so the timeline can show what really
//! happened: every hop of a redirect chain and of an authentication handshake, the headers that
//! were actually sent and received, the negotiated HTTP version and TLS certificate, and how long
//! DNS, connecting, TLS, sending, waiting and downloading took. Each request opens its own
//! connection (timings stay meaningful); hops to the same origin share it.

pub mod cookies;
pub mod decode;
mod wire;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde::Serialize;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::net::{tls_connect, ClientIdentity, Connector, TlsInfo, TlsOptions};
pub use cookies::CookieJar;
use wire::{Counted, IoStats, Mark};

type ReqBody = BoxBody<Bytes, std::io::Error>;

/// What to send.
#[derive(Debug, Clone)]
pub struct OutgoingRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: RequestBody,
}

#[derive(Debug, Clone, Default)]
pub enum RequestBody {
    #[default]
    Empty,
    Bytes(Bytes),
    /// Streamed from disk.
    File(PathBuf),
}

impl RequestBody {
    pub fn len(&self) -> u64 {
        match self {
            RequestBody::Empty => 0,
            RequestBody::Bytes(b) => b.len() as u64,
            RequestBody::File(p) => std::fs::metadata(p).map(|m| m.len()).unwrap_or(0),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// A client certificate that applies to some hosts (`*.example.com`, `example.com:8443`, `*`).
#[derive(Clone)]
pub struct DomainIdentity {
    pub domain: String,
    pub identity: ClientIdentity,
}

/// Authentication that answers a server's challenge (Digest, NTLM).
pub trait ChallengeAuth: Send {
    /// A header for the first attempt (NTLM's negotiate message), if any.
    fn initial(&mut self, req: &OutgoingRequest) -> Option<(String, String)>;
    /// The header for the next attempt after a 401 with these `WWW-Authenticate` values;
    /// `None` gives up and returns the 401.
    fn respond(&mut self, req: &OutgoingRequest, challenges: &[String]) -> Option<(String, String)>;
    /// NTLM authenticates the connection: the next attempt must use the same one.
    fn needs_same_connection(&self) -> bool {
        false
    }
}

pub struct ClientConfig {
    pub connector: Arc<dyn Connector>,
    pub insecure: bool,
    pub roots: Vec<Arc<native_tls::Certificate>>,
    pub identities: Vec<DomainIdentity>,
    /// `auto`, `1.1` or `2`.
    pub http_version: String,
    /// The whole request, all hops.
    pub timeout: Option<Duration>,
    pub follow_redirects: bool,
    pub max_redirects: u32,
    /// Keep `Authorization` when a redirect goes to another origin.
    pub forward_authorization: bool,
    pub cookies: Option<Arc<Mutex<CookieJar>>>,
    /// Decoded bodies larger than this go to a file in `spill_dir`.
    pub max_memory_body: usize,
    pub spill_dir: Option<PathBuf>,
    /// Called with each decoded chunk as it arrives (streaming views, SSE).
    pub on_chunk: Option<Arc<dyn Fn(&[u8]) + Send + Sync>>,
    pub cancel: CancellationToken,
    /// Add `User-Agent`, `Accept` and `Accept-Encoding` when the request has none.
    pub default_headers: bool,
    /// Header names (lower case) never to send.
    pub omit_headers: Vec<String>,
    /// Called when the final response's status and headers arrive, before its body (streams).
    pub on_response_start: Option<Arc<dyn Fn(u16, &[(String, String)]) + Send + Sync>>,
    /// NTLM without a user name may sign in as the Windows logon (SSPI). Off by default: the
    /// collection must be trusted.
    pub windows_logon: bool,
    /// TLS settings of the collection that were not applied because it is not trusted
    /// (`insecureTls`, `caCertificate`, `clientCertificates`); the timeline's TLS section names them.
    pub ignored_tls_settings: Vec<String>,
    /// Keep connections open for later requests (off by default: each request opens its own,
    /// so the timeline shows real connect and TLS times).
    pub pool: Option<Arc<ConnPool>>,
    /// Whether a request's own proxy setting (`nexterm.json` `requestProxies`) is used: only for
    /// a trusted collection (`proxy.rs`).
    pub request_proxy: crate::proxy::RequestProxyPolicy,
}

impl ClientConfig {
    pub fn new(connector: Arc<dyn Connector>) -> Self {
        Self {
            connector,
            insecure: false,
            roots: Vec::new(),
            identities: Vec::new(),
            http_version: "auto".into(),
            timeout: None,
            follow_redirects: true,
            max_redirects: 5,
            forward_authorization: true,
            cookies: None,
            max_memory_body: 32 * 1024 * 1024,
            spill_dir: None,
            on_chunk: None,
            cancel: CancellationToken::new(),
            default_headers: true,
            omit_headers: Vec::new(),
            on_response_start: None,
            windows_logon: false,
            ignored_tls_settings: Vec::new(),
            pool: None,
            request_proxy: Default::default(),
        }
    }
}

/// Idle connections kept between requests when reuse is on: by origin and by what the
/// connection was set up with (certificate checks, HTTP version, client certificate), so a
/// request never gets a connection it would not have opened itself.
#[derive(Default)]
pub struct ConnPool {
    idle: Mutex<HashMap<String, Vec<(Conn, Instant)>>>,
}

impl ConnPool {
    const PER_KEY: usize = 6;
    const TOTAL: usize = 64;
    const IDLE: Duration = Duration::from_secs(90);

    pub fn new() -> Self {
        Self::default()
    }

    /// Number of idle connections.
    pub fn idle_count(&self) -> usize {
        self.idle.lock().unwrap().values().map(Vec::len).sum()
    }

    pub fn clear(&self) {
        self.idle.lock().unwrap().clear();
    }

    /// An idle connection for `key` that is still open and ready.
    async fn take(&self, key: &str) -> Option<Conn> {
        loop {
            let candidate = {
                let mut idle = self.idle.lock().unwrap();
                let list = idle.get_mut(key)?;
                let c = list.pop();
                if list.is_empty() {
                    idle.remove(key);
                }
                c
            };
            let (mut conn, since) = candidate?;
            if conn.is_closed() || since.elapsed() > Self::IDLE {
                continue;
            }
            if matches!(tokio::time::timeout(Duration::from_millis(500), conn.ready()).await, Ok(Ok(()))) {
                return Some(conn);
            }
        }
    }

    fn put(&self, key: String, conn: Conn) {
        if conn.is_closed() {
            return;
        }
        let mut idle = self.idle.lock().unwrap();
        idle.retain(|_, list| {
            list.retain(|(c, since)| !c.is_closed() && since.elapsed() <= Self::IDLE);
            !list.is_empty()
        });
        if idle.values().map(Vec::len).sum::<usize>() >= Self::TOTAL {
            return;
        }
        let list = idle.entry(key).or_default();
        if list.len() < Self::PER_KEY {
            list.push((conn, Instant::now()));
        }
    }
}

/// What a pooled connection is keyed by (the route too: requests of a pane may have proxies of
/// their own).
fn pool_key(cfg: &ClientConfig, url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    let port = url.port_or_known_default().unwrap_or(0);
    let identity = identity_domain(cfg, host, port).unwrap_or_default();
    format!("{}|{}|{}|{}|{}|{}", origin_key(url), cfg.insecure, cfg.http_version, identity, cfg.roots.len(), cfg.connector.describe())
}

/// Phases of one exchange. DNS, connect and TLS only when it opened a connection (`connect`
/// includes the tunnel of a proxy, jump host or node; DNS is then resolved at its far end and
/// missing). `send`: from the start of the attempt to the last byte of the body handed to the
/// connection; `wait`: until the response head; `download`: until the body's end (for a redirect
/// or authentication hop, its body being read and dropped).
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connect_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls_ms: Option<f64>,
    pub send_ms: f64,
    pub wait_ms: f64,
    pub download_ms: f64,
    /// The whole hop, from before its connection was opened (or taken) to its end; what the
    /// phases do not cover (the HTTP handshake on a new connection, checking a pooled one) is the
    /// rest.
    pub total_ms: f64,
}

/// One request / response on the wire.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exchange {
    pub method: String,
    pub url: String,
    pub http_version: String,
    pub request_headers: Vec<(String, String)>,
    pub request_body_size: u64,
    pub status: u16,
    pub status_text: String,
    pub response_headers: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_addr: Option<String>,
    pub route: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsInfo>,
    pub reused_connection: bool,
    pub timings: Timings,
    /// Why there is a next exchange: "redirect", "auth".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub followed_by: Option<String>,
    /// When the hop began (Unix milliseconds).
    pub started_at: i64,
    /// When the hop began, in milliseconds after the request started (its [`execute`]).
    pub start_ms: f64,
    /// The request head as written: HTTP/1.1 the request line and header lines, HTTP/2 the
    /// HEADERS and CONTINUATION frames (HPACK compressed). Missing when it could not be measured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_header_bytes: Option<u64>,
    /// The response head as received, the same way.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_header_bytes: Option<u64>,
    /// The response body as received: still content-encoded, without HTTP/1.1 chunk framing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_body_bytes: Option<u64>,
    /// Bytes the exchange wrote and read on its connection (heads, bodies and framing; above
    /// TLS). On a new HTTP/2 connection the preface and settings too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received_bytes: Option<u64>,
    /// An OAuth 2 token request made before the request (its own [`execute`]: `start_ms` counts
    /// from its own start).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub token_request: bool,
}

#[derive(Debug, Clone)]
pub enum ResponseBody {
    Memory(Vec<u8>),
    File { path: PathBuf, size: u64 },
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub url: String,
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<(String, String)>,
    pub body: ResponseBody,
    /// Decoded size.
    pub body_size: u64,
    /// Bytes received on the wire for the body.
    pub wire_size: u64,
    pub exchanges: Vec<Exchange>,
    pub total_ms: f64,
    /// When the request started (Unix milliseconds).
    pub started_at: i64,
    /// Stopped (cancelled) while the body was arriving: the body is what came until then.
    pub aborted: bool,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// The body when it is in memory (`None` for spilled ones).
    pub fn bytes(&self) -> Option<&[u8]> {
        match &self.body {
            ResponseBody::Memory(b) => Some(b),
            ResponseBody::File { .. } => None,
        }
    }
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

/// Unix milliseconds now.
pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

enum Sender {
    H1(hyper::client::conn::http1::SendRequest<ReqBody>),
    H2(hyper::client::conn::http2::SendRequest<ReqBody>),
}

struct Conn {
    sender: Sender,
    tls: Option<TlsInfo>,
    remote_addr: Option<String>,
    /// How the connection went when it differs from the connector's description (a host a proxy
    /// is bypassed for).
    route: Option<String>,
    dns: Option<Duration>,
    connect: Duration,
    tls_time: Option<Duration>,
    used: bool,
    /// What went over the connection (above TLS).
    io: Arc<IoStats>,
}

impl Conn {
    fn is_h2(&self) -> bool {
        matches!(self.sender, Sender::H2(_))
    }

    async fn ready(&mut self) -> Result<()> {
        match &mut self.sender {
            Sender::H1(s) => s.ready().await.context("连接已关闭"),
            Sender::H2(s) => s.ready().await.context("连接已关闭"),
        }
    }

    fn is_closed(&self) -> bool {
        match &self.sender {
            Sender::H1(s) => s.is_closed(),
            Sender::H2(s) => s.is_closed(),
        }
    }
}

fn host_port(url: &Url) -> Result<(String, u16, bool)> {
    let host = url.host_str().ok_or_else(|| anyhow!("URL 缺少主机名：{url}"))?.to_string();
    let https = match url.scheme() {
        "https" => true,
        "http" => false,
        s => bail!("不支持的协议：{s}"),
    };
    let port = url.port_or_known_default().unwrap_or(if https { 443 } else { 80 });
    Ok((host, port, https))
}

fn origin_key(url: &Url) -> String {
    format!("{}://{}:{}", url.scheme(), url.host_str().unwrap_or(""), url.port_or_known_default().unwrap_or(0))
}

fn identity_for(cfg: &ClientConfig, host: &str, port: u16) -> Option<ClientIdentity> {
    find_identity(cfg, host, port).map(|d| d.identity.clone())
}

fn identity_domain(cfg: &ClientConfig, host: &str, port: u16) -> Option<String> {
    find_identity(cfg, host, port).map(|d| d.domain.clone())
}

fn find_identity<'a>(cfg: &'a ClientConfig, host: &str, port: u16) -> Option<&'a DomainIdentity> {
    let host = host.to_ascii_lowercase();
    cfg.identities
        .iter()
        .find(|d| {
            let pattern = d.domain.trim().to_ascii_lowercase();
            let pattern = pattern.split("://").last().unwrap_or(&pattern).to_string();
            let (pat_host, pat_port) = match pattern.rsplit_once(':') {
                Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) => (h.to_string(), p.parse::<u16>().ok()),
                _ => (pattern.clone(), None),
            };
            if pat_port.is_some_and(|p| p != port) {
                return false;
            }
            pat_host == "*"
                || pat_host == host
                || pat_host.strip_prefix("*.").is_some_and(|suffix| host.ends_with(&format!(".{suffix}")) || host == suffix)
        })
}

async fn open_conn(cfg: &ClientConfig, url: &Url) -> Result<Conn> {
    let (host, port, https) = host_port(url)?;
    let dialed = cfg.connector.dial(&host, port).await?;
    let mut tls = None;
    let mut tls_time = None;
    let mut stream = dialed.stream;
    let want_h2 = match cfg.http_version.as_str() {
        "1.1" => false,
        "2" => true,
        _ => https,
    };
    let mut use_h2 = want_h2 && !https; // h2c only when asked for explicitly
    if https {
        let alpn = match cfg.http_version.as_str() {
            "1.1" => vec!["http/1.1".to_string()],
            "2" => vec!["h2".to_string()],
            _ => vec!["h2".to_string(), "http/1.1".to_string()],
        };
        let opts = TlsOptions { insecure: cfg.insecure, alpn, identity: identity_for(cfg, &host, port), roots: cfg.roots.clone() };
        let started = Instant::now();
        let (s, mut info) = tls_connect(stream, &host, &opts).await?;
        info.ignored = cfg.ignored_tls_settings.clone();
        tls_time = Some(started.elapsed());
        use_h2 = info.alpn.as_deref() == Some("h2");
        stream = s;
        tls = Some(info);
    } else if cfg.http_version != "2" {
        use_h2 = false;
    }
    let (counted, io_stats) = Counted::new(stream);
    let io = TokioIo::new(counted);
    let sender = if use_h2 {
        let (sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
            .handshake(io)
            .await
            .context("HTTP/2 握手失败")?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Sender::H2(sender)
    } else {
        let (sender, conn) = hyper::client::conn::http1::Builder::new()
            .title_case_headers(true)
            .preserve_header_case(true)
            .allow_obsolete_multiline_headers_in_responses(true)
            .handshake(io)
            .await
            .context("HTTP 连接失败")?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Sender::H1(sender)
    };
    Ok(Conn { sender, tls, remote_addr: dialed.remote_addr, route: dialed.route, dns: dialed.dns, connect: dialed.connect, tls_time, used: false, io: io_stats })
}

/// The request body, noting when its last byte was handed to the connection.
fn make_body(body: &RequestBody, sent_at: Arc<Mutex<Option<Instant>>>) -> Result<ReqBody> {
    match body {
        RequestBody::Empty => {
            *sent_at.lock().unwrap() = Some(Instant::now());
            Ok(Full::new(Bytes::new()).map_err(|never| match never {}).boxed())
        }
        RequestBody::Bytes(b) => {
            let b = b.clone();
            let stream = futures_util::stream::once(async move {
                let frame: Result<Frame<Bytes>, std::io::Error> = Ok(Frame::data(b));
                frame
            })
            .chain(futures_util::stream::once(async move {
                *sent_at.lock().unwrap() = Some(Instant::now());
                Ok::<Frame<Bytes>, std::io::Error>(Frame::data(Bytes::new()))
            }))
            .filter(|f| futures_util::future::ready(f.as_ref().map(|fr| fr.data_ref().is_none_or(|d| !d.is_empty())).unwrap_or(true)));
            Ok(BoxBody::new(StreamBody::new(stream)))
        }
        RequestBody::File(path) => {
            let path = path.clone();
            let file = std::fs::File::open(&path).with_context(|| format!("无法读取文件 {}", path.display()))?;
            let file = tokio::fs::File::from_std(file);
            let stream = tokio_util::io::ReaderStream::with_capacity(file, 64 * 1024)
                .map(|r| r.map(Frame::data))
                .chain(futures_util::stream::once(async move {
                    *sent_at.lock().unwrap() = Some(Instant::now());
                    Ok::<Frame<Bytes>, std::io::Error>(Frame::data(Bytes::new()))
                }))
                .filter(|f| futures_util::future::ready(f.as_ref().map(|fr| fr.data_ref().is_none_or(|d| !d.is_empty())).unwrap_or(true)));
            Ok(BoxBody::new(StreamBody::new(stream)))
        }
    }
}

const DEFAULT_UA: &str = concat!("Nexterm/", env!("CARGO_PKG_VERSION"));

/// Final headers of one attempt: defaults, cookies, `Host` (HTTP/1.1).
fn wire_headers(cfg: &ClientConfig, req: &OutgoingRequest, url: &Url, h2: bool, extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = req.headers.clone();
    for (k, v) in extra {
        headers.retain(|(hk, _)| !hk.eq_ignore_ascii_case(k));
        headers.push((k.clone(), v.clone()));
    }
    let has = |h: &[(String, String)], name: &str| h.iter().any(|(k, _)| k.eq_ignore_ascii_case(name));
    if cfg.default_headers {
        if !has(&headers, "user-agent") {
            headers.push(("User-Agent".into(), DEFAULT_UA.into()));
        }
        if !has(&headers, "accept") {
            headers.push(("Accept".into(), "*/*".into()));
        }
        if !has(&headers, "accept-encoding") {
            headers.push(("Accept-Encoding".into(), "gzip, deflate, br, zstd".into()));
        }
    }
    if let Some(jar) = &cfg.cookies {
        if let Some(c) = jar.lock().unwrap().header_for(url) {
            match headers.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case("cookie")) {
                Some((_, v)) if !v.trim().is_empty() => *v = format!("{v}; {c}"),
                Some((_, v)) => *v = c,
                None => headers.push(("Cookie".into(), c)),
            }
        }
    }
    if !h2 && !has(&headers, "host") {
        let host = url.host_str().unwrap_or("");
        let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_string() };
        let value = match url.port() {
            Some(p) => format!("{host}:{p}"),
            None => host,
        };
        headers.insert(0, ("Host".into(), value));
    }
    if !req.body.is_empty() && !has(&headers, "content-length") && !has(&headers, "transfer-encoding") {
        headers.push(("Content-Length".into(), req.body.len().to_string()));
    }
    headers.retain(|(k, _)| !cfg.omit_headers.iter().any(|o| o.eq_ignore_ascii_case(k)));
    if h2 {
        // Connection-specific headers are not allowed in HTTP/2.
        headers.retain(|(k, _)| {
            !matches!(k.to_ascii_lowercase().as_str(), "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade" | "host")
        });
    }
    headers
}

struct Attempt {
    status: u16,
    status_text: String,
    version: String,
    headers: Vec<(String, String)>,
    /// Taken when its body is read.
    response: Option<hyper::Response<hyper::body::Incoming>>,
    exchange: Exchange,
    headers_at: Instant,
    /// The connection's counters and where this exchange began in them.
    io: Arc<IoStats>,
    mark: Mark,
    h2: bool,
}

impl Attempt {
    /// Fills in the end of a hop that began at `hop_start` (`execute` began at `started`): its
    /// total and what it put on the wire; `body`: the response body's bytes as received.
    fn finish(&mut self, hop_start: Instant, started: Instant, hop_at: i64, done: Instant, body: u64) {
        let sizes = self.io.sizes(self.mark, self.h2);
        let ex = &mut self.exchange;
        ex.timings.download_ms = ms(done.saturating_duration_since(self.headers_at));
        ex.timings.total_ms = ms(done.saturating_duration_since(hop_start));
        ex.started_at = hop_at;
        ex.start_ms = ms(hop_start.saturating_duration_since(started));
        ex.request_header_bytes = sizes.request_head;
        ex.response_header_bytes = sizes.response_head;
        ex.response_body_bytes = Some(body);
        ex.sent_bytes = Some(sizes.sent);
        ex.received_bytes = Some(sizes.received);
    }
}

async fn send_once(cfg: &ClientConfig, conn: &mut Conn, req: &OutgoingRequest, url: &Url, extra: &[(String, String)]) -> Result<Attempt> {
    let started = Instant::now();
    let reused = conn.used;
    let mark = conn.io.begin(!reused);
    conn.ready().await?;
    conn.used = true;
    let h2 = conn.is_h2();
    let headers = wire_headers(cfg, req, url, h2, extra);
    let method = hyper::Method::from_bytes(req.method.as_bytes()).map_err(|_| anyhow!("无效的请求方法：{}", req.method))?;
    // HTTP/2: a Host header given by the user becomes :authority.
    let user_host = req.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("host")).map(|(_, v)| v.clone());
    let uri: hyper::Uri = if h2 {
        let mut u = url.clone();
        if let Some(h) = &user_host {
            let (host, port) = match h.rsplit_once(':') {
                Some((hh, p)) if p.chars().all(|c| c.is_ascii_digit()) => (hh.to_string(), p.parse().ok()),
                _ => (h.clone(), None),
            };
            let _ = u.set_host(Some(&host));
            let _ = u.set_port(port);
        }
        u.as_str().parse().context("无效的 URL")?
    } else {
        let mut target = url.path().to_string();
        if let Some(q) = url.query() {
            target.push('?');
            target.push_str(q);
        }
        if target.is_empty() {
            target.push('/');
        }
        target.parse().context("无效的请求路径")?
    };
    let sent_at = Arc::new(Mutex::new(None));
    let body = make_body(&req.body, Arc::clone(&sent_at))?;
    let mut builder = hyper::Request::builder().method(method).uri(uri);
    builder = builder.version(if h2 { hyper::Version::HTTP_2 } else { hyper::Version::HTTP_11 });
    for (k, v) in &headers {
        let name = hyper::header::HeaderName::from_bytes(k.trim().as_bytes()).map_err(|_| anyhow!("无效的请求头名称：{k}"))?;
        let value = hyper::header::HeaderValue::from_bytes(v.as_bytes()).map_err(|_| anyhow!("请求头 {k} 的值含有不允许的字符"))?;
        builder = builder.header(name, value);
    }
    let request = builder.body(body).context("无法构造请求")?;
    let response = match &mut conn.sender {
        Sender::H1(s) => s.send_request(request).await,
        Sender::H2(s) => s.send_request(request).await,
    }
    .map_err(|e| anyhow!("请求失败：{e}"))?;
    let headers_at = Instant::now();
    let sent = sent_at.lock().unwrap().unwrap_or(headers_at);
    let status = response.status().as_u16();
    let status_text = response
        .extensions()
        .get::<hyper::ext::ReasonPhrase>()
        .map(|r| String::from_utf8_lossy(r.as_bytes()).into_owned())
        .unwrap_or_else(|| response.status().canonical_reason().unwrap_or("").to_string());
    let version = match response.version() {
        hyper::Version::HTTP_2 => "HTTP/2",
        hyper::Version::HTTP_10 => "HTTP/1.0",
        hyper::Version::HTTP_09 => "HTTP/0.9",
        hyper::Version::HTTP_3 => "HTTP/3",
        _ => "HTTP/1.1",
    }
    .to_string();
    let resp_headers: Vec<(String, String)> =
        response.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let exchange = Exchange {
        method: req.method.clone(),
        url: url.to_string(),
        http_version: version.clone(),
        request_headers: headers,
        request_body_size: req.body.len(),
        status,
        status_text: status_text.clone(),
        response_headers: resp_headers.clone(),
        remote_addr: conn.remote_addr.clone(),
        route: conn.route.clone().unwrap_or_else(|| cfg.connector.describe()),
        tls: conn.tls.clone(),
        reused_connection: reused,
        timings: Timings {
            dns_ms: if reused { None } else { conn.dns.map(ms) },
            connect_ms: if reused { None } else { Some(ms(conn.connect)) },
            tls_ms: if reused { None } else { conn.tls_time.map(ms) },
            send_ms: ms(sent.saturating_duration_since(started)),
            wait_ms: ms(headers_at.saturating_duration_since(sent)),
            download_ms: 0.0,
            total_ms: 0.0,
        },
        followed_by: None,
        started_at: 0,
        start_ms: 0.0,
        request_header_bytes: None,
        response_header_bytes: None,
        response_body_bytes: None,
        sent_bytes: None,
        received_bytes: None,
        token_request: false,
    };
    Ok(Attempt { status, status_text, version, headers: resp_headers, response: Some(response), exchange, headers_at, io: Arc::clone(&conn.io), mark, h2 })
}

/// Reads (and drops) a response body, for hops that are not the final response. Whether it was
/// read to the end (else the connection cannot carry another request), and its bytes.
async fn drain(resp: hyper::Response<hyper::body::Incoming>) -> (bool, u64) {
    let mut body = resp.into_body();
    let mut n = 0u64;
    loop {
        match body.frame().await {
            None => return (true, n),
            Some(Err(_)) => return (false, n),
            Some(Ok(frame)) => {
                if let Some(d) = frame.data_ref() {
                    n += d.len() as u64;
                    if n > 1024 * 1024 {
                        return (false, n);
                    }
                }
            }
        }
    }
}

/// Where a response body goes: memory, or a file once it is larger than the limit.
struct BodySink<'a> {
    cfg: &'a ClientConfig,
    memory: Vec<u8>,
    file: Option<(tokio::fs::File, PathBuf)>,
    size: u64,
}

impl<'a> BodySink<'a> {
    fn new(cfg: &'a ClientConfig) -> Self {
        Self { cfg, memory: Vec::new(), file: None, size: 0 }
    }

    async fn push(&mut self, chunk: Vec<u8>) -> Result<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.size += chunk.len() as u64;
        if let Some(cb) = &self.cfg.on_chunk {
            cb(&chunk);
        }
        if let Some((f, _)) = self.file.as_mut() {
            f.write_all(&chunk).await?;
            return Ok(());
        }
        match &self.cfg.spill_dir {
            Some(dir) if self.memory.len() + chunk.len() > self.cfg.max_memory_body => {
                tokio::fs::create_dir_all(dir).await.ok();
                let path = dir.join(format!("response-{}.bin", uuid::Uuid::new_v4().simple()));
                let mut f = tokio::fs::File::create(&path).await.context("无法创建临时文件")?;
                f.write_all(&self.memory).await?;
                f.write_all(&chunk).await?;
                self.memory = Vec::new();
                self.file = Some((f, path));
            }
            _ => self.memory.extend_from_slice(&chunk),
        }
        Ok(())
    }

    async fn finish(self) -> Result<ResponseBody> {
        Ok(match self.file {
            Some((mut f, path)) => {
                f.flush().await?;
                ResponseBody::File { path, size: self.size }
            }
            None => ResponseBody::Memory(self.memory),
        })
    }
}

fn header_values(headers: &[(String, String)], name: &str) -> Vec<String> {
    headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone()).collect()
}

/// Sends `req`, following redirects and answering authentication challenges.
pub async fn execute(cfg: &ClientConfig, req: OutgoingRequest, mut challenge: Option<Box<dyn ChallengeAuth>>) -> Result<HttpResponse> {
    let started = Instant::now();
    let started_at = now_ms();
    // Cancelling before the response stops the request; while the body arrives it ends the body
    // (`aborted`), so a stream that was stopped keeps what it received.
    let fut = execute_inner(cfg, req, &mut challenge, started, started_at);
    match cfg.timeout {
        Some(t) if !t.is_zero() => tokio::time::timeout(t, fut).await.map_err(|_| anyhow!("timeout: 请求超时（{} 毫秒）", t.as_millis()))?,
        _ => fut.await,
    }
}

async fn execute_inner(cfg: &ClientConfig, mut req: OutgoingRequest, challenge: &mut Option<Box<dyn ChallengeAuth>>, started: Instant, started_at_ms: i64) -> Result<HttpResponse> {
    let mut url = Url::parse(&req.url).with_context(|| format!("无效的 URL：{}", req.url))?;
    let mut conns: HashMap<String, Conn> = HashMap::new();
    let mut exchanges: Vec<Exchange> = Vec::new();
    let mut redirects = 0u32;
    let mut extra: Vec<(String, String)> = Vec::new();
    if let Some(c) = challenge.as_mut() {
        if let Some(h) = c.initial(&req) {
            extra.push(h);
        }
    }
    let mut auth_rounds = 0;
    // Connections taken from the pool and not yet used for this request: one that fails (the
    // server closed it while idle) is replaced with a new connection once.
    let mut pooled_fresh: Vec<String> = Vec::new();
    loop {
        // A hop: from here (taking or opening its connection) to the end of its body.
        let hop_start = Instant::now();
        let hop_at = now_ms();
        let key = pool_key(cfg, &url);
        let reuse = conns.get(&key).is_some_and(|c| !c.is_closed());
        if !reuse {
            let pooled = match &cfg.pool {
                Some(p) => p.take(&pool_key(cfg, &url)).await,
                None => None,
            };
            let c = match pooled {
                Some(c) => {
                    pooled_fresh.push(key.clone());
                    c
                }
                None => tokio::select! {
                    c = open_conn(cfg, &url) => c?,
                    _ = cfg.cancel.cancelled() => bail!("cancelled: 已取消"),
                },
            };
            conns.insert(key.clone(), c);
        }
        let conn = conns.get_mut(&key).unwrap();
        let sent = tokio::select! {
            a = send_once(cfg, conn, &req, &url, &extra) => a,
            _ = cfg.cancel.cancelled() => bail!("cancelled: 已取消"),
        };
        let was_pooled = pooled_fresh.contains(&key);
        pooled_fresh.retain(|k| k != &key);
        let mut attempt = match sent {
            Ok(a) => a,
            Err(_) if was_pooled => {
                conns.remove(&key);
                continue;
            }
            Err(e) => return Err(e),
        };
        if let Some(jar) = &cfg.cookies {
            let set = header_values(&attempt.headers, "set-cookie");
            if !set.is_empty() {
                jar.lock().unwrap().store(&url, &set);
            }
        }
        // Authentication challenge.
        if attempt.status == 401 && auth_rounds < 3 {
            if let Some(c) = challenge.as_mut() {
                let challenges = header_values(&attempt.headers, "www-authenticate");
                if let Some(h) = c.respond(&req, &challenges) {
                    auth_rounds += 1;
                    let same_conn = c.needs_same_connection();
                    let response = attempt.response.take().expect("response");
                    let (complete, body) = drain(response).await;
                    if !complete {
                        conns.remove(&key);
                    }
                    attempt.finish(hop_start, started, hop_at, Instant::now(), body);
                    let mut ex = attempt.exchange;
                    ex.followed_by = Some("auth".into());
                    exchanges.push(ex);
                    if !same_conn {
                        // A fresh connection is fine; keep the open one if it is still usable.
                    }
                    extra.retain(|(k, _)| !k.eq_ignore_ascii_case(&h.0));
                    extra.push(h);
                    continue;
                }
            }
        }
        // Redirect.
        let location = header_values(&attempt.headers, "location").into_iter().next();
        if cfg.follow_redirects && matches!(attempt.status, 301 | 302 | 303 | 307 | 308) && location.is_some() {
            if redirects >= cfg.max_redirects {
                bail!("重定向次数超过上限（{}）", cfg.max_redirects);
            }
            let next = url.join(location.as_deref().unwrap()).context("重定向地址无效")?;
            redirects += 1;
            let status = attempt.status;
            let response = attempt.response.take().expect("response");
            let (complete, body) = drain(response).await;
            if !complete {
                conns.remove(&key);
            }
            attempt.finish(hop_start, started, hop_at, Instant::now(), body);
            let mut ex = attempt.exchange;
            ex.followed_by = Some("redirect".into());
            exchanges.push(ex);
            let to_get = status == 303 && req.method != "HEAD" || (matches!(status, 301 | 302) && req.method == "POST");
            if to_get {
                req.method = "GET".into();
                req.body = RequestBody::Empty;
                req.headers.retain(|(k, _)| {
                    !matches!(k.to_ascii_lowercase().as_str(), "content-type" | "content-length" | "transfer-encoding" | "content-encoding")
                });
            }
            if origin_key(&next) != origin_key(&url) {
                if !cfg.forward_authorization {
                    req.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                    extra.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                }
                // The user's Host header named the old server.
                req.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("cookie"));
            }
            url = next;
            req.url = url.to_string();
            continue;
        }
        // Final response: read the body.
        let response = attempt.response.take().expect("response");
        let status = attempt.status;
        let encoding = header_values(&attempt.headers, "content-encoding").join(",");
        let mut decoder = decode::Decoder::new(if encoding.is_empty() { None } else { Some(encoding.as_str()) })?;
        if let Some(cb) = &cfg.on_response_start {
            cb(status, &attempt.headers);
        }
        let mut sink = BodySink::new(cfg);
        let mut wire_size = 0u64;
        let mut aborted = false;
        let mut incoming = response.into_body();
        loop {
            let frame = tokio::select! {
                f = incoming.frame() => f,
                _ = cfg.cancel.cancelled() => {
                    aborted = true;
                    break;
                }
            };
            let Some(frame) = frame else { break };
            let frame = frame.map_err(|e| anyhow!("读取响应失败：{e}"))?;
            let Some(data) = frame.data_ref() else { continue };
            wire_size += data.len() as u64;
            let chunk = decoder.push(data)?;
            sink.push(chunk).await?;
        }
        sink.push(decoder.finish()?).await?;
        let decoded_size = sink.size;
        let body = sink.finish().await?;
        attempt.finish(hop_start, started, hop_at, Instant::now(), wire_size);
        exchanges.push(attempt.exchange);
        if let (Some(pool), false) = (&cfg.pool, aborted) {
            for (k, c) in conns.drain() {
                pool.put(k, c);
            }
        }
        return Ok(HttpResponse {
            url: url.to_string(),
            status,
            status_text: attempt.status_text,
            http_version: attempt.version,
            headers: attempt.headers,
            body,
            body_size: decoded_size,
            wire_size,
            exchanges,
            total_ms: ms(started.elapsed()),
            started_at: started_at_ms,
            aborted,
        });
    }
}

#[cfg(test)]
mod tests;
