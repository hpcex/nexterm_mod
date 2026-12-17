//! Proxies of a collection's requests: the collection's own (`opencollection.yml`
//! `config.proxy`, Bruno's format) and a request's own (`nexterm.json` `requestProxies`, keyed by
//! the request's path like `insecureTlsRequests`; OpenCollection request settings have no proxy).
//! Both use Bruno's connection format `{ protocol, hostname, port, auth: { disabled, username,
//! password }, bypassProxy }`.
//!
//! A proxy is a [`Connector`] over the route: the proxy host is dialed through the route (direct,
//! the session's proxy / SSH jump host / node, a saved SSH session, an SSH pane), then the HTTP
//! CONNECT / SOCKS4a / SOCKS5 handshake of `nexterm_core::net` runs on that stream, so the target
//! name is resolved by the proxy. An `https` proxy gets TLS first (checked against this
//! computer's trusted roots). Hosts in the bypass list go through the route without the proxy.
//!
//! A request's setting: `inherit` (no entry; the collection proxy when it applies, else the
//! route), `direct` (no proxy: the collection's is skipped, the route is still taken) or `custom`.
//! An unsaved request has no entry yet: its own setting comes with it
//! (`collection::RequestSettings`) and is written on its first save.
//! Its own proxy changes where requests go, so it is used only for a trusted collection
//! ([`RequestProxyPolicy`]); otherwise the timeline says it was ignored.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};

use crate::collection::NEXTERM_FILE;
use crate::http::ClientConfig;
use crate::net::{tls_connect, Connector, Dialed, TlsOptions};
use crate::vars::{Interpolator, Scopes};

/// `nexterm.json`: `{ "<request path>": { "mode": "direct" } | { "mode": "custom", "config": {...} } }`.
pub const REQUEST_PROXIES: &str = "requestProxies";

const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyProtocol {
    Http,
    /// HTTP CONNECT over TLS to the proxy.
    Https,
    /// SOCKS4, SOCKS4a for host names.
    Socks4,
    Socks5,
}

impl ProxyProtocol {
    /// Bruno's names, and the URL schemes of proxy addresses (`socks5h`, `socks4a`).
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "" | "http" => Some(Self::Http),
            "https" => Some(Self::Https),
            "socks4" | "socks4a" => Some(Self::Socks4),
            "socks" | "socks5" | "socks5h" => Some(Self::Socks5),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
            Self::Socks4 => "socks4",
            Self::Socks5 => "socks5",
        }
    }
}

/// A proxy ready to use (variables already replaced).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxySpec {
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    /// Hosts reached without the proxy ([`bypassed`]).
    pub bypass: Vec<String>,
}

impl ProxySpec {
    /// Bruno's proxy connection config (`config.proxy.config`, a request's `config`).
    pub fn from_config(c: &Value) -> Result<Self> {
        if !c.is_object() {
            bail!("代理设置缺少地址");
        }
        let text = |k: &str| c.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
        let protocol_text = text("protocol");
        let protocol = ProxyProtocol::parse(&protocol_text).ok_or_else(|| anyhow!("不支持的代理协议：{protocol_text}"))?;
        let host = text("hostname").trim_start_matches('[').trim_end_matches(']').to_string();
        if host.is_empty() {
            bail!("代理没有填写主机名");
        }
        let port = match c.get("port") {
            Some(Value::Number(n)) => n.as_u64().filter(|p| (1..=65535).contains(p)).map(|p| p as u16),
            Some(Value::String(s)) => s.trim().parse::<u16>().ok().filter(|p| *p > 0),
            _ => None,
        }
        .ok_or_else(|| anyhow!("代理端口无效：{}", c.get("port").map(|p| p.to_string()).unwrap_or_else(|| "（未填写）".into())))?;
        let auth = c.get("auth").filter(|a| a.get("disabled").and_then(Value::as_bool) != Some(true));
        let field = |k: &str| auth.and_then(|a| a.get(k)).and_then(Value::as_str).map(str::to_string).filter(|s| !s.is_empty());
        Ok(Self { protocol, host, port, username: field("username"), password: field("password"), bypass: parse_bypass(&text("bypassProxy")) })
    }

    /// A proxy address: `http://user:pass@host:port`, `socks5://host:port`, `host:port` (HTTP).
    /// A missing port is the scheme's (80 / 443, 1080 for SOCKS).
    pub fn from_url(text: &str) -> Option<Self> {
        let t = text.trim();
        let with_scheme = if t.contains("://") { t.to_string() } else { format!("http://{t}") };
        let u = url::Url::parse(&with_scheme).ok()?;
        let protocol = ProxyProtocol::parse(u.scheme())?;
        let host = u.host_str()?.trim_start_matches('[').trim_end_matches(']').to_string();
        if host.is_empty() {
            return None;
        }
        let port = u.port_or_known_default().unwrap_or(match protocol {
            ProxyProtocol::Https => 443,
            ProxyProtocol::Http => 80,
            _ => 1080,
        });
        let dec = |s: &str| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned();
        Some(Self {
            protocol,
            host,
            port,
            username: Some(dec(u.username())).filter(|s| !s.is_empty()),
            password: u.password().map(dec).filter(|s| !s.is_empty()),
            bypass: Vec::new(),
        })
    }

    /// The address with credentials, as curl's `--proxy` takes it (`socks4a` / `socks5h`: the
    /// proxy resolves host names, as here).
    pub fn url(&self) -> String {
        const USERINFO: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');
        let scheme = match self.protocol {
            ProxyProtocol::Http => "http",
            ProxyProtocol::Https => "https",
            ProxyProtocol::Socks4 => "socks4a",
            ProxyProtocol::Socks5 => "socks5h",
        };
        let enc = |s: &str| percent_encoding::utf8_percent_encode(s, USERINFO).to_string();
        let auth = match (&self.username, &self.password) {
            (Some(u), Some(p)) => format!("{}:{}@", enc(u), enc(p)),
            (Some(u), None) => format!("{}@", enc(u)),
            (None, Some(p)) => format!(":{}@", enc(p)),
            (None, None) => String::new(),
        };
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        format!("{scheme}://{auth}{host}:{}", self.port)
    }

    /// For the handshakes of `nexterm_core::net` (an `https` proxy speaks HTTP CONNECT once TLS is up).
    fn core_config(&self) -> nexterm_core::models::ProxyConfig {
        nexterm_core::models::ProxyConfig {
            kind: match self.protocol {
                ProxyProtocol::Http | ProxyProtocol::Https => "http",
                ProxyProtocol::Socks4 => "socks4",
                ProxyProtocol::Socks5 => "socks5",
            }
            .into(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            password: self.password.clone(),
            command: None,
        }
    }
}

/// A bypass list as typed: entries separated by commas, semicolons or new lines.
pub fn parse_bypass(text: &str) -> Vec<String> {
    text.split([',', ';', '\n']).map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()
}

/// Whether `host` matches a bypass entry: `*`, the host itself, `.suffix` / `*.suffix` (the
/// domain and its subdomains), `prefix*` / `*suffix` (`127.*`, the Windows proxy settings),
/// `<local>` (names without a dot). A port in an entry (`host:8080`, `NO_PROXY`) is not compared.
pub fn bypassed(host: &str, list: &[String]) -> bool {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    list.iter().any(|entry| {
        let entry = entry.trim().to_ascii_lowercase();
        let p = if let Some(rest) = entry.strip_prefix('[') {
            rest.split(']').next().unwrap_or("").to_string()
        } else if entry.matches(':').count() == 1 {
            entry.split(':').next().unwrap_or("").to_string()
        } else {
            entry
        };
        if p.is_empty() {
            return false;
        }
        if p == "<local>" {
            return !host.contains('.') && !host.contains(':');
        }
        if p == "*" || p == host {
            return true;
        }
        if let Some(suffix) = p.strip_prefix("*.").or_else(|| p.strip_prefix('.')) {
            return host == suffix || host.ends_with(&format!(".{suffix}"));
        }
        if let Some(suffix) = p.strip_prefix('*') {
            return host.ends_with(suffix);
        }
        if let Some(prefix) = p.strip_suffix('*') {
            return host.starts_with(prefix);
        }
        false
    })
}

/// The collection file's proxy (`opencollection.yml` `config.proxy`), when it is on: `inherit`
/// (Bruno's "use the app setting") and `disabled` mean none here.
pub fn collection_proxy(root: &Value) -> Option<ProxySpec> {
    let p = root.pointer("/config/proxy")?;
    if p.get("disabled").and_then(Value::as_bool) == Some(true) || p.get("inherit").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    ProxySpec::from_config(p.get("config")?).ok()
}

/// A request's own proxy setting (variables not replaced yet).
#[derive(Debug, Clone, PartialEq, Default)]
pub enum RequestProxy {
    /// The collection's proxy when it applies, else the route.
    #[default]
    Inherit,
    /// No proxy: not the collection's either (the route is still taken).
    Direct,
    /// Its own proxy, Bruno's connection config.
    Custom(Value),
}

impl RequestProxy {
    /// An entry of `requestProxies`.
    pub fn from_json(v: &Value) -> Self {
        match v.get("mode").and_then(Value::as_str) {
            Some("direct") => Self::Direct,
            Some("custom") => Self::Custom(v.get("config").cloned().unwrap_or(Value::Null)),
            _ => Self::Inherit,
        }
    }
}

/// The proxy setting of the request at `rel` (`nexterm.json` `requestProxies`).
pub fn request_proxy(collection_dir: &Path, rel: &str) -> RequestProxy {
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return RequestProxy::Inherit;
    }
    std::fs::read(collection_dir.join(NEXTERM_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get(REQUEST_PROXIES).and_then(|m| m.get(rel)).map(RequestProxy::from_json))
        .unwrap_or_default()
}

/// Whether requests' own proxy settings are used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RequestProxyPolicy {
    /// The collection is not trusted: a request's own proxy is ignored (the timeline says so);
    /// "no proxy" still holds (it only takes the collection's proxy away).
    #[default]
    Untrusted,
    Apply,
    /// No proxies at all (the command line's `--noproxy`).
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxySource {
    /// `opencollection.yml` `config.proxy`.
    Collection,
    /// The request's own (`requestProxies`).
    Request,
}

/// `inner`'s description for a route's `over` (none when it goes direct or is not JSON).
fn over_of(inner: &dyn Connector) -> Option<Value> {
    let v: Value = serde_json::from_str(&inner.describe()).ok()?;
    (v.is_object() && v.get("kind").and_then(Value::as_str) != Some("direct")).then_some(v)
}

/// Through a proxy reached over `inner` (the route), except for the hosts its bypass list names.
pub struct ProxyConnector {
    pub inner: Arc<dyn Connector>,
    pub proxy: ProxySpec,
    pub source: ProxySource,
    pub timeout: Duration,
}

impl ProxyConnector {
    pub fn new(inner: Arc<dyn Connector>, proxy: ProxySpec, source: ProxySource) -> Self {
        Self { inner, proxy, source, timeout: TIMEOUT }
    }

    /// `{"kind":"collectionProxy"|"requestProxy","type","host","port","bypassed"?,"over"?}`.
    fn desc(&self, bypassed: bool) -> String {
        let kind = match self.source {
            ProxySource::Collection => "collectionProxy",
            ProxySource::Request => "requestProxy",
        };
        let mut v = json!({ "kind": kind, "type": self.proxy.protocol.as_str(), "host": self.proxy.host, "port": self.proxy.port });
        if bypassed {
            v["bypassed"] = Value::Bool(true);
        }
        if let Some(over) = over_of(&*self.inner) {
            v["over"] = over;
        }
        v.to_string()
    }
}

impl Connector for ProxyConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            if bypassed(host, &self.proxy.bypass) {
                let mut d = self.inner.dial(host, port).await?;
                d.route = Some(self.desc(true));
                return Ok(d);
            }
            let started = Instant::now();
            let p = &self.proxy;
            let work = async {
                let d = self.inner.dial(&p.host, p.port).await.with_context(|| format!("无法连接到代理服务器 {}:{}", p.host, p.port))?;
                let mut stream = d.stream;
                if p.protocol == ProxyProtocol::Https {
                    stream = tls_connect(stream, &p.host, &TlsOptions::default()).await.context("与 HTTPS 代理的 TLS 握手失败")?.0;
                }
                nexterm_core::net::proxy_handshake(&mut stream, host, port, &p.core_config()).await?;
                anyhow::Ok(stream)
            };
            let stream = tokio::time::timeout(self.timeout, work).await.map_err(|_| anyhow!("经代理 {}:{} 连接超时 ({host}:{port})", p.host, p.port))??;
            Ok(Dialed { stream, dns: None, connect: started.elapsed(), remote_addr: None, route: None })
        })
    }

    fn describe(&self) -> String {
        self.desc(false)
    }

    fn route(&self) -> Option<Arc<dyn Connector>> {
        Some(self.inner.route().unwrap_or_else(|| Arc::clone(&self.inner)))
    }
}

/// The route with a note for the timeline: `noProxy` (the request turned proxies off) or
/// `proxyIgnored` (its own proxy was not used: the collection is not trusted).
struct NoteConnector {
    inner: Arc<dyn Connector>,
    kind: &'static str,
}

impl Connector for NoteConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            let mut d = self.inner.dial(host, port).await?;
            d.route = Some(self.describe());
            Ok(d)
        })
    }

    fn describe(&self) -> String {
        let mut v = json!({ "kind": self.kind });
        if let Some(over) = over_of(&*self.inner) {
            v["over"] = over;
        }
        v.to_string()
    }

    fn route(&self) -> Option<Arc<dyn Connector>> {
        Some(self.inner.route().unwrap_or_else(|| Arc::clone(&self.inner)))
    }
}

/// The connector of a request with proxy setting `setting` over `base` (the pane's connector,
/// which may hold the collection's proxy, or the connector of the request whose script runs
/// this one). Variables in the request's proxy are replaced from `scopes`; one that is not
/// defined is an error rather than a proxy at a wrong address.
pub fn request_connector(base: &Arc<dyn Connector>, setting: &RequestProxy, policy: RequestProxyPolicy, scopes: &Scopes) -> Result<Arc<dyn Connector>> {
    let route = || base.route().unwrap_or_else(|| Arc::clone(base));
    match (setting, policy) {
        (RequestProxy::Inherit, _) | (_, RequestProxyPolicy::Off) => Ok(Arc::clone(base)),
        (RequestProxy::Direct, _) => Ok(Arc::new(NoteConnector { inner: route(), kind: "noProxy" })),
        (RequestProxy::Custom(_), RequestProxyPolicy::Untrusted) => Ok(Arc::new(NoteConnector { inner: Arc::clone(base), kind: "proxyIgnored" })),
        (RequestProxy::Custom(config), RequestProxyPolicy::Apply) => {
            let mut interp = Interpolator::new(scopes);
            let config = crate::prepare::interpolate_value(config, &mut interp);
            let missing = interp.take_unresolved();
            if !missing.is_empty() {
                bail!("请求代理设置中有未定义的变量：{}", missing.join(", "));
            }
            let spec = ProxySpec::from_config(&config).context("请求代理设置无效")?;
            Ok(Arc::new(ProxyConnector::new(route(), spec, ProxySource::Request)))
        }
    }
}

/// Points `client` at a request's proxy setting (`RequestSettings::proxy`: `nexterm.json`'s for
/// its path, or an unsaved request's own), over `base` (the connector the client had).
pub fn apply_request_proxy(client: &mut ClientConfig, base: &Arc<dyn Connector>, setting: &RequestProxy, scopes: &Scopes) -> Result<()> {
    client.connector = request_connector(base, setting, client.request_proxy, scopes)?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
