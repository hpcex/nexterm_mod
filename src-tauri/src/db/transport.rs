//! How a database pane (and a file pane on FTP / WebDAV / S3) reaches its server: directly,
//! through the session's SOCKS / HTTP proxy, its SSH jump host, its remote node, or a saved SSH
//! session it goes through (`SessionConfig::via`, see `via.rs`; that one wins over the others).
//! Whatever dials through a [`Dialer`] gets every route without knowing them.
//!
//! Drivers that take a stream (PostgreSQL, SQL Server, Redis) dial through [`Dialer`]
//! directly, so TLS sees the real server name. Drivers that only connect by address get a
//! local listener instead: MySQL a single-target forward ([`forward`]), MongoDB and
//! ClickHouse a SOCKS5 proxy ([`socks_shim`]) that resolves every address through the
//! dialer (so replica set members are reached the same way). Both listen on 127.0.0.1 only,
//! and the SOCKS proxy wants a random per-pane password.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use futures_util::future::BoxFuture;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::manager::TerminalSink;
use crate::models::{ProxyConfig, SessionConfig};
use crate::net::{self, BoxedStream};
use crate::ssh_conn::JumpSession;
use crate::via::ViaLink;

pub struct Dialer {
    instance_id: String,
    session: SessionConfig,
    sink: Arc<dyn TerminalSink>,
    jump: Option<Mutex<Option<Arc<JumpSession>>>>,
    proxy: Option<ProxyConfig>,
    /// The saved SSH session gone through (its ID) and its connection, once borrowed.
    via: Option<(String, Mutex<Option<Arc<ViaLink>>>)>,
    /// How that connection was reached last (`ViaLink::route`).
    via_route: std::sync::Mutex<Option<crate::via::ViaRoute>>,
    timeout: Duration,
}

impl Dialer {
    /// Log in to the jump host (or reach the session gone through) now, when there is one, so
    /// a bad login fails the connect.
    pub async fn new(instance_id: &str, session: &SessionConfig, sink: Arc<dyn TerminalSink>, timeout: Duration) -> Result<Arc<Self>> {
        if let Some(via) = session.via_session() {
            let dialer = Arc::new(Self {
                instance_id: instance_id.to_string(),
                session: session.clone(),
                sink,
                jump: None,
                proxy: None,
                via: Some((via.to_string(), Mutex::new(None))),
                via_route: Default::default(),
                timeout,
            });
            dialer.via_link().await?;
            return Ok(dialer);
        }
        let jump_cfg = session.jump_host.as_ref().filter(|j| j.enabled && !j.host.trim().is_empty());
        let proxy = session.proxy.clone().filter(net::is_enabled);
        if proxy.as_ref().is_some_and(|p| p.kind.eq_ignore_ascii_case("command")) && jump_cfg.is_none() {
            bail!("数据库会话不支持 ProxyCommand 代理，请改用 SOCKS / HTTP 代理或跳板机");
        }
        let dialer = Arc::new(Self {
            instance_id: instance_id.to_string(),
            session: session.clone(),
            sink,
            jump: jump_cfg.map(|_| Mutex::new(None)),
            proxy,
            via: None,
            via_route: Default::default(),
            timeout,
        });
        if dialer.jump.is_some() {
            dialer.jump_session().await?;
        }
        Ok(dialer)
    }

    pub fn is_direct(&self) -> bool {
        self.jump.is_none() && self.proxy.is_none() && self.via.is_none()
    }

    /// The route through a saved session, for the pane to show.
    pub fn via_route(&self) -> Option<crate::via::ViaRoute> {
        self.via_route.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// The connection of the session gone through: the one in use while it works, else an open
    /// pane's or a (shared) background login, looked up again.
    async fn via_link(&self) -> Result<Arc<ViaLink>> {
        let (id, slot) = self.via.as_ref().context("no via session")?;
        let mut slot = slot.lock().await;
        if let Some(l) = slot.as_ref().filter(|l| !l.is_closed()) {
            return Ok(Arc::clone(l));
        }
        // The broken one goes first: its background login can close.
        *slot = None;
        let link = crate::via::connect(&self.instance_id, id, &self.sink).await?;
        *self.via_route.lock().unwrap_or_else(|e| e.into_inner()) = Some(link.route().clone());
        *slot = Some(Arc::clone(&link));
        Ok(link)
    }

    async fn jump_session(&self) -> Result<Arc<JumpSession>> {
        let slot = self.jump.as_ref().context("no jump host")?;
        let mut slot = slot.lock().await;
        if let Some(s) = slot.as_ref().filter(|s| !s.is_closed()) {
            return Ok(Arc::clone(s));
        }
        let jump = self.session.jump_host.as_ref().context("no jump host")?;
        let s = Arc::new(JumpSession::connect(&self.instance_id, &self.session, jump, &self.sink).await?);
        *slot = Some(Arc::clone(&s));
        Ok(s)
    }

    /// A byte stream to `host:port`.
    pub fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<BoxedStream>> {
        Box::pin(self.dial_inner(host, port))
    }

    async fn dial_inner(&self, host: &str, port: u16) -> Result<BoxedStream> {
        if self.via.is_some() {
            let via = self.via_link().await?;
            return tokio::time::timeout(self.timeout, via.open(host, port))
                .await
                .with_context(|| format!("连接超时 ({host}:{port})"))?;
        }
        if self.jump.is_some() {
            let jump = self.jump_session().await?;
            return tokio::time::timeout(self.timeout, jump.open(host, port))
                .await
                .with_context(|| format!("连接超时 ({host}:{port})"))?;
        }
        if let Some(node) = crate::node_manager::session_node(&self.session) {
            // Through a remote node: its machine dials the database.
            let node = node.to_string();
            return crate::node_manager::route(&node)?.open_tcp(&node, host, port, self.proxy.as_ref(), self.timeout).await;
        }
        let tcp = net::connect_tcp(host, port, self.proxy.as_ref(), self.timeout).await?;
        Ok(Box::new(tcp))
    }
}

/// A local listener that ends with this value.
pub struct Listener {
    pub port: u16,
    task: JoinHandle<()>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Forward 127.0.0.1:<port> to `host:port` through the dialer.
pub async fn forward(dialer: Arc<Dialer>, host: String, port: u16) -> Result<Listener> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.context("无法监听本地端口")?;
    let local = listener.local_addr()?.port();
    let task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let dialer = Arc::clone(&dialer);
            let host = host.clone();
            tokio::spawn(async move {
                match dialer.dial(&host, port).await {
                    Ok(mut remote) => {
                        let _ = sock.set_nodelay(true);
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut remote).await;
                    }
                    Err(e) => eprintln!("db forward {host}:{port}: {e:#}"),
                }
            });
        }
    });
    Ok(Listener { port: local, task })
}

/// A SOCKS5 proxy on 127.0.0.1:<port> that dials every request through the dialer.
pub struct Shim {
    pub listener: Listener,
    pub user: String,
    pub pass: String,
}

pub async fn socks_shim(dialer: Arc<Dialer>) -> Result<Shim> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.context("无法监听本地端口")?;
    let local = listener.local_addr()?.port();
    let user = "nexterm".to_string();
    let pass = uuid::Uuid::new_v4().simple().to_string();
    let (u, p) = (user.clone(), pass.clone());
    let task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let dialer = Arc::clone(&dialer);
            let (u, p) = (u.clone(), p.clone());
            tokio::spawn(async move {
                let Ok((req, early)) = crate::socks::accept_with_auth(&mut sock, &u, &p).await else { return };
                match dialer.dial(&req.host, req.port).await {
                    Ok(mut remote) => {
                        if sock.write_all(&crate::socks::final_reply(req.version, true)).await.is_err() {
                            return;
                        }
                        if !early.is_empty() && remote.write_all(&early).await.is_err() {
                            return;
                        }
                        let _ = sock.set_nodelay(true);
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut remote).await;
                    }
                    Err(e) => {
                        eprintln!("db socks {}:{}: {e:#}", req.host, req.port);
                        let _ = sock.write_all(&crate::socks::final_reply(req.version, false)).await;
                    }
                }
            });
        }
    });
    Ok(Shim { listener: Listener { port: local, task }, user, pass })
}

/// TLS over a dialed stream (native-tls / SChannel), checking the certificate for `domain`.
pub async fn tls_stream(stream: BoxedStream, connector: native_tls::TlsConnector, domain: &str) -> Result<BoxedStream> {
    let tls = tokio_native_tls::TlsConnector::from(connector)
        .connect(domain, stream)
        .await
        .context("TLS 握手失败")?;
    Ok(Box::new(tls))
}
