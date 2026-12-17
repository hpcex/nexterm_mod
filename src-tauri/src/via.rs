//! Sessions that go through a saved SSH session (`SessionConfig::via`): database, file and
//! remote desktop sessions, and anything else that dials through `db::transport::Dialer`.
//!
//! The referenced session is looked up among the saved ones whenever a connection needs it,
//! with its credentials applied, so editing it (address, login, its own jump host / proxy /
//! node / host key check) changes every session that goes through it. Only SSH sessions can
//! be gone through and they never go through one themselves, so references cannot loop.
//!
//! - **An open pane**: when the session is connected in an SSH pane, that connection is
//!   borrowed: channels are opened on it (`SshShared::open_direct`) without a second login
//!   (or a second 2FA). The borrower holds the connection (`SshLink`), and an SSH pane that
//!   ends only disconnects when it held the last reference, so closing the pane keeps the
//!   connection open until the last borrower is gone.
//! - **No open pane**: the session is logged in once in the background (host key prompts go to
//!   the pane that asked) and shared by everything that goes through it ([`Pool`]); the login
//!   is closed [`IDLE`] after its last user is gone.
//!
//! When a borrowed connection ends, the channels on it end too; whoever dials next looks for
//! an open pane again, else logs in again.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result};
use futures_util::future::BoxFuture;

use crate::manager::TerminalSink;
use crate::models::{ProtocolType, SessionConfig};
use crate::net::BoxedStream;
use crate::ssh_conn::SshLink;

/// How long a background login stays open after its last user is gone.
pub const IDLE: Duration = Duration::from_secs(300);

pub const MISSING: &str = "经由的会话不存在或已删除，请在会话设置里重新选择";

/// What resolving a reference needs from the app (set once at start-up, `lib.rs`).
pub trait Env: Send + Sync {
    /// The saved session `id` to go through (see [`pick`]), its credentials applied.
    fn saved(&self, id: &str) -> Result<SessionConfig, String>;
    /// An SSH pane where session `id` is connected: the pane's name and its connection.
    fn pane(&self, id: &str) -> Option<(String, SshLink)>;
    /// The SSH pane `instance_id` (saved session or not): its name and its connection.
    fn pane_by_instance(&self, instance_id: &str) -> Option<(String, SshLink)>;
}

static ENV: OnceLock<Box<dyn Env>> = OnceLock::new();

pub fn init(env: Box<dyn Env>) {
    let _ = ENV.set(env);
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The session `id` among the saved `sessions`, when it is an SSH session.
pub fn pick(sessions: &[SessionConfig], id: &str) -> Result<SessionConfig, String> {
    let found = sessions.iter().find(|s| s.id == id).ok_or_else(|| MISSING.to_string())?;
    if found.protocol != ProtocolType::Ssh {
        return Err(format!("经由的会话「{}」不是 SSH 会话，请在会话设置里重新选择", name_of(found)));
    }
    let mut session = found.clone();
    session.via = None;
    Ok(session)
}

/// How a session is named in routes and errors: its label, else `user@host:port`.
pub fn name_of(s: &SessionConfig) -> String {
    let label = s.label.trim();
    if !label.is_empty() {
        return label.to_string();
    }
    let user = s.username.trim();
    let user = if user.is_empty() { String::new() } else { format!("{user}@") };
    format!("{user}{}:{}", s.host.trim(), s.port)
}

/// Before connecting: a session that goes through a saved session uses only that route (its
/// jump host, proxy and node are dropped); a `via` the session cannot use is dropped.
pub fn normalize(session: &mut SessionConfig) {
    if session.via_session().is_some() {
        session.jump_host = None;
        session.proxy = None;
        session.node = None;
    } else {
        session.via = None;
    }
}

/// Background logins of the same session with the same connection settings are shared; an
/// edited session gets a new one (the old one closes once its users are gone).
fn pool_key(id: &str, s: &SessionConfig) -> String {
    let what = serde_json::json!([
        s.host.trim(),
        s.port,
        s.username.trim(),
        s.auth_type,
        s.password,
        s.private_key_path,
        s.passphrase,
        s.jump_host,
        s.proxy,
        s.node,
        s.skip_host_key_check,
        s.keep_alive_secs,
        s.extra.get("sftpCommand"),
    ]);
    let mut h = DefaultHasher::new();
    what.to_string().hash(&mut h);
    format!("{id}#{:016x}", h.finish())
}

/// How a connection to go through was reached, for the panes to show (in the UI's language:
/// `utils/apiRoute.ts` `viaRouteText`): the session's name, and the pane whose connection is
/// borrowed (none: a background login).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViaRoute {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
}

impl ViaRoute {
    /// For error messages: "prod-bastion（复用窗格“prod-bastion”的连接）" / "prod-bastion（后台登录）".
    pub fn text(&self) -> String {
        match &self.pane {
            Some(pane) => format!("{}（复用窗格“{pane}”的连接）", self.name),
            None => format!("{}（后台登录）", self.name),
        }
    }
}

/// A connection to go through: a borrowed pane's, or a background login (counted as one of
/// its users while this lives).
pub struct ViaLink {
    link: SshLink,
    _lease: Option<Lease<SshLink>>,
    route: ViaRoute,
}

impl ViaLink {
    pub fn route(&self) -> &ViaRoute {
        &self.route
    }

    pub fn is_closed(&self) -> bool {
        self.link.is_closed()
    }

    /// A stream to `host:port` as the SSH server sees it (`localhost` is that server).
    /// Boxed: callers in generic code cannot otherwise prove the future `Send` (CLAUDE.md).
    pub fn open<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<BoxedStream>> {
        Box::pin(async move {
            let channel = self.link.open_direct(host, port).await.with_context(|| format!("经 {}", self.route.text()))?;
            Ok(Box::new(channel.into_stream()) as BoxedStream)
        })
    }
}

fn pool() -> &'static Arc<Pool<SshLink>> {
    static POOL: OnceLock<Arc<Pool<SshLink>>> = OnceLock::new();
    POOL.get_or_init(|| Pool::new(IDLE))
}

/// The connection of the saved session `via`, for the pane `instance_id`: an open pane's, else
/// the shared background login (made now when there is none; host key prompts go to `sink`).
pub fn connect<'a>(instance_id: &'a str, via: &'a str, sink: &'a Arc<dyn TerminalSink>) -> BoxFuture<'a, Result<Arc<ViaLink>>> {
    Box::pin(async move {
        let env = ENV.get().context("经由会话功能未初始化")?;
        let target = env.saved(via).map_err(anyhow::Error::msg)?;
        let name = name_of(&target);
        if let Some((pane, link)) = env.pane(via) {
            return Ok(Arc::new(ViaLink { link, _lease: None, route: ViaRoute { name, pane: Some(pane) } }));
        }
        let key = pool_key(via, &target);
        let mut login = target;
        // Keepalives notice a dead connection, so the users reconnect instead of hanging.
        login.keep_alive_secs = login.keep_alive_secs.max(15);
        let what = name.clone();
        let (link, lease) = pool()
            .acquire(&key, move || -> BoxFuture<'a, Result<SshLink>> {
                Box::pin(async move {
                    crate::ssh_conn::connect_link(instance_id, &login, sink)
                        .await
                        .with_context(|| format!("登录经由的会话「{what}」失败（先在窗格中打开这个会话，就会复用它的连接）"))
                })
            })
            .await?;
        Ok(Arc::new(ViaLink { link, _lease: Some(lease), route: ViaRoute { name, pane: None } }))
    })
}

pub const PANE_CLOSED: &str = "经由的 SSH 窗格已关闭或已断开，请重新选择路由";

/// The name of the SSH pane `instance_id` while it is connected.
pub fn pane_name(instance_id: &str) -> Option<String> {
    ENV.get()?.pane_by_instance(instance_id).map(|(name, _)| name)
}

/// The connection of the SSH pane `instance_id` (a saved session or a quick connection), borrowed
/// like an open pane of a saved session: closing the pane keeps it while this lives.
pub fn pane_link(instance_id: &str) -> Result<ViaLink> {
    let env = ENV.get().context("经由会话功能未初始化")?;
    let (pane, link) = env.pane_by_instance(instance_id).filter(|(_, l)| !l.is_closed()).context(PANE_CLOSED)?;
    Ok(ViaLink { link, _lease: None, route: ViaRoute { name: pane.clone(), pane: Some(pane) } })
}

// ---------------------------------------------------------------------------------------
// Background logins

/// A shared login: whether it still works.
pub(crate) trait Live: Clone + Send + Sync + 'static {
    fn closed(&self) -> bool;
}

impl Live for SshLink {
    fn closed(&self) -> bool {
        self.is_closed()
    }
}

struct Entry<L> {
    link: Option<L>,
    /// Leases out, logins in progress included.
    users: usize,
    /// Changes whenever the entry is used or let go: an expiry armed earlier then does nothing.
    epoch: u64,
    /// One login at a time per entry: the others wait and share it.
    login: Arc<tokio::sync::Mutex<()>>,
}

/// Logins by key, shared by their users and closed `idle` after the last one is gone.
pub(crate) struct Pool<L> {
    entries: Mutex<HashMap<String, Entry<L>>>,
    idle: Duration,
}

/// One user of a pooled login; dropping it lets go.
pub(crate) struct Lease<L: Live> {
    pool: Arc<Pool<L>>,
    key: String,
}

impl<L: Live> Drop for Lease<L> {
    fn drop(&mut self) {
        let Some(epoch) = self.pool.check_in(&self.key) else { return };
        let pool = Arc::clone(&self.pool);
        let key = std::mem::take(&mut self.key);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(pool.idle).await;
            // Dropped outside the pool's lock.
            drop(pool.expire(&key, epoch));
        });
    }
}

impl<L: Live> Pool<L> {
    pub(crate) fn new(idle: Duration) -> Arc<Self> {
        Arc::new(Self { entries: Mutex::default(), idle })
    }

    /// The login under `key`, made with `login` when there is none that works (users arriving
    /// meanwhile wait for it). A failed login is not kept: the next user tries again.
    pub(crate) async fn acquire<'a, F>(self: &Arc<Self>, key: &str, login: F) -> Result<(L, Lease<L>)>
    where
        F: FnOnce() -> BoxFuture<'a, Result<L>> + Send,
    {
        let (ready, gate) = self.check_out(key);
        let lease = Lease { pool: Arc::clone(self), key: key.to_string() };
        if let Some(link) = ready {
            return Ok((link, lease));
        }
        let _gate = gate.lock().await;
        if let Some(link) = self.current(key) {
            return Ok((link, lease));
        }
        let link = login().await?;
        if let Some(e) = lock(&self.entries).get_mut(key) {
            e.link = Some(link.clone());
        }
        Ok((link, lease))
    }

    /// Count a user in; the working login, if any, and the gate for logging in.
    fn check_out(&self, key: &str) -> (Option<L>, Arc<tokio::sync::Mutex<()>>) {
        let mut entries = lock(&self.entries);
        let e = entries.entry(key.to_string()).or_insert_with(|| Entry { link: None, users: 0, epoch: 0, login: Arc::default() });
        e.users += 1;
        e.epoch += 1;
        (e.link.clone().filter(|l| !l.closed()), Arc::clone(&e.login))
    }

    fn current(&self, key: &str) -> Option<L> {
        lock(&self.entries).get(key).and_then(|e| e.link.clone()).filter(|l| !l.closed())
    }

    /// Count a user out. Some(epoch): the last one left a working login, to expire later with
    /// [`Self::expire`]; without a working login the entry goes now.
    fn check_in(&self, key: &str) -> Option<u64> {
        let removed;
        {
            let mut entries = lock(&self.entries);
            let e = entries.get_mut(key)?;
            e.users = e.users.saturating_sub(1);
            if e.users > 0 {
                return None;
            }
            if e.link.as_ref().is_some_and(|l| !l.closed()) {
                e.epoch += 1;
                return Some(e.epoch);
            }
            removed = entries.remove(key);
        }
        drop(removed);
        None
    }

    /// Remove the login when nobody used it since [`Self::check_in`] returned `epoch`. The
    /// login is returned so it is dropped (closed) outside the lock.
    fn expire(&self, key: &str, epoch: u64) -> Option<L> {
        let mut entries = lock(&self.entries);
        let e = entries.get(key)?;
        if e.users > 0 || e.epoch != epoch {
            return None;
        }
        entries.remove(key).and_then(|e| e.link)
    }

    #[cfg(test)]
    fn users(&self, key: &str) -> Option<usize> {
        lock(&self.entries).get(key).map(|e| e.users)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Clone, Default)]
    struct Fake(Arc<AtomicBool>);

    impl Live for Fake {
        fn closed(&self) -> bool {
            self.0.load(Ordering::SeqCst)
        }
    }

    fn session(id: &str, protocol: ProtocolType) -> SessionConfig {
        SessionConfig { id: id.into(), label: id.into(), protocol, host: "10.0.0.1".into(), port: 22, username: "ops".into(), ..Default::default() }
    }

    #[test]
    fn only_saved_ssh_sessions_can_be_gone_through() {
        let list = vec![session("bastion", ProtocolType::Ssh), session("box", ProtocolType::Telnet)];
        assert_eq!(pick(&list, "bastion").unwrap().id, "bastion");
        assert_eq!(pick(&list, "gone").unwrap_err(), MISSING);
        assert!(pick(&list, "box").unwrap_err().contains("「box」不是 SSH 会话"));
        let mut unnamed = session("x", ProtocolType::Ssh);
        unnamed.label = " ".into();
        assert_eq!(name_of(&unnamed), "ops@10.0.0.1:22");
    }

    #[test]
    fn via_is_stored_and_synced_with_the_session() {
        use serde_json::json;
        let s: SessionConfig = serde_json::from_value(json!({"id": "d", "label": "d", "protocol": "database", "via": "bastion"})).unwrap();
        assert_eq!(s.via.as_deref(), Some("bastion"));
        assert!(!s.extra.contains_key("via"));
        let back = serde_json::to_value(&s).unwrap();
        assert_eq!(back["via"], "bastion");
        assert!(serde_json::to_value(SessionConfig::default()).unwrap().get("via").is_none());
        assert!(crate::storage::check_sessions(&json!([back])).is_ok());
    }

    #[test]
    fn via_replaces_the_other_routes_where_it_applies() {
        let mut db = session("db", ProtocolType::Database);
        db.via = Some(" bastion ".into());
        db.node = Some("1234567890".into());
        db.proxy = Some(Default::default());
        assert_eq!(db.via_session(), Some("bastion"));
        normalize(&mut db);
        assert!(db.node.is_none() && db.proxy.is_none() && db.via.is_some());

        // SSH sessions and SQLite files never go through one; the stale reference is dropped.
        for mut s in [session("ssh", ProtocolType::Ssh), SessionConfig { db: Some(crate::models::DbConfig { engine: "SQLite".into(), ..Default::default() }), ..session("lite", ProtocolType::Database) }] {
            s.via = Some("bastion".into());
            s.node = Some("1234567890".into());
            assert_eq!(s.via_session(), None);
            normalize(&mut s);
            assert!(s.via.is_none() && s.node.is_some());
        }
        for p in [ProtocolType::Rdp, ProtocolType::Vnc, ProtocolType::Files, ProtocolType::Database] {
            assert!(p.takes_via());
        }
        assert!(!ProtocolType::Telnet.takes_via());
    }

    #[test]
    fn edited_sessions_get_their_own_login() {
        let a = session("bastion", ProtocolType::Ssh);
        let renamed = SessionConfig { label: "renamed".into(), group: "g".into(), ..a.clone() };
        let moved = SessionConfig { host: "10.0.0.2".into(), ..a.clone() };
        let repassed = SessionConfig { password: Some("new".into()), ..a.clone() };
        assert_eq!(pool_key("bastion", &a), pool_key("bastion", &renamed));
        assert_ne!(pool_key("bastion", &a), pool_key("bastion", &moved));
        assert_ne!(pool_key("bastion", &a), pool_key("bastion", &repassed));
        assert!(pool_key("bastion", &a).starts_with("bastion#"));
    }

    #[test]
    fn the_last_user_arms_an_expiry_that_a_new_user_cancels() {
        let pool = Pool::<Fake>::new(IDLE);
        pool.check_out("k");
        lock(&pool.entries).get_mut("k").unwrap().link = Some(Fake::default());
        pool.check_out("k");
        assert_eq!(pool.check_in("k"), None);
        let epoch = pool.check_in("k").expect("idle now");
        // Used again before the timer fired: that expiry does nothing.
        pool.check_out("k");
        assert!(pool.expire("k", epoch).is_none());
        let later = pool.check_in("k").unwrap();
        assert!(pool.expire("k", epoch).is_none());
        assert!(pool.expire("k", later).is_some());
        assert_eq!(pool.users("k"), None);
    }

    #[test]
    fn a_login_that_broke_or_never_worked_is_not_kept() {
        let pool = Pool::<Fake>::new(IDLE);
        pool.check_out("failed");
        assert_eq!(pool.check_in("failed"), None);
        assert_eq!(pool.users("failed"), None);

        let link = Fake::default();
        pool.check_out("broken");
        lock(&pool.entries).get_mut("broken").unwrap().link = Some(link.clone());
        link.0.store(true, Ordering::SeqCst);
        assert!(pool.check_out("broken").0.is_none(), "a closed login is not handed out");
        pool.check_in("broken");
        assert_eq!(pool.check_in("broken"), None);
        assert_eq!(pool.users("broken"), None);
    }

    #[tokio::test]
    async fn users_share_one_login_and_retry_after_a_failure() {
        let pool = Pool::<Fake>::new(IDLE);
        let logins = Arc::new(AtomicUsize::new(0));
        let login = |fail: bool| {
            let logins = Arc::clone(&logins);
            move || -> BoxFuture<'static, Result<Fake>> {
                Box::pin(async move {
                    logins.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    if fail {
                        anyhow::bail!("denied");
                    }
                    Ok(Fake::default())
                })
            }
        };
        assert!(pool.acquire("k", login(true)).await.is_err());
        assert_eq!(pool.users("k"), None);

        let (a, b) = tokio::join!(pool.acquire("k", login(false)), pool.acquire("k", login(false)));
        let ((la, lease_a), (lb, lease_b)) = (a.unwrap(), b.unwrap());
        assert!(Arc::ptr_eq(&la.0, &lb.0));
        assert_eq!(logins.load(Ordering::SeqCst), 2, "one failed login, then one shared login");
        assert_eq!(pool.users("k"), Some(2));
        drop(lease_a);
        drop(lease_b);
        assert_eq!(pool.users("k"), Some(0), "kept for a while after the last user");

        // A broken login is replaced by the next user.
        la.0.store(true, Ordering::SeqCst);
        let (fresh, _lease) = pool.acquire("k", login(false)).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh.0, &la.0));
        assert_eq!(logins.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn an_idle_login_closes_after_the_delay() {
        let pool = Pool::<Fake>::new(Duration::from_millis(20));
        let (_, lease) = pool.acquire("k", || -> BoxFuture<'static, Result<Fake>> { Box::pin(async { Ok(Fake::default()) }) }).await.unwrap();
        drop(lease);
        for _ in 0..100 {
            if pool.users("k").is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the idle login was not closed");
    }
}
