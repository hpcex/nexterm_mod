//! Remote nodes on the controller side (design 7 / 8): the saved nodes (`nodes.json`,
//! DPAPI-protected, never synced), one live link per node shared by every window and pane,
//! and the first hop of SSH / Telnet / TCP sessions through a node ([`dial_first_hop`]).
//!
//! A link is opened on demand (first stream, or `node_connect`) and closed [`IDLE_CLOSE`]
//! after its last stream ended. Reconnecting uses the trusted device silently; without one
//! the error starts with [`AUTH_REQUIRED`] so the UI can ask for the password.

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use nexterm_core::net::BoxedStream;
use nexterm_core::node::auth::AuthError;
use nexterm_core::node::client::{self, Auth, ClientConfig, ClientError, NodeClient};
use nexterm_core::node::id::NodeId;
use nexterm_core::node::mux::Mux;
use nexterm_core::node::proto::{Hello, OpenRequest};
use nexterm_core::node::stream::NodeStream;
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::local_secrets::{self, Kind};
use crate::models::{ProtocolType, ProxyConfig, SessionConfig};

/// Error prefix when the node needs a password (no trusted device, or it was revoked).
pub const AUTH_REQUIRED: &str = "node_auth_required";
/// A link without streams is closed after this long.
pub const IDLE_CLOSE: Duration = Duration::from_secs(5 * 60);
/// How long a direct attempt may take when a relay is there to fall back to (a stale LAN
/// address must not delay every reconnect by the full connect timeout).
const DIRECT_FALLBACK: Duration = Duration::from_secs(4);
const NODES_FILE: &str = "nodes.json";

/// One saved node. Keys are base64url without padding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NodeEntry {
    /// 10 digits, no spaces.
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Relay base address; empty: the remote access relay (`settings.remote.relayUrl`).
    #[serde(default)]
    pub relay_url: String,
    /// Direct (LAN) address, `host:port` or `host` (default port); empty: relay only. Tried
    /// before the relay.
    #[serde(default)]
    pub direct: String,
    /// The node's identity key, pinned after the first password login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_pub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_key: Option<String>,
}

impl NodeEntry {
    fn identity(&self) -> Option<[u8; 32]> {
        decode(self.identity_pub.as_deref()?)
    }

    fn device(&self) -> Option<([u8; 16], [u8; 32])> {
        Some((decode(self.device_id.as_deref()?)?, decode(self.device_key.as_deref()?)?))
    }
}

/// What the frontend sees of a saved node (no device key).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    pub id: String,
    pub name: String,
    pub relay_url: String,
    /// `host:port` of the LAN listener, empty when there is none.
    pub direct: String,
    pub identity_pub: Option<String>,
    pub trusted: bool,
    pub online: bool,
}

/// `node_status` and the `node-status` event.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeStatus {
    pub id: String,
    pub online: bool,
    pub rtt_ms: Option<u64>,
    pub hello: Option<Hello>,
    /// Why the link went down, when it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Connecting, and the node's owner has to confirm first ("等待对方确认…").
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub waiting: bool,
}

/// Result of `node_connect`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeConnected {
    pub node: NodeSummary,
    pub status: NodeStatus,
    /// Trusting this computer failed (the link is still up).
    pub trust_error: Option<String>,
}

fn normalize_id(id: &str) -> String {
    NodeId::parse(id).map(|n| n.as_str().to_string()).unwrap_or_else(|_| id.trim().to_string())
}

fn decode<const N: usize>(s: &str) -> Option<[u8; N]> {
    URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).ok()?.try_into().ok()
}

fn encode(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}

/// `nodes.json` under the data directory.
pub fn load_entries(base: &Path) -> Result<Vec<NodeEntry>> {
    let value = Kind::Nodes.read(&base.join(NODES_FILE), true)?;
    Ok(match value {
        Some(v) => serde_json::from_value(v)?,
        None => Vec::new(),
    })
}

pub fn save_entries(base: &Path, list: &[NodeEntry]) -> Result<()> {
    let path = base.join(NODES_FILE);
    local_secrets::write_atomic(&path, &Kind::Nodes.protect(serde_json::to_value(list)?)?)
}

struct Link {
    identity: [u8; 32],
    mux: Mux,
    hello: Hello,
    streams: AtomicUsize,
    /// Bumped whenever the stream count changes, so a stale idle timer does nothing.
    generation: AtomicU64,
}

type Emitter = Box<dyn Fn(&NodeStatus) + Send + Sync>;
type RelayFallback = Box<dyn Fn() -> String + Send + Sync>;

pub struct NodeManager {
    base: PathBuf,
    links: Mutex<HashMap<String, Arc<Link>>>,
    /// One connect at a time per node.
    connecting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    file: Mutex<()>,
    emit: Emitter,
    relay_fallback: RelayFallback,
    idle: Duration,
    client: ClientConfig,
}

impl NodeManager {
    pub fn new(base: PathBuf, emit: Emitter, relay_fallback: RelayFallback) -> Arc<Self> {
        Arc::new(NodeManager {
            base,
            links: Mutex::default(),
            connecting: Mutex::default(),
            file: Mutex::default(),
            emit,
            relay_fallback,
            idle: IDLE_CLOSE,
            client: ClientConfig::default(),
        })
    }

    fn entries(&self) -> Result<Vec<NodeEntry>> {
        let _g = self.file.lock().unwrap_or_else(|e| e.into_inner());
        load_entries(&self.base)
    }

    fn update_entries<T>(&self, f: impl FnOnce(&mut Vec<NodeEntry>) -> T) -> Result<T> {
        let _g = self.file.lock().unwrap_or_else(|e| e.into_inner());
        let mut list = load_entries(&self.base)?;
        let out = f(&mut list);
        save_entries(&self.base, &list)?;
        Ok(out)
    }

    fn entry(&self, id: &str) -> Result<Option<NodeEntry>> {
        Ok(self.entries()?.into_iter().find(|e| e.id == id))
    }

    fn live(&self, id: &str) -> Option<Arc<Link>> {
        let links = self.links.lock().unwrap_or_else(|e| e.into_inner());
        links.get(id).filter(|l| !l.mux.is_closed()).cloned()
    }

    fn summary(&self, e: &NodeEntry) -> NodeSummary {
        NodeSummary {
            id: e.id.clone(),
            name: e.name.clone(),
            relay_url: e.relay_url.clone(),
            direct: e.direct.clone(),
            identity_pub: e.identity_pub.clone(),
            trusted: e.device().is_some(),
            online: self.live(&e.id).is_some(),
        }
    }

    pub fn list(&self) -> Result<Vec<NodeSummary>> {
        Ok(self.entries()?.iter().map(|e| self.summary(e)).collect())
    }

    pub fn status(&self, id: &str) -> NodeStatus {
        let key = normalize_id(id);
        match self.live(&key) {
            Some(l) => NodeStatus {
                id: key,
                online: true,
                rtt_ms: l.mux.last_rtt().map(|d| d.as_millis() as u64),
                hello: Some(l.hello.clone()),
                error: None,
                waiting: false,
            },
            None => NodeStatus { id: key, online: false, rtt_ms: None, hello: None, error: None, waiting: false },
        }
    }

    fn relay_for(&self, entry: Option<&NodeEntry>, explicit: Option<&str>) -> Result<String> {
        let url = match explicit {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            // Explicitly empty: caller chose the default relay instead of any saved custom one.
            Some(_) => (self.relay_fallback)().trim().to_string(),
            None => entry
                .map(|e| e.relay_url.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| (self.relay_fallback)().trim().to_string()),
        };
        if url.is_empty() {
            bail!("未设置中继地址，请在“远程访问”中配置中继");
        }
        Ok(url)
    }

    /// Client settings for one connect: tells the windows when the node's owner has to confirm.
    fn client_for(self: &Arc<Self>, id: &str) -> ClientConfig {
        let me = Arc::downgrade(self);
        let id = id.to_string();
        let on_waiting = client::OnWaiting(Arc::new(move |_left| {
            if let Some(me) = me.upgrade() {
                (me.emit)(&NodeStatus { waiting: true, ..me.status(&id) });
            }
        }));
        ClientConfig { on_waiting: Some(on_waiting), ..self.client.clone() }
    }

    fn connect_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut m = self.connecting.lock().unwrap_or_else(|e| e.into_inner());
        m.entry(id.to_string()).or_default().clone()
    }

    /// Install a new link for `id`, replacing (not closing) an older one: streams on the old
    /// link keep it until they end.
    fn install(self: &Arc<Self>, id: &str, c: client::Connected) -> Arc<Link> {
        let link = Arc::new(Link { identity: c.identity_pub, mux: c.mux, hello: c.hello, streams: AtomicUsize::new(0), generation: AtomicU64::new(0) });
        let old = self.links.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), link.clone());
        if let Some(old) = old {
            if old.streams.load(Ordering::SeqCst) == 0 {
                old.mux.close("已重新连接");
            }
        }
        (self.emit)(&self.status(id));
        let me = Arc::downgrade(self);
        let watched = link.clone();
        let id = id.to_string();
        tauri::async_runtime::spawn(async move {
            let why = watched.mux.closed().await;
            let Some(me) = me.upgrade() else { return };
            let current = {
                let mut links = me.links.lock().unwrap_or_else(|e| e.into_inner());
                let current = links.get(&id).is_some_and(|l| Arc::ptr_eq(l, &watched));
                if current {
                    links.remove(&id);
                }
                current
            };
            if current {
                (me.emit)(&NodeStatus { error: Some(why), ..me.status(&id) });
            }
        });
        self.schedule_idle(&link);
        link
    }

    fn schedule_idle(self: &Arc<Self>, link: &Arc<Link>) {
        let gen = link.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if link.streams.load(Ordering::SeqCst) > 0 {
            return;
        }
        let me = Arc::downgrade(self);
        let link = link.clone();
        let idle = self.idle;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(idle).await;
            if me.upgrade().is_some() && link.generation.load(Ordering::SeqCst) == gen && link.streams.load(Ordering::SeqCst) == 0 {
                link.mux.close("空闲断开");
            }
        });
    }

    /// The live link to `id`, connecting with the trusted device when there is none.
    async fn ensure(self: &Arc<Self>, id: &NodeId) -> Result<Arc<Link>> {
        let key = id.as_str();
        if let Some(l) = self.live(key) {
            return Ok(l);
        }
        let lock = self.connect_lock(key);
        let _g = lock.lock().await;
        if let Some(l) = self.live(key) {
            return Ok(l);
        }
        let entry = self.entry(key)?;
        let Some(entry) = entry else {
            bail!("{AUTH_REQUIRED}: 连接节点 {} 需要密码", id.display());
        };
        let (Some((dev_id, dev_key)), Some(_pinned)) = (entry.device(), entry.identity()) else {
            bail!("{AUTH_REQUIRED}: 连接节点 {} 需要密码", id.display());
        };
        let res = self.open_link(id, Some(&entry), Auth::Device { id: dev_id, key: dev_key }, None, None, self.client_for(key)).await;
        match res {
            Ok((c, _)) => Ok(self.install(key, c)),
            Err(ClientError::Auth(AuthError::UnknownDevice))
            | Err(ClientError::Auth(AuthError::Rejected { reason: nexterm_core::node::auth::RejectReason::UnknownDevice, .. })) => {
                // Revoked on the node: forget the device so the next attempt asks for the password.
                let _ = self.update_entries(|list| {
                    if let Some(e) = list.iter_mut().find(|e| e.id == key) {
                        e.device_id = None;
                        e.device_key = None;
                    }
                });
                bail!("{AUTH_REQUIRED}: 节点 {} 不再信任此设备，请输入密码", id.display())
            }
            Err(e) => {
                (self.emit)(&NodeStatus { error: Some(e.to_string()), ..self.status(key) });
                Err(anyhow!(e.to_string()))
            }
        }
    }

    /// Opens a link to `id`: the direct address first (explicit `direct`, else the saved one;
    /// `Some("")` skips direct), then the relay when one is configured. The second value says
    /// whether the link is direct.
    async fn open_link(
        &self,
        id: &NodeId,
        entry: Option<&NodeEntry>,
        auth: Auth,
        direct: Option<&str>,
        relay_override: Option<&str>,
        cfg: ClientConfig,
    ) -> Result<(client::Connected, bool), ClientError> {
        let address = match direct {
            Some(s) => s.trim().to_string(),
            None => entry.map(|e| e.direct.trim().to_string()).unwrap_or_default(),
        };
        let pinned = entry.and_then(NodeEntry::identity);
        let relay = self.relay_for(entry, relay_override).ok();
        let mut direct_cfg = cfg.clone();
        if relay.is_some() {
            direct_cfg.connect_timeout = direct_cfg.connect_timeout.min(DIRECT_FALLBACK);
        }
        let mut direct_err = None;
        if !address.is_empty() {
            match NodeClient::connect_direct(&address, auth.clone(), pinned, direct_cfg).await {
                // The address must lead to the saved node, not just any node: its ID is what
                // the streams and settings are keyed by.
                Ok((probe, c)) if probe.node_id == *id => return Ok((c, true)),
                Ok((probe, _)) => {
                    direct_err = Some(ClientError::Direct(format!(
                        "{} 上不是节点 {}（对方报出 {}）",
                        address,
                        id.display(),
                        probe.node_id.display()
                    )));
                }
                Err(e) => direct_err = Some(e),
            }
        }
        let Some(relay) = relay else {
            return Err(direct_err.unwrap_or_else(|| ClientError::Relay("未设置中继地址，也没有直连地址".into())));
        };
        match NodeClient::connect(&relay, "", id, auth, pinned, cfg).await {
            Ok(c) => Ok((c, false)),
            // A rejection or a timeout from the node is the real reason; transport failures
            // are reported together with what direct said.
            Err(e @ (ClientError::Auth(_) | ClientError::Timeout)) => Err(e),
            Err(other) => Err(match direct_err {
                Some(d) => ClientError::Direct(format!("直连失败：{d}；中继失败：{other}")),
                None => other,
            }),
        }
    }

    /// Log in with a password (from the UI) to a saved node (by ID) or straight to a LAN
    /// address; pin the identity and, with `trust`, store a device key for silent reconnects.
    pub async fn connect_password(
        self: &Arc<Self>,
        target: &str,
        password: &str,
        trust: bool,
        relay_url: Option<&str>,
        direct: Option<&str>,
    ) -> Result<NodeConnected> {
        let target = target.trim();
        // A LAN address instead of an ID: the node announces its ID in the PROBE.
        let Some(node_id) = NodeId::parse(target).ok() else {
            let address = direct.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(target).to_string();
            if address.is_empty() {
                return Err(anyhow!("请输入节点 ID 或局域网地址"));
            }
            let link = NodeClient::dial_direct(&address, self.client.connect_timeout).await.map_err(|e| anyhow!(e.to_string()))?;
            let node_id = link.probe.node_id;
            let key = node_id.as_str().to_string();
            let pinned = self.entry(&key)?.as_ref().and_then(NodeEntry::identity);
            let c = match link.login(Auth::Password(password.to_string()), pinned, self.client_for(&key)).await {
                Ok(c) => c,
                Err(e) => {
                    (self.emit)(&NodeStatus { error: Some(e.to_string()), ..self.status(&key) });
                    return Err(anyhow!(e.to_string()));
                }
            };
            return self.finish_login(node_id, c, trust, relay_url, Some(address.as_str())).await;
        };
        let key = node_id.as_str().to_string();
        let lock = self.connect_lock(&key);
        let _g = lock.lock().await;
        let entry = self.entry(&key)?;
        let res = self.open_link(&node_id, entry.as_ref(), Auth::Password(password.to_string()), direct, relay_url, self.client_for(&key)).await;
        let c = match res {
            Ok((c, _)) => c,
            Err(e) => {
                // Clears a "waiting for confirmation" shown while the node's owner decided.
                (self.emit)(&NodeStatus { error: Some(e.to_string()), ..self.status(&key) });
                return Err(anyhow!(e.to_string()));
            }
        };
        self.finish_login(node_id, c, trust, relay_url, direct).await
    }

    /// After a successful login: trust the device if asked, save the node and install the link.
    /// `direct` is the address this login used (`Some("")` clears a saved one, `None` keeps it).
    async fn finish_login(
        self: &Arc<Self>,
        node_id: NodeId,
        c: client::Connected,
        trust: bool,
        relay_url: Option<&str>,
        direct: Option<&str>,
    ) -> Result<NodeConnected> {
        let key = node_id.as_str().to_string();
        let identity = encode(&c.identity_pub);
        let hostname = c.hello.hostname.clone();
        let mut trust_error = None;
        let mut device = None;
        if trust {
            match client::request_trust(&c.mux, &nexterm_core::relay_link::computer_name(), client::os_name()).await {
                Ok((d, k)) => device = Some((encode(&d), encode(&k))),
                Err(e) => trust_error = Some(e),
            }
        }
        // Keep the explicitly given relay only when it differs from the fallback; an explicit
        // empty string (or matching fallback) clears a previously saved custom relay.
        let fallback = (self.relay_fallback)();
        let store_relay = relay_url.map(|s| {
            let t = s.trim();
            if t.is_empty() || t == fallback.trim() {
                String::new()
            } else {
                t.to_string()
            }
        });
        let store_direct = direct.map(|s| s.trim().to_string());
        let saved = self.update_entries(|list| {
            let i = match list.iter().position(|e| e.id == key) {
                Some(i) => i,
                None => {
                    list.push(NodeEntry { id: key.clone(), ..Default::default() });
                    list.len() - 1
                }
            };
            let e = &mut list[i];
            if e.name.trim().is_empty() {
                e.name = if hostname.trim().is_empty() { node_id.display() } else { hostname.clone() };
            }
            if let Some(r) = &store_relay {
                e.relay_url = r.clone();
            }
            if let Some(d) = &store_direct {
                e.direct = d.clone();
            }
            e.identity_pub = Some(identity.clone());
            if let Some((d, k)) = &device {
                e.device_id = Some(d.clone());
                e.device_key = Some(k.clone());
            }
            e.clone()
        })?;
        self.install(&key, c);
        Ok(NodeConnected { node: self.summary(&saved), status: self.status(&key), trust_error })
    }

    /// Sets (or with an empty address clears) the direct address of a saved node.
    pub fn set_direct(&self, id: &str, direct: &str) -> Result<()> {
        let key = normalize_id(id);
        let address = direct.trim();
        let address = if address.is_empty() {
            String::new()
        } else {
            let (host, port) = nexterm_core::node::direct::parse_address(address).map_err(|e| anyhow!(e))?;
            nexterm_core::node::direct::format_address(&host, port)
        };
        let found = self.update_entries(|list| {
            let Some(e) = list.iter_mut().find(|e| e.id == key) else { return false };
            e.direct = address.clone();
            true
        })?;
        if !found {
            bail!("未找到节点 {key}");
        }
        (self.emit)(&self.status(&key));
        Ok(())
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<()> {
        let key = normalize_id(id);
        let found = self.update_entries(|list| {
            list.iter_mut().find(|e| e.id == key).map(|e| e.name = name.trim().to_string()).is_some()
        })?;
        if !found {
            bail!("未找到节点 {id}");
        }
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        let key = normalize_id(id);
        self.update_entries(|list| list.retain(|e| e.id != key))?;
        self.connecting.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        let link = self.links.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        if let Some(l) = link {
            l.mux.close("节点已删除");
            (self.emit)(&self.status(&key));
        }
        Ok(())
    }

    /// A TCP connection to `host:port` made by the node (through `proxy` on the node's side).
    pub async fn open_tcp(
        self: &Arc<Self>,
        node: &str,
        host: &str,
        port: u16,
        proxy: Option<&ProxyConfig>,
        timeout: Duration,
    ) -> Result<BoxedStream> {
        let proxy = proxy.filter(|p| nexterm_core::net::is_enabled(p));
        if proxy.is_some_and(|p| p.kind.eq_ignore_ascii_case("command")) {
            bail!("经节点连接时不能使用 ProxyCommand");
        }
        let req = OpenRequest::Tcp {
            host: host.to_string(),
            port,
            proxy: proxy.cloned(),
            timeout_ms: Some(timeout.as_millis() as u64),
        };
        Ok(self.open(node, req, timeout, &format!("{host}:{port}")).await?.stream)
    }

    /// Opens any stream on the node (serial port, its adb server, a pseudo terminal, ...).
    /// `what` names the target in error messages.
    pub async fn open(self: &Arc<Self>, node: &str, req: OpenRequest, timeout: Duration, what: &str) -> Result<NodeOpened> {
        let id = NodeId::parse(node).map_err(|e| anyhow!(e))?;
        let link = self.ensure(&id).await?;
        link.streams.fetch_add(1, Ordering::SeqCst);
        link.generation.fetch_add(1, Ordering::SeqCst);
        let guard = StreamGuard { manager: self.clone(), link: link.clone() };
        let opened = tokio::time::timeout(timeout + Duration::from_secs(5), link.mux.open(req))
            .await
            .map_err(|_| anyhow!("经节点 {} 连接 {} 超时", id.display(), what))?;
        let (mut stream, ok) = opened.map_err(|e| anyhow!("经节点 {} 连接 {} 失败：{}", id.display(), what, e))?;
        let ctrl = stream.ctrl();
        let ctrl_rx = stream.take_ctrl_rx();
        Ok(NodeOpened { link, stream: Box::new(GuardedStream { inner: stream, _guard: guard }), ctrl, ctrl_rx, info: ok.info })
    }

    /// Calls an RPC of the node (`serial.list`, `shell.list`, `adb.pair`, ...).
    pub async fn rpc(self: &Arc<Self>, node: &str, op: &str, args: serde_json::Value) -> Result<serde_json::Value> {
        let id = NodeId::parse(node).map_err(|e| anyhow!(e))?;
        let link = self.ensure(&id).await?;
        link.streams.fetch_add(1, Ordering::SeqCst);
        link.generation.fetch_add(1, Ordering::SeqCst);
        let _guard = StreamGuard { manager: self.clone(), link: link.clone() };
        link.mux.rpc(op, args).await.map_err(|e| anyhow!("节点 {}：{}", id.display(), e))
    }
}

/// Counts a stream on its link; the last one to go starts the idle timer.
struct StreamGuard {
    manager: Arc<NodeManager>,
    link: Arc<Link>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        if self.link.streams.fetch_sub(1, Ordering::SeqCst) == 1 {
            let current = self.manager.live_is(&self.link);
            if current {
                self.manager.schedule_idle(&self.link);
            } else {
                // Replaced by a newer link: nothing else uses this one.
                self.link.mux.close("已重新连接");
            }
        }
    }
}

impl NodeManager {
    fn live_is(&self, link: &Arc<Link>) -> bool {
        self.links.lock().unwrap_or_else(|e| e.into_inner()).values().any(|l| Arc::ptr_eq(l, link))
    }
}

struct GuardedStream {
    inner: NodeStream,
    _guard: StreamGuard,
}

impl AsyncRead for GuardedStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for GuardedStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// ---- process-wide access (session tasks have no AppContext) ----

static GLOBAL: OnceLock<Arc<NodeManager>> = OnceLock::new();

pub fn init(manager: Arc<NodeManager>) {
    let _ = GLOBAL.set(manager);
}

pub fn global() -> Option<Arc<NodeManager>> {
    GLOBAL.get().cloned()
}

/// The node a session goes through, if any.
pub fn session_node(session: &SessionConfig) -> Option<&str> {
    session.node.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// Protocols that cannot use a node yet fail before connecting.
/// Every protocol can go through a node except SQLite, which is a file on this computer.
pub fn check_supported(session: &SessionConfig) -> Result<(), String> {
    if session_node(session).is_none() {
        return Ok(());
    }
    let sqlite = session.protocol == ProtocolType::Database
        && session.db.as_ref().is_some_and(|d| d.engine.trim().eq_ignore_ascii_case("sqlite"));
    if sqlite {
        return Err("SQLite 是本机文件，不能经节点连接".into());
    }
    Ok(())
}

fn node_route<'a>(nodes: Option<&'a Arc<NodeManager>>, node: &str) -> Result<&'a Arc<NodeManager>> {
    nodes.with_context(|| format!("无法经节点 {node} 连接：节点功能未初始化"))
}

/// The first hop of an SSH session (or its jump host): through `session.node`, or what
/// `net::connect_stream` does today (direct, SOCKS / HTTP proxy, ProxyCommand).
pub async fn dial_first_hop(
    nodes: Option<&Arc<NodeManager>>,
    session: &SessionConfig,
    host: &str,
    port: u16,
    user: &str,
    timeout: Duration,
) -> Result<BoxedStream> {
    match session_node(session) {
        None => nexterm_core::net::connect_stream(host, port, user, session.proxy.as_ref(), timeout).await,
        Some(node) => node_route(nodes, node)?.open_tcp(node, host, port, session.proxy.as_ref(), timeout).await,
    }
}

/// The first hop of a Telnet / raw TCP session: through `session.node`, or what
/// `net::connect_tcp` does today (no ProxyCommand; `TCP_NODELAY` set).
pub async fn dial_tcp(
    nodes: Option<&Arc<NodeManager>>,
    session: &SessionConfig,
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<BoxedStream> {
    match session_node(session) {
        None => Ok(Box::new(nexterm_core::net::connect_tcp(host, port, session.proxy.as_ref(), timeout).await?)),
        Some(node) => node_route(nodes, node)?.open_tcp(node, host, port, session.proxy.as_ref(), timeout).await,
    }
}

/// A stream opened on a node, with its control side (resize / exit code for pseudo terminals).
pub struct NodeOpened {
    link: Arc<Link>,
    pub stream: BoxedStream,
    pub ctrl: nexterm_core::node::stream::CtrlSender,
    pub ctrl_rx: Option<tokio::sync::mpsc::UnboundedReceiver<nexterm_core::node::proto::Ctrl>>,
    /// The node's OPEN_OK info.
    pub info: serde_json::Value,
}

impl NodeOpened {
    /// Bind to this exact authenticated connection, even if a new link has replaced it.
    pub fn bind_files(&self, slot: &crate::files::node::Slot) -> Option<Arc<()>> {
        crate::files::node::bind(slot, self.link.mux.clone(), &self.link.hello, self.link.identity)
    }
}

/// The manager, or why a session through `node` cannot be made.
pub fn route(node: &str) -> Result<Arc<NodeManager>> {
    global().with_context(|| format!("无法经节点 {node} 连接：节点功能未初始化"))
}

// ---- commands ----

/// Serial ports and shells on a node's machine (the session form's dropdowns).
#[tauri::command]
pub async fn node_rpc(ctx: State<'_, crate::AppContext>, id: String, op: String, args: Option<serde_json::Value>) -> R<serde_json::Value> {
    const ALLOWED: &[&str] = &["serial.list", "shell.list", "node.info"];
    if !ALLOWED.contains(&op.as_str()) {
        return Err(format!("不支持的操作：{op}"));
    }
    ctx.nodes.rpc(&id, &op, args.unwrap_or(serde_json::Value::Null)).await.map_err(err)
}

/// Starts the node program with a window (`nexterm-node-gui.exe`, installed next to nexterm.exe),
/// to share this computer as a node. A running one is brought to the front by its single instance.
#[tauri::command]
pub fn node_open_host_app() -> R<()> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bin = if cfg!(windows) { "nexterm-node-gui.exe" } else { "nexterm-node-gui" };
    let gui = exe.with_file_name(bin);
    if !gui.is_file() {
        return Err(format!("未找到 {}（随安装包提供，便携版需要单独下载）", gui.display()));
    }
    std::process::Command::new(&gui).spawn().map(|_| ()).map_err(|e| format!("启动 {} 失败：{e}", gui.display()))
}

type R<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tauri::command]
pub fn node_list(ctx: State<'_, crate::AppContext>) -> R<Vec<NodeSummary>> {
    ctx.nodes.list().map_err(err)
}

#[tauri::command]
pub async fn node_connect(
    ctx: State<'_, crate::AppContext>,
    id: String,
    password: String,
    trust: bool,
    relay_url: Option<String>,
    direct: Option<String>,
) -> R<NodeConnected> {
    let nodes = ctx.nodes.clone();
    nodes.connect_password(&id, &password, trust, relay_url.as_deref(), direct.as_deref()).await.map_err(err)
}

/// Sets (or with an empty string clears) the direct (LAN) address of a saved node.
#[tauri::command]
pub fn node_set_direct(ctx: State<'_, crate::AppContext>, id: String, direct: String) -> R<()> {
    ctx.nodes.set_direct(&id, &direct).map_err(err)
}

#[tauri::command]
pub fn node_rename(ctx: State<'_, crate::AppContext>, id: String, name: String) -> R<()> {
    ctx.nodes.rename(&id, &name).map_err(err)
}

#[tauri::command]
pub fn node_remove(ctx: State<'_, crate::AppContext>, id: String) -> R<()> {
    ctx.nodes.remove(&id).map_err(err)
}

#[tauri::command]
pub fn node_status(ctx: State<'_, crate::AppContext>, id: String) -> NodeStatus {
    ctx.nodes.status(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manager(base: &Path) -> Arc<NodeManager> {
        NodeManager::new(base.to_path_buf(), Box::new(|_| {}), Box::new(String::new))
    }

    fn entry() -> NodeEntry {
        NodeEntry {
            id: "1234567890".into(),
            name: "lab".into(),
            relay_url: "https://relay.example.com".into(),
            direct: "192.168.1.20:7590".into(),
            identity_pub: Some(encode(&[7; 32])),
            device_id: Some(encode(&[1; 16])),
            device_key: Some(encode(&[2; 32])),
        }
    }

    #[test]
    fn entry_json_shape() {
        let v = serde_json::to_value(entry()).unwrap();
        assert_eq!(v["relayUrl"], "https://relay.example.com");
        assert_eq!(v["direct"], "192.168.1.20:7590");
        assert!(v.get("deviceKey").is_some());
        let back: NodeEntry = serde_json::from_value(v).unwrap();
        assert_eq!(back, entry());
        assert_eq!(back.device(), Some(([1; 16], [2; 32])));
        assert_eq!(back.identity(), Some([7; 32]));
        let bare: NodeEntry = serde_json::from_value(serde_json::json!({"id": "1234567890"})).unwrap();
        assert!(bare.device().is_none() && bare.identity().is_none());
        assert!(bare.direct.is_empty());
    }

    #[test]
    fn old_entry_with_unknown_fields_loads() {
        // nodes.json written by older versions carries `relayOnly`; it is ignored.
        let old: NodeEntry = serde_json::from_value(serde_json::json!({"id": "1234567890", "relayUrl": "https://relay.example.com", "relayOnly": true})).unwrap();
        assert_eq!(old.relay_url, "https://relay.example.com");
        assert_eq!(old.id, "1234567890");
    }

    #[cfg(windows)]
    #[test]
    fn nodes_file_round_trip_encrypted() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_entries(dir.path()).unwrap().is_empty());
        save_entries(dir.path(), &[entry()]).unwrap();
        let disk = std::fs::read_to_string(dir.path().join(NODES_FILE)).unwrap();
        assert!(!disk.contains("relay.example.com") && disk.contains("nexterm-dpapi-v1"));
        assert_eq!(load_entries(dir.path()).unwrap(), vec![entry()]);

        let m = manager(dir.path());
        m.rename("1234567890", " lab 2 ").unwrap();
        assert!(m.rename("1111111111", "x").is_err());
        let list = m.list().unwrap();
        assert_eq!(list[0].name, "lab 2");
        assert!(list[0].trusted && !list[0].online);
        assert!(!serde_json::to_string(&list).unwrap().contains(&encode(&[2; 32])));
        m.remove("1234567890").unwrap();
        assert!(m.list().unwrap().is_empty());
    }

    #[test]
    fn nodes_are_not_synced() {
        for (_, files) in crate::sync::CATEGORIES {
            assert!(!files.contains(&"nodes"));
        }
        assert!(Kind::named("nodes").is_none());
    }

    #[test]
    fn unsupported_protocols_fail_early() {
        let mut s = SessionConfig { node: Some("1234567890".into()), ..Default::default() };
        for p in [
            ProtocolType::Ssh,
            ProtocolType::Telnet,
            ProtocolType::Tcp,
            ProtocolType::Serial,
            ProtocolType::Rdp,
            ProtocolType::Vnc,
            ProtocolType::Adb,
            ProtocolType::Database,
            ProtocolType::Powershell,
            ProtocolType::Cmd,
            ProtocolType::Wsl,
            ProtocolType::GitBash,
            ProtocolType::Custom,
        ] {
            s.protocol = p;
            assert!(check_supported(&s).is_ok(), "{:?}", s.protocol);
        }
        s.protocol = ProtocolType::Database;
        s.db = Some(crate::models::DbConfig { engine: "sqlite".into(), ..Default::default() });
        assert_eq!(check_supported(&s).unwrap_err(), "SQLite 是本机文件，不能经节点连接");
        s.node = Some("  ".into());
        assert!(check_supported(&s).is_ok());
    }

    #[tokio::test]
    async fn dial_without_node_is_unchanged() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let s = SessionConfig::default();
        assert!(dial_first_hop(None, &s, "127.0.0.1", port, "u", Duration::from_secs(5)).await.is_ok());
        assert!(dial_tcp(None, &s, "127.0.0.1", port, Duration::from_secs(5)).await.is_ok());
        // Same errors as before for ProxyCommand on TCP sessions.
        let cmd = SessionConfig {
            proxy: Some(ProxyConfig { kind: "command".into(), command: Some("x".into()), ..Default::default() }),
            ..Default::default()
        };
        let e = dial_tcp(None, &cmd, "127.0.0.1", port, Duration::from_secs(5)).await.err().unwrap();
        assert!(format!("{e:#}").contains("ProxyCommand 只能用于 SSH 会话"));
    }

    #[tokio::test]
    async fn node_rejects_proxy_command_and_needs_auth() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(dir.path());
        let mut s = SessionConfig {
            node: Some("1234567890".into()),
            proxy: Some(ProxyConfig { kind: "command".into(), command: Some("nc %h %p".into()), ..Default::default() }),
            ..Default::default()
        };
        let e = dial_first_hop(Some(&m), &s, "10.0.0.1", 22, "u", Duration::from_secs(5)).await.err().unwrap();
        assert_eq!(e.to_string(), "经节点连接时不能使用 ProxyCommand");
        s.proxy = None;
        // Unknown node (no saved device): the UI must ask for the password.
        let e = dial_tcp(Some(&m), &s, "10.0.0.1", 23, Duration::from_secs(5)).await.err().unwrap();
        assert!(e.to_string().starts_with(AUTH_REQUIRED), "{e}");
        let e = dial_tcp(None, &s, "10.0.0.1", 23, Duration::from_secs(5)).await.err().unwrap();
        assert!(e.to_string().contains("未初始化"));
    }

    #[test]
    fn direct_address_normalized_and_cleared() {
        let dir = tempfile::tempdir().unwrap();
        save_entries(dir.path(), &[entry()]).unwrap();
        let m = manager(dir.path());
        m.set_direct("1234567890", " my-pc ").unwrap();
        assert_eq!(m.list().unwrap()[0].direct, "my-pc:7590");
        m.set_direct("1234567890", "[fe80::1]:7000").unwrap();
        assert_eq!(m.list().unwrap()[0].direct, "[fe80::1]:7000");
        assert!(m.set_direct("1234567890", "host:99999").is_err());
        assert!(m.set_direct("1111111111", "10.0.0.1").is_err());
        m.set_direct("1234567890", "  ").unwrap();
        assert!(m.list().unwrap()[0].direct.is_empty());
    }

    #[test]
    fn relay_address_order() {
        let dir = tempfile::tempdir().unwrap();
        let m = NodeManager::new(dir.path().into(), Box::new(|_| {}), Box::new(|| "https://fallback".into()));
        let e = entry();
        assert_eq!(m.relay_for(Some(&e), Some(" https://given ")).unwrap(), "https://given");
        assert_eq!(m.relay_for(Some(&e), Some("")).unwrap(), "https://fallback");
        assert_eq!(m.relay_for(Some(&e), None).unwrap(), "https://relay.example.com");
        assert_eq!(m.relay_for(None, None).unwrap(), "https://fallback");
        let none = manager(dir.path());
        assert!(none.relay_for(None, Some("")).is_err());
    }
}
