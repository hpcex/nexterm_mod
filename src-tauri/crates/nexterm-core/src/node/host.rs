//! The node side of the remote node feature (design 4, 7, 9): keeps the identity, passwords,
//! trusted devices and settings of one node, comes online at the relay, authenticates every
//! controller that joins, and serves its streams.
//!
//! Used by the `nexterm-node` program and (later) by the full client acting as a node. Split in:
//! - `host.rs`: [`NodeHost`], its state and the owner API (status, kick, revoke, passwords).
//! - `host_link.rs`: one controller link (handshake, lockouts, encrypted mux, OPEN / RPC handling).
//! - `host_relay.rs`: the relay connection (register / online, reconnect, client dispatch).
//! - `host_direct.rs`: the LAN listener (`[direct]`), one link per TCP connection.
//! - `host_store.rs`: files in the data directory.

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};

use super::audit::AuditLog;
use super::devices::{device_id_hex, DeviceId, TrustedDevices, DEVICE_ID_LEN};
use super::host_store::{NodeConfig, NodeStore};
use super::id::{Identity, NodeId};
use super::mux::Mux;
use super::password::{self, Lockouts, OneTimePassword, PasswordKind, VERIFIER_LEN};
use super::policy::Policy;
use super::stream::CtrlSender;

pub use super::host_link::{connect_checked, LinkEnd};
pub use super::host_relay::RelayError;

/// A controller must finish the handshake within this time (contract item 1).
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How many failed handshakes `status` keeps.
const FAILURE_HISTORY: usize = 50;
/// Window of [`HostStatus::recent_failure_count`].
pub const RECENT_FAILURE_WINDOW: Duration = Duration::from_secs(10 * 60);
/// How long a connection waits for the owner's confirmation ("新连接需要确认"); no answer
/// declines it (AUTH_REJECT ConfirmTimeout). The controller keeps waiting while AUTH_PENDING arrives.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(30);

/// A controller that authenticated and waits for the owner's confirmation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    /// Answer with [`NodeHost::answer_approval`] (control commands `approve` / `deny`).
    pub id: u64,
    pub auth: AuthKind,
    /// Hex device ID for trusted devices.
    pub device: Option<String>,
    pub device_name: String,
    pub peer: String,
    /// Unix milliseconds when it is declined without an answer.
    pub expires_at: u64,
}

/// Told about every connection that waits for confirmation (the GUI shows a dialog, the CLI
/// asks on its terminal). The answer comes back through [`NodeHost::answer_approval`]; whether a
/// connection needs confirmation is `[auth] require_confirm` / `confirm_trusted` in `node.toml`.
pub type ApprovalHook = Arc<dyn Fn(ApprovalRequest) + Send + Sync>;

/// Connections waiting for the owner.
#[derive(Default)]
pub(super) struct Approvals {
    next: u64,
    pending: BTreeMap<u64, (ApprovalRequest, oneshot::Sender<bool>)>,
}

/// How a controller authenticated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthKind {
    Device,
    OneTime,
    Permanent,
}

impl AuthKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthKind::Device => "device",
            AuthKind::OneTime => "one_time",
            AuthKind::Permanent => "permanent",
        }
    }
}

impl From<PasswordKind> for AuthKind {
    fn from(k: PasswordKind) -> Self {
        match k {
            PasswordKind::OneTime => AuthKind::OneTime,
            PasswordKind::Permanent => AuthKind::Permanent,
        }
    }
}

/// State of the relay connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum RelayState {
    /// Not started yet, or no relay configured.
    Idle,
    Connecting,
    Online,
    /// Waiting before the next attempt; `error` is why the last one ended.
    Offline { error: String },
}

/// State of the direct (LAN, no relay) listener (`node.toml` `[direct]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum DirectState {
    /// No `[direct] listen` set.
    Disabled,
    /// `addr` is the bound socket; `reach` what to type on another computer (LAN IP and
    /// computer name with the port).
    Listening { addr: String, reach: Vec<String> },
    /// The address in `node.toml` cannot be used, or the port could not be opened.
    Error { error: String },
}

impl Default for DirectState {
    fn default() -> Self {
        DirectState::Disabled
    }
}

// ---------------------------------------------------------------------------------------------
// Status (serializable: the control endpoint sends it as JSON)

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStatus {
    /// `<session>/<stream>`, the argument of `kill`.
    pub key: String,
    /// `tcp`, ...
    pub kind: String,
    pub target: String,
    /// Unix milliseconds.
    pub since: u64,
    /// Bytes from the target to the controller.
    pub bytes_in: u64,
    /// Bytes from the controller to the target.
    pub bytes_out: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    /// Session number, the argument of `kill`.
    pub id: u64,
    pub auth: AuthKind,
    /// Hex device ID when the controller is (or became) a trusted device.
    pub device: Option<String>,
    pub device_name: String,
    pub peer: String,
    /// Unix milliseconds.
    pub since: u64,
    pub rtt_ms: Option<u64>,
    pub streams: Vec<StreamStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureRecord {
    /// Unix milliseconds.
    pub time: u64,
    /// `one_time` / `permanent` / `device` / empty for malformed handshakes.
    pub auth: String,
    pub peer: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    /// Bare digits; `None` until the relay assigned one.
    pub node_id: Option<String>,
    pub name: String,
    pub relay: String,
    pub relay_state: RelayState,
    /// The LAN listener (older nodes do not send it).
    #[serde(default)]
    pub direct: DirectState,
    pub one_time_enabled: bool,
    pub permanent_set: bool,
    pub trusted_devices: usize,
    pub sessions: Vec<SessionStatus>,
    /// Newest last.
    pub recent_failures: Vec<FailureRecord>,
    /// Failures in the last [`RECENT_FAILURE_WINDOW`].
    pub recent_failure_count: usize,
    /// Connections waiting for confirmation (older nodes do not send it).
    #[serde(default)]
    pub pending: Vec<ApprovalRequest>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSummary {
    /// Hex, the argument of `revoke`.
    pub id: String,
    pub name: String,
    pub os: String,
    pub auth_kind: PasswordKind,
    pub created_at: u64,
    pub last_seen: u64,
    /// Connections of this device right now.
    pub connections: usize,
}

// ---------------------------------------------------------------------------------------------
// Internal state

pub(super) struct StreamEntry {
    pub kind: &'static str,
    pub target: String,
    pub since: u64,
    pub bytes_in: Arc<AtomicU64>,
    pub bytes_out: Arc<AtomicU64>,
    pub ctrl: CtrlSender,
}

pub(super) struct SessionEntry {
    pub auth: AuthKind,
    pub device: Option<DeviceId>,
    pub device_name: String,
    pub peer: String,
    pub since: u64,
    pub kill: watch::Sender<Option<String>>,
    pub mux: Option<Mux>,
    pub streams: BTreeMap<u32, StreamEntry>,
}

pub(super) struct State {
    pub cfg: NodeConfig,
    pub identity: Arc<Identity>,
    pub node_id: Option<NodeId>,
    pub relay: RelayState,
    pub direct: DirectState,
    pub devices: TrustedDevices,
    pub permanent: Option<[u8; VERIFIER_LEN]>,
    pub otp: OneTimePassword,
    /// Bumped on every one-time password change.
    pub otp_gen: u64,
    /// `w` of the current one-time password (by generation), derived on first use.
    pub otp_w: Option<(u64, [u8; VERIFIER_LEN])>,
    pub lockouts: Lockouts,
    pub sessions: BTreeMap<u64, SessionEntry>,
    pub next_session: u64,
    pub failures: VecDeque<FailureRecord>,
}

impl State {
    /// The policy of a session right now (trusted devices: their own, else `[default_policy]`;
    /// password logins: `[password_policy]`, else `[default_policy]`).
    pub fn policy_for(&self, s: &SessionEntry) -> Policy {
        if s.auth == AuthKind::Device {
            if let Some(d) = s.device.and_then(|id| self.devices.get(&id).cloned()) {
                if !d.policy.is_null() {
                    if let Ok(p) = serde_json::from_value::<Policy>(d.policy) {
                        return p;
                    }
                }
            }
            return self.cfg.default_policy.clone();
        }
        self.cfg.password_policy.clone().unwrap_or_else(|| self.cfg.default_policy.clone())
    }

    /// Open streams counted against a session's limit: all streams of the same trusted device,
    /// or of this session alone for a password login.
    pub fn stream_count(&self, sid: u64) -> usize {
        let Some(s) = self.sessions.get(&sid) else { return 0 };
        match (s.auth, s.device) {
            (AuthKind::Device, Some(dev)) => self
                .sessions
                .values()
                .filter(|o| o.auth == AuthKind::Device && o.device == Some(dev))
                .map(|o| o.streams.len())
                .sum(),
            _ => s.streams.len(),
        }
    }

    pub fn rotate_otp(&mut self, now: u64) {
        self.otp.rotate(now);
        self.otp_changed();
    }

    pub fn otp_changed(&mut self) {
        self.otp_gen += 1;
        self.otp_w = None;
    }

    pub fn push_failure(&mut self, f: FailureRecord) {
        if self.failures.len() >= FAILURE_HISTORY {
            self.failures.pop_front();
        }
        self.failures.push_back(f);
    }

    pub fn display_name(&self) -> String {
        if self.cfg.name.trim().is_empty() {
            crate::relay_link::computer_name()
        } else {
            self.cfg.name.trim().to_string()
        }
    }

    fn kill_where(&self, reason: &str, pred: impl Fn(u64, &SessionEntry) -> bool) -> usize {
        let mut n = 0;
        for (_, s) in self.sessions.iter().filter(|(id, s)| pred(**id, s)) {
            let _ = s.kill.send(Some(reason.to_string()));
            n += 1;
        }
        n
    }
}

pub(super) struct Inner {
    pub store: NodeStore,
    pub audit: AuditLog,
    #[cfg(windows)]
    pub offline_file_roots: Mutex<std::collections::HashSet<String>>,
    started: Instant,
    pub state: Mutex<State>,
    cfg_mtime: Mutex<Option<SystemTime>>,
    /// Bumped to make the relay loop reconnect (relay settings or identity changed).
    pub reconnect: watch::Sender<u64>,
    /// Bumped to make the direct listener re-read `[direct]` (and rebind).
    pub direct_changed: watch::Sender<u64>,
    pub shutdown: watch::Sender<bool>,
    /// Password handshakes waiting for PW_DONE.
    pub pending_pw: AtomicUsize,
    /// Time allowed for a whole handshake, in milliseconds.
    handshake_ms: AtomicU64,
    /// Told about connections waiting for confirmation (GUI / CLI prompt).
    approval: Mutex<Option<ApprovalHook>>,
    approvals: Mutex<Approvals>,
    /// Time a connection waits for confirmation, in milliseconds.
    approval_ms: AtomicU64,
}

impl Inner {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Monotonic milliseconds (lockouts).
    pub fn mono_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    pub fn handshake_timeout(&self) -> Duration {
        Duration::from_millis(self.handshake_ms.load(Ordering::Relaxed))
    }

    pub fn kick_reconnect(&self) {
        self.reconnect.send_modify(|v| *v += 1);
    }

    /// The node ID; a node without one (never registered at a relay) takes the ID derived from
    /// its identity key ([`NodeId::from_public_key`]) and stores it. Passwords are salted with
    /// the ID, so a direct-only node needs one too.
    pub fn ensure_id(&self) -> Result<NodeId, String> {
        let id = {
            let st = self.lock();
            if let Some(id) = st.node_id {
                return Ok(id);
            }
            NodeId::from_public_key(&st.identity.public_key())
        };
        self.store.save_node_id(Some(&id))?;
        let mut st = self.lock();
        if st.node_id.is_none() {
            st.node_id = Some(id);
            st.otp_changed();
            host_log(&format!("节点 ID：{}（由身份密钥生成）", id.display()));
        }
        Ok(st.node_id.unwrap_or(id))
    }

    pub fn approval(&self) -> Option<ApprovalHook> {
        self.approval.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn approval_timeout(&self) -> Duration {
        Duration::from_millis(self.approval_ms.load(Ordering::Relaxed))
    }

    /// Registers a waiting connection (assigns its id); the receiver gets the owner's answer.
    pub fn add_approval(&self, mut req: ApprovalRequest) -> (ApprovalRequest, oneshot::Receiver<bool>) {
        let (tx, rx) = oneshot::channel();
        let mut a = self.approvals.lock().unwrap_or_else(|e| e.into_inner());
        a.next += 1;
        req.id = a.next;
        a.pending.insert(req.id, (req.clone(), tx));
        (req, rx)
    }

    pub fn remove_approval(&self, id: u64) {
        self.approvals.lock().unwrap_or_else(|e| e.into_inner()).pending.remove(&id);
    }

    pub fn pending_approvals(&self) -> Vec<ApprovalRequest> {
        self.approvals.lock().unwrap_or_else(|e| e.into_inner()).pending.values().map(|(r, _)| r.clone()).collect()
    }
}

pub(super) fn unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub(super) fn unix_secs() -> u64 {
    unix_ms() / 1000
}

/// Node log line (stderr).
pub(super) fn host_log(msg: &str) {
    eprintln!("[node] {msg}");
}

use host_log as log;

/// Parses a hex device ID (as shown by `devices`).
pub fn parse_device_id(s: &str) -> Result<DeviceId, String> {
    let s = s.trim();
    if s.len() != DEVICE_ID_LEN * 2 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("设备 ID 应为 32 位十六进制".into());
    }
    let mut out = [0u8; DEVICE_ID_LEN];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| "设备 ID 无效".to_string())?;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// NodeHost

/// One node. Cheap to clone.
#[derive(Clone)]
pub struct NodeHost {
    pub(super) inner: Arc<Inner>,
}

impl NodeHost {
    /// Loads everything from `store` (creating the identity key on first use). `node.toml` must
    /// exist ([`NodeStore::save_config`]).
    pub fn open(store: NodeStore) -> Result<NodeHost, String> {
        store.ensure_dir()?;
        let cfg = store.load_config()?;
        let mtime = store.config_mtime();
        let identity = store.load_or_create_identity()?;
        let node_id = store.load_node_id()?;
        let devices = store.load_devices()?;
        let permanent = store.load_permanent()?;
        Ok(Self::with_parts(store, cfg, mtime, identity, node_id, devices, permanent))
    }

    fn with_parts(
        store: NodeStore,
        cfg: NodeConfig,
        mtime: Option<SystemTime>,
        identity: Identity,
        node_id: Option<NodeId>,
        devices: TrustedDevices,
        permanent: Option<[u8; VERIFIER_LEN]>,
    ) -> NodeHost {
        warn_invalid_rules(&cfg);
        let rotation = cfg.auth.rotation().unwrap_or_default();
        let audit = AuditLog::new(store.dir());
        let state = State {
            cfg,
            identity: Arc::new(identity),
            node_id,
            relay: RelayState::Idle,
            direct: DirectState::Disabled,
            devices,
            permanent,
            otp: OneTimePassword::new(rotation, unix_secs()),
            otp_gen: 0,
            otp_w: None,
            lockouts: Lockouts::default(),
            sessions: BTreeMap::new(),
            next_session: 1,
            failures: VecDeque::new(),
        };
        NodeHost {
            inner: Arc::new(Inner {
                store,
                audit,
                #[cfg(windows)]
                offline_file_roots: Mutex::default(),
                started: Instant::now(),
                state: Mutex::new(state),
                cfg_mtime: Mutex::new(mtime),
                reconnect: watch::channel(0).0,
                direct_changed: watch::channel(0).0,
                shutdown: watch::channel(false).0,
                pending_pw: AtomicUsize::new(0),
                handshake_ms: AtomicU64::new(HANDSHAKE_TIMEOUT.as_millis() as u64),
                approval: Mutex::new(None),
                approvals: Mutex::new(Approvals::default()),
                approval_ms: AtomicU64::new(APPROVAL_TIMEOUT.as_millis() as u64),
            }),
        }
    }

    pub fn store(&self) -> &NodeStore {
        &self.inner.store
    }

    pub fn node_id(&self) -> Option<NodeId> {
        self.inner.lock().node_id
    }

    /// [`NodeHost::node_id`], generating and storing the identity-derived ID when a relay never
    /// assigned one (a node used on the LAN only).
    pub fn ensure_node_id(&self) -> Result<NodeId, String> {
        self.inner.ensure_id()
    }

    pub fn identity_public_key(&self) -> [u8; 32] {
        self.inner.lock().identity.public_key()
    }

    pub fn config(&self) -> NodeConfig {
        self.inner.lock().cfg.clone()
    }

    /// Re-reads `node.toml` when its modification time changed. Returns whether it was applied;
    /// a file that does not parse is reported and the old settings stay.
    pub fn reload_config_if_changed(&self) -> bool {
        let mtime = self.inner.store.config_mtime();
        {
            let mut cur = self.inner.cfg_mtime.lock().unwrap_or_else(|e| e.into_inner());
            if *cur == mtime {
                return false;
            }
            *cur = mtime;
        }
        match self.inner.store.load_config() {
            Ok(cfg) => {
                self.apply_config(cfg);
                log("node.toml 已重新加载");
                true
            }
            Err(e) => {
                log(&format!("忽略修改后的 node.toml：{e}"));
                false
            }
        }
    }

    /// Applies new settings (also used by the full client, which keeps them elsewhere).
    pub fn apply_config(&self, cfg: NodeConfig) {
        warn_invalid_rules(&cfg);
        let (reconnect, direct) = {
            let mut st = self.inner.lock();
            let reconnect = st.cfg.relay.trim() != cfg.relay.trim() || st.cfg.token != cfg.token;
            let direct = st.cfg.direct != cfg.direct;
            if let Ok(rot) = cfg.auth.rotation() {
                if rot != st.otp.policy {
                    let had = st.otp.code().map(str::to_string);
                    st.otp.set_policy(rot, unix_secs());
                    if st.otp.code().map(str::to_string) != had {
                        st.otp_changed();
                    }
                }
            }
            #[cfg(windows)]
            self.inner.offline_file_roots.lock().unwrap_or_else(|e| e.into_inner()).retain(|root| {
                cfg.default_policy.file_roots.contains(root) || cfg.password_policy.as_ref().is_some_and(|p| p.file_roots.contains(root))
            });
            st.cfg = cfg;
            (reconnect, direct)
        };
        if reconnect {
            self.inner.kick_reconnect();
        }
        if direct {
            self.inner.direct_changed.send_modify(|v| *v += 1);
        }
    }

    /// Periodic work: interval rotation of the one-time password and `node.toml` reloads.
    pub fn tick(&self) {
        {
            let mut st = self.inner.lock();
            if st.otp.tick(unix_secs()) {
                st.otp_changed();
            }
        }
        self.reload_config_if_changed();
    }

    /// Installs (or removes) the hook told about connections that wait for confirmation.
    pub fn set_approval(&self, hook: Option<ApprovalHook>) {
        *self.inner.approval.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    /// Connections waiting for the owner's confirmation, oldest first.
    pub fn pending_approvals(&self) -> Vec<ApprovalRequest> {
        self.inner.pending_approvals()
    }

    /// Lets in (`allow`) or declines a waiting connection; `false` when it no longer waits.
    pub fn answer_approval(&self, id: u64, allow: bool) -> bool {
        let entry = self.inner.approvals.lock().unwrap_or_else(|e| e.into_inner()).pending.remove(&id);
        match entry {
            Some((_, tx)) => tx.send(allow).is_ok(),
            None => false,
        }
    }

    /// Changes how long a connection waits for confirmation (tests).
    pub fn set_approval_timeout(&self, t: Duration) {
        self.inner.approval_ms.store(t.as_millis() as u64, Ordering::Relaxed);
    }

    /// Changes the handshake time limit (tests).
    pub fn set_handshake_timeout(&self, t: Duration) {
        self.inner.handshake_ms.store(t.as_millis() as u64, Ordering::Relaxed);
    }

    /// Registers at the relay (or comes online with the stored ID) once, stores the ID and
    /// disconnects (`init`).
    pub async fn register(&self) -> Result<NodeId, RelayError> {
        super::host_relay::register_once(&self.inner).await
    }

    /// Stops [`NodeHost::run`].
    pub fn shutdown(&self) {
        self.inner.shutdown.send_replace(true);
    }

    // ---- one-time and permanent password ----

    /// The current one-time password, `None` when one-time passwords are off.
    pub fn one_time_code(&self) -> Option<String> {
        self.inner.lock().otp.code().map(str::to_string)
    }

    /// Changes the one-time password now; returns the new one.
    pub fn rotate_one_time(&self) -> Option<String> {
        let mut st = self.inner.lock();
        st.rotate_otp(unix_secs());
        st.otp.code().map(str::to_string)
    }

    pub fn permanent_set(&self) -> bool {
        self.inner.lock().permanent.is_some()
    }

    /// Sets the permanent password (stored as its verifier). With `revoke_devices`, every
    /// trusted device is revoked and disconnected as well (design 4.3).
    pub fn set_permanent_password(&self, password: &str, revoke_devices: bool) -> Result<(), String> {
        password::validate_permanent(password)?;
        let node_id = match self.node_id() {
            Some(id) => id,
            // A direct-only node never got one from a relay.
            None if self.config().direct.enabled => self.ensure_node_id()?,
            None => return Err("节点还没有 ID，请先连上中继完成登记".into()),
        };
        let w = password::verifier(password, &node_id);
        self.inner.store.save_permanent(Some(&w))?;
        self.inner.lock().permanent = Some(w);
        if revoke_devices {
            self.revoke_all_devices()?;
        }
        Ok(())
    }

    pub fn clear_permanent_password(&self) -> Result<(), String> {
        self.inner.store.save_permanent(None)?;
        self.inner.lock().permanent = None;
        Ok(())
    }

    // ---- devices ----

    pub fn devices(&self) -> Vec<DeviceSummary> {
        let st = self.inner.lock();
        st.devices
            .devices
            .iter()
            .map(|d| DeviceSummary {
                id: device_id_hex(&d.device_id),
                name: d.name.clone(),
                os: d.os.clone(),
                auth_kind: d.auth_kind,
                created_at: d.created_at,
                last_seen: d.last_seen,
                connections: st.sessions.values().filter(|s| s.device == Some(d.device_id)).count(),
            })
            .collect()
    }

    /// Removes a trusted device and disconnects it. Returns whether it existed.
    pub fn revoke_device(&self, id: &DeviceId) -> Result<bool, String> {
        let mut st = self.inner.lock();
        let mut next = st.devices.clone();
        if !next.revoke(id) {
            return Ok(false);
        }
        self.inner.store.save_devices(&next)?;
        st.devices = next;
        st.kill_where("此设备已被节点撤销信任", |_, s| s.device == Some(*id));
        Ok(true)
    }

    pub fn revoke_all_devices(&self) -> Result<usize, String> {
        let mut st = self.inner.lock();
        let mut next = st.devices.clone();
        let n = next.revoke_all();
        self.inner.store.save_devices(&next)?;
        st.devices = next;
        st.kill_where("此设备已被节点撤销信任", |_, s| s.device.is_some());
        Ok(n)
    }

    // ---- connections ----

    pub fn status(&self) -> HostStatus {
        let st = self.inner.lock();
        let now = unix_ms();
        let window = RECENT_FAILURE_WINDOW.as_millis() as u64;
        HostStatus {
            node_id: st.node_id.map(|id| id.as_str().to_string()),
            name: st.display_name(),
            relay: st.cfg.relay.clone(),
            relay_state: st.relay.clone(),
            direct: st.direct.clone(),
            one_time_enabled: st.otp.code().is_some(),
            permanent_set: st.permanent.is_some(),
            trusted_devices: st.devices.devices.len(),
            sessions: st
                .sessions
                .iter()
                .map(|(id, s)| SessionStatus {
                    id: *id,
                    auth: s.auth,
                    device: s.device.as_ref().map(device_id_hex),
                    device_name: s.device_name.clone(),
                    peer: s.peer.clone(),
                    since: s.since,
                    rtt_ms: s.mux.as_ref().and_then(|m| m.last_rtt()).map(|d| d.as_millis() as u64),
                    streams: s
                        .streams
                        .iter()
                        .map(|(sid, e)| StreamStatus {
                            key: format!("{id}/{sid}"),
                            kind: e.kind.to_string(),
                            target: e.target.clone(),
                            since: e.since,
                            bytes_in: e.bytes_in.load(Ordering::Relaxed),
                            bytes_out: e.bytes_out.load(Ordering::Relaxed),
                        })
                        .collect(),
                })
                .collect(),
            recent_failures: st.failures.iter().cloned().collect(),
            recent_failure_count: st.failures.iter().filter(|f| now.saturating_sub(f.time) <= window).count(),
            pending: self.inner.pending_approvals(),
        }
    }

    /// Disconnects one controller connection.
    pub fn kick_session(&self, session: u64) -> bool {
        let st = self.inner.lock();
        st.kill_where("节点断开了此连接", |id, _| id == session) > 0
    }

    /// Closes one stream (`CLOSE` with a message to the controller).
    pub fn kick_stream(&self, session: u64, stream: u32) -> bool {
        let st = self.inner.lock();
        match st.sessions.get(&session).and_then(|s| s.streams.get(&stream)) {
            Some(e) => {
                e.ctrl.abort("节点关闭了此连接");
                true
            }
            None => false,
        }
    }

    /// Disconnects every connection of a trusted device.
    pub fn kick_device(&self, id: &DeviceId) -> usize {
        self.inner.lock().kill_where("节点断开了此设备", |_, s| s.device == Some(*id))
    }

    /// `kill` argument: `<session>`, `<session>/<stream>` (as in [`HostStatus`]) or a hex device ID.
    pub fn kill(&self, target: &str) -> Result<String, String> {
        let t = target.trim();
        if let Some((a, b)) = t.split_once('/') {
            let (Ok(sess), Ok(stream)) = (a.trim().parse::<u64>(), b.trim().parse::<u32>()) else {
                return Err(format!("无效的流：{t}"));
            };
            return if self.kick_stream(sess, stream) {
                Ok(format!("已关闭流 {sess}/{stream}"))
            } else {
                Err(format!("没有流 {sess}/{stream}"))
            };
        }
        if let Ok(sess) = t.parse::<u64>() {
            return if self.kick_session(sess) {
                Ok(format!("已断开连接 {sess}"))
            } else {
                Err(format!("没有连接 {sess}"))
            };
        }
        let dev = parse_device_id(t).map_err(|_| format!("无法识别 {t}：应为连接编号、连接编号/流编号或设备 ID"))?;
        match self.kick_device(&dev) {
            0 => Err(format!("设备 {t} 当前没有连接")),
            n => Ok(format!("已断开设备 {t} 的 {n} 个连接")),
        }
    }

    // ---- identity ----

    /// Generates a new identity and forgets the node ID, trusted devices and permanent password
    /// (`id --reset`). The relay loop reconnects and registers the new identity.
    pub fn reset_identity(&self) -> Result<(), String> {
        let identity = Identity::generate()?;
        self.inner.store.save_identity(&identity)?;
        self.inner.store.save_node_id(None)?;
        self.inner.store.save_permanent(None)?;
        self.inner.store.save_devices(&TrustedDevices::default())?;
        {
            let mut st = self.inner.lock();
            st.identity = Arc::new(identity);
            st.node_id = None;
            st.permanent = None;
            st.devices = TrustedDevices::default();
            st.rotate_otp(unix_secs());
            st.kill_where("节点更换了身份", |_, _| true);
        }
        self.inner.kick_reconnect();
        // The direct listener announces the new identity (and takes its derived ID).
        self.inner.direct_changed.send_modify(|v| *v += 1);
        Ok(())
    }

    /// Serves one controller link whose byte payloads arrive on `rx` and leave on `tx`
    /// (the relay loop does this per relay client; tests use in-memory channels). `peer` is
    /// a label for logs and the audit. Returns when the link ends;
    /// `LinkEnd::kick` says the transport should drop the client (R_KICK).
    pub async fn serve_link(
        &self,
        peer: &str,
        rx: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        tx: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    ) -> LinkEnd {
        super::host_link::serve(self.inner.clone(), peer, rx, tx).await
    }

    /// Runs the relay loop and the direct listener until [`NodeHost::shutdown`]: registers or
    /// comes online, serves controllers, reconnects with backoff. Also ticks interval rotation
    /// and config reloads.
    pub async fn run(&self) {
        // A direct-only node needs its ID before anyone connects (or the wizard shows it).
        if self.config().direct.enabled {
            if let Err(e) = self.ensure_node_id() {
                log(&format!("保存节点 ID 失败：{e}"));
            }
        }
        let ticker = {
            let host = self.clone();
            let mut stop = self.inner.shutdown.subscribe();
            tokio::spawn(async move {
                let mut every = tokio::time::interval(Duration::from_secs(2));
                loop {
                    tokio::select! {
                        _ = every.tick() => host.tick(),
                        _ = stop.wait_for(|s| *s) => return,
                    }
                }
            })
        };
        let direct = tokio::spawn(super::host_direct::run(self.inner.clone()));
        super::host_relay::run(self.inner.clone()).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), direct).await;
        ticker.abort();
    }

    /// Builds a host from parts without touching `node.toml` (tests, the full client).
    pub fn from_parts(
        store: NodeStore,
        cfg: NodeConfig,
        identity: Identity,
        node_id: Option<NodeId>,
    ) -> Result<NodeHost, String> {
        store.ensure_dir()?;
        let devices = store.load_devices()?;
        let permanent = store.load_permanent()?;
        Ok(Self::with_parts(store, cfg, None, identity, node_id, devices, permanent))
    }
}

fn warn_invalid_rules(cfg: &NodeConfig) {
    for (name, p) in [("default_policy", Some(&cfg.default_policy)), ("password_policy", cfg.password_policy.as_ref())] {
        if let Some(p) = p {
            for r in p.invalid_rules() {
                log(&format!("警告：[{name}] 中的规则无效，已忽略：{r}"));
            }
        }
    }
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
