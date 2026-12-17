//! How requests reach a server. Every protocol (HTTP, GraphQL, SSE, WebSocket, gRPC) dials
//! through a [`Connector`]: the app passes one that goes through the session's proxy, SSH jump
//! host, remote node or saved SSH session; the command line runner a direct one. Host names are
//! resolved at the last hop, so `localhost` in a URL is the far end's.
//!
//! TLS is native-tls (SChannel on Windows), with ALPN for HTTP/2 and gRPC.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use futures_util::future::BoxFuture;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};

pub trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}

/// A connected byte stream.
pub type BoxStream = Box<dyn AsyncStream>;

/// A new stream to `host:port`, with how long the parts of connecting took.
pub struct Dialed {
    pub stream: BoxStream,
    /// Name resolution, when the connector resolves on this machine.
    pub dns: Option<Duration>,
    /// Setting up the connection (TCP, and the tunnel when there is one).
    pub connect: Duration,
    /// The address actually connected to, when known (`93.184.216.34:443`).
    pub remote_addr: Option<String>,
    /// How this connection went when that differs from the connector's `describe()` (a host a
    /// proxy is bypassed for); the timeline shows it.
    pub route: Option<String>,
}

pub trait Connector: Send + Sync {
    /// Opens a stream to `host:port` as seen from the last hop of the route.
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>>;

    /// The route for the timeline: "直连", "经 prod-bastion" ... (the app's connectors describe
    /// themselves as JSON, `api/route.rs` `RouteDesc`).
    fn describe(&self) -> String;

    /// The route under a proxy the collection or a request added (`proxy.rs`): what a request
    /// with its own proxy setting goes through instead. `None`: this connector is the route.
    fn route(&self) -> Option<Arc<dyn Connector>> {
        None
    }
}

/// Straight from this machine.
pub struct DirectConnector {
    pub timeout: Duration,
}

impl Default for DirectConnector {
    fn default() -> Self {
        Self { timeout: Duration::from_secs(30) }
    }
}

impl Connector for DirectConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            let host_clean = host.trim_start_matches('[').trim_end_matches(']');
            let started = Instant::now();
            let addrs: Vec<std::net::SocketAddr> = tokio::time::timeout(self.timeout, tokio::net::lookup_host((host_clean, port)))
                .await
                .map_err(|_| anyhow!("解析 {host} 超时"))?
                .with_context(|| format!("无法解析主机 {host}"))?
                .collect();
            let dns = started.elapsed();
            if addrs.is_empty() {
                return Err(anyhow!("无法解析主机 {host}"));
            }
            let started = Instant::now();
            let mut last_err = None;
            for addr in &addrs {
                match tokio::time::timeout(self.timeout, tokio::net::TcpStream::connect(addr)).await {
                    Ok(Ok(tcp)) => {
                        let _ = tcp.set_nodelay(true);
                        return Ok(Dialed { stream: Box::new(tcp), dns: Some(dns), connect: started.elapsed(), remote_addr: Some(addr.to_string()), route: None });
                    }
                    Ok(Err(e)) => last_err = Some(anyhow::Error::new(e)),
                    Err(_) => last_err = Some(anyhow!("连接超时")),
                }
            }
            Err(last_err.unwrap_or_else(|| anyhow!("连接失败")).context(format!("无法连接到 {host}:{port}")))
        })
    }

    fn describe(&self) -> String {
        "直连".into()
    }
}

/// A client certificate for mutual TLS.
#[derive(Clone)]
pub struct ClientIdentity(pub Arc<native_tls::Identity>);

#[derive(Clone, Default)]
pub struct TlsOptions {
    /// Accept any certificate and host name ("忽略证书错误").
    pub insecure: bool,
    /// ALPN protocols to offer, e.g. `["h2", "http/1.1"]`.
    pub alpn: Vec<String>,
    pub identity: Option<ClientIdentity>,
    /// Extra trusted roots (custom CA), PEM or DER.
    pub roots: Vec<Arc<native_tls::Certificate>>,
}

impl TlsOptions {
    /// A PKCS#12 identity (`.pfx` / `.p12`).
    pub fn pkcs12_identity(der: &[u8], password: &str) -> Result<ClientIdentity> {
        Ok(ClientIdentity(Arc::new(native_tls::Identity::from_pkcs12(der, password).context("客户端证书 (PKCS#12) 无效或密码错误")?)))
    }

    /// A PEM certificate chain with its PKCS#8 private key.
    pub fn pem_identity(cert_pem: &[u8], key_pem: &[u8]) -> Result<ClientIdentity> {
        Ok(ClientIdentity(Arc::new(native_tls::Identity::from_pkcs8(cert_pem, key_pem).context("客户端证书 (PEM) 无效：私钥需要是 PKCS#8 格式")?)))
    }

    /// Trusted roots from a PEM (one or more certificates) or DER file.
    pub fn roots_from(bytes: &[u8]) -> Result<Vec<Arc<native_tls::Certificate>>> {
        let text = String::from_utf8_lossy(bytes);
        if text.contains("-----BEGIN CERTIFICATE-----") {
            let mut out = Vec::new();
            for block in text.split("-----END CERTIFICATE-----") {
                if let Some(start) = block.find("-----BEGIN CERTIFICATE-----") {
                    let pem = format!("{}-----END CERTIFICATE-----\n", &block[start..]);
                    out.push(Arc::new(native_tls::Certificate::from_pem(pem.as_bytes()).context("CA 证书无效")?));
                }
            }
            Ok(out)
        } else {
            Ok(vec![Arc::new(native_tls::Certificate::from_der(bytes).context("CA 证书无效")?)])
        }
    }
}

/// What the TLS handshake settled on, for the timeline.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TlsInfo {
    /// The ALPN protocol the server chose (`h2`, `http/1.1`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certificate: Option<CertInfo>,
    pub insecure: bool,
    /// TLS settings of an untrusted collection that were left out (see
    /// `ClientConfig::ignored_tls_settings`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ignored: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    pub subject: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    pub serial: String,
    pub dns_names: Vec<String>,
    /// SHA-256 of the DER, hex.
    pub sha256: String,
}

/// TLS over `stream`, checking the certificate for `host` (unless `insecure`).
pub async fn tls_connect(stream: BoxStream, host: &str, opts: &TlsOptions) -> Result<(BoxStream, TlsInfo)> {
    let mut builder = native_tls::TlsConnector::builder();
    if opts.insecure {
        builder.danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true);
    }
    if !opts.alpn.is_empty() {
        let alpn: Vec<&str> = opts.alpn.iter().map(String::as_str).collect();
        builder.request_alpns(&alpn);
    }
    if let Some(id) = &opts.identity {
        builder.identity((*id.0).clone());
    }
    for root in &opts.roots {
        builder.add_root_certificate((**root).clone());
    }
    let connector = tokio_native_tls::TlsConnector::from(builder.build().context("无法初始化 TLS")?);
    let domain = host.trim_start_matches('[').trim_end_matches(']');
    let tls = connector.connect(domain, stream).await.map_err(|e| anyhow!("TLS 握手失败：{e}"))?;
    let inner = tls.get_ref();
    let alpn = inner.negotiated_alpn().ok().flatten().map(|p| String::from_utf8_lossy(&p).into_owned());
    let certificate = inner.peer_certificate().ok().flatten().and_then(|c| c.to_der().ok()).map(|der| cert_info(&der));
    Ok((Box::new(tls), TlsInfo { alpn, certificate, insecure: opts.insecure, ignored: Vec::new() }))
}

/// Subject, issuer, validity and names of a DER certificate (best effort).
pub fn cert_info(der: &[u8]) -> CertInfo {
    use x509_cert::der::oid::AssociatedOid;
    use x509_cert::der::Decode;
    let sha256 = {
        let d = ring::digest::digest(&ring::digest::SHA256, der);
        d.as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    let Ok(cert) = x509_cert::Certificate::from_der(der) else {
        return CertInfo { sha256, ..Default::default() };
    };
    let tbs = cert.tbs_certificate();
    let mut dns_names = Vec::new();
    if let Some(exts) = tbs.extensions() {
        for ext in exts {
            if ext.extn_id == x509_cert::ext::pkix::SubjectAltName::OID {
                if let Ok(san) = x509_cert::ext::pkix::SubjectAltName::from_der(ext.extn_value.as_bytes()) {
                    for name in san.0 {
                        match name {
                            x509_cert::ext::pkix::name::GeneralName::DnsName(n) => dns_names.push(n.to_string()),
                            x509_cert::ext::pkix::name::GeneralName::IpAddress(ip) => {
                                let b = ip.as_bytes();
                                if b.len() == 4 {
                                    dns_names.push(std::net::Ipv4Addr::new(b[0], b[1], b[2], b[3]).to_string());
                                } else if b.len() == 16 {
                                    let mut a = [0u8; 16];
                                    a.copy_from_slice(b);
                                    dns_names.push(std::net::Ipv6Addr::from(a).to_string());
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
    CertInfo {
        subject: tbs.subject().to_string(),
        issuer: tbs.issuer().to_string(),
        not_before: tbs.validity().not_before.to_string(),
        not_after: tbs.validity().not_after.to_string(),
        serial: tbs.serial_number().as_bytes().iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":"),
        dns_names,
        sha256,
    }
}

/// Default port of a URL scheme.
pub fn default_port(scheme: &str) -> u16 {
    match scheme {
        "https" | "wss" | "grpcs" => 443,
        _ => 80,
    }
}
