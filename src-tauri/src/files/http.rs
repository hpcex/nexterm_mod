//! The HTTP client of a WebDAV / S3 pane. Direct sessions connect straight to the server.
//! Sessions through a proxy, an SSH jump host or a remote node get a local forward
//! (`db::transport::forward`) and the client resolves the server's name to it, so TLS still
//! checks the real name; the URLs then carry no port and the `Host` header is set by hand.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use reqwest::{Method, RequestBuilder, Response};

use crate::db::transport::{self, Dialer, Listener};
use crate::manager::TerminalSink;
use crate::models::SessionConfig;

pub struct Http {
    pub client: reqwest::Client,
    pub https: bool,
    /// The server as named in URLs (no port when forwarded).
    url_host: String,
    /// `host[:port]` of the real server: the Host header, and what S3 signs.
    pub host_header: String,
    forwarded: bool,
    _forward: Option<Listener>,
    /// The saved SSH session gone through (`Dialer::via_route`).
    pub route: Option<crate::via::ViaRoute>,
}

pub fn is_ip(host: &str) -> bool {
    host.trim_start_matches('[').trim_end_matches(']').parse::<std::net::IpAddr>().is_ok()
}

pub fn proxy_command(session: &SessionConfig) -> bool {
    session
        .proxy
        .as_ref()
        .filter(|p| crate::net::is_enabled(p))
        .is_some_and(|p| p.kind.eq_ignore_ascii_case("command"))
        && !session.jump_host.as_ref().is_some_and(|j| j.enabled && !j.host.trim().is_empty())
}

impl Http {
    /// A client for `host:port`; `aliases` are other names of the same server (S3 bucket
    /// subdomains) that must reach it the same way.
    pub async fn new(
        instance_id: &str,
        session: &SessionConfig,
        sink: Arc<dyn TerminalSink>,
        https: bool,
        host: &str,
        port: u16,
        insecure: bool,
        aliases: &[String],
    ) -> Result<Self> {
        if proxy_command(session) {
            bail!("文件会话不支持 ProxyCommand 代理，请改用 SOCKS / HTTP 代理或跳板机");
        }
        let default_port = if https { 443 } else { 80 };
        let port = if port == 0 { default_port } else { port };
        let host_header = if port == default_port { host.to_string() } else { format!("{host}:{port}") };
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            // A redirected PROPFIND / PUT would turn into a GET.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(120))
            .pool_idle_timeout(Duration::from_secs(60))
            .user_agent(concat!("Nexterm/", env!("CARGO_PKG_VERSION")));
        if insecure {
            builder = builder.danger_accept_invalid_certs(true);
        }
        let node = crate::node_manager::session_node(session).is_some();
        let dialer = Dialer::new(instance_id, session, sink, Duration::from_secs(20)).await?;
        let (url_host, forward) = if dialer.is_direct() && !node {
            (host_header.clone(), None)
        } else {
            let fwd = transport::forward(Arc::clone(&dialer), host.to_string(), port).await?;
            let local = std::net::SocketAddr::from(([127, 0, 0, 1], fwd.port));
            builder = builder.http1_only();
            // An address is never resolved: the URL names the forward itself (a certificate
            // for an IP address then needs `insecure`).
            if is_ip(host) {
                (format!("127.0.0.1:{}", fwd.port), Some(fwd))
            } else {
                builder = builder.resolve(host, local);
                for a in aliases {
                    builder = builder.resolve(a, local);
                }
                (host.to_string(), Some(fwd))
            }
        };
        let client = builder.build().context("无法创建 HTTP 客户端")?;
        let route = dialer.via_route();
        Ok(Self { client, https, url_host, forwarded: forward.is_some(), host_header, _forward: forward, route })
    }

    /// "https://host[:port]" for URLs (`host` overrides the server name, S3 buckets).
    pub fn origin_for(&self, host: Option<&str>) -> String {
        let scheme = if self.https { "https" } else { "http" };
        match host {
            None => format!("{scheme}://{}", self.url_host),
            Some(h) => {
                // The same port as the server's.
                let port = self.host_header.rsplit_once(':').filter(|_| !self.host_header.starts_with('[')).map(|(_, p)| p);
                match port {
                    Some(p) if !self.forwarded => format!("{scheme}://{h}:{p}"),
                    _ => format!("{scheme}://{h}"),
                }
            }
        }
    }

    /// The Host header for a request to `host` (None: the server's).
    pub fn host_for(&self, host: Option<&str>) -> String {
        match host {
            None => self.host_header.clone(),
            Some(h) => match self.host_header.rsplit_once(':').filter(|_| !self.host_header.starts_with('[')) {
                Some((_, p)) => format!("{h}:{p}"),
                None => h.to_string(),
            },
        }
    }

    pub fn request(&self, method: Method, url: &str, host: Option<&str>) -> RequestBuilder {
        let req = self.client.request(method, url);
        if self.forwarded {
            req.header(reqwest::header::HOST, self.host_for(host))
        } else {
            req
        }
    }
}

/// A failed response as an error: status and the start of the body.
pub async fn error(what: &str, resp: Response) -> anyhow::Error {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let detail = summary(&body);
    if detail.is_empty() {
        anyhow::anyhow!("{what}: HTTP {status}")
    } else {
        anyhow::anyhow!("{what}: HTTP {status} {detail}")
    }
}

/// The readable part of an error body: S3's <Message>, else the text without tags.
fn summary(body: &str) -> String {
    if let Ok(doc) = super::xml::parse(body) {
        let code = doc.find_text("Code").unwrap_or("");
        let msg = doc.find_text("Message").unwrap_or("");
        let both = format!("{code} {msg}");
        if !both.trim().is_empty() {
            return both.trim().chars().take(300).collect();
        }
    }
    let mut out = String::new();
    let mut tag = false;
    for c in body.chars() {
        match c {
            '<' => tag = true,
            '>' => {
                tag = false;
                out.push(' ');
            }
            c if !tag => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect()
}

/// A transport failure (not an HTTP status): readable, with the cause chain.
pub fn send_error(what: &str, e: reqwest::Error) -> anyhow::Error {
    let mut msg = format!("{what}: {e}");
    let mut src = std::error::Error::source(&e);
    while let Some(s) = src {
        msg.push_str(&format!(": {s}"));
        src = s.source();
    }
    anyhow::anyhow!(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_summaries() {
        let s3 = "<?xml version=\"1.0\"?><Error><Code>NoSuchBucket</Code><Message>The bucket does not exist</Message></Error>";
        assert_eq!(summary(s3), "NoSuchBucket The bucket does not exist");
        assert_eq!(summary("<html><body><h1>403 Forbidden</h1></body></html>"), "403 Forbidden");
        assert_eq!(summary(""), "");
    }
}
