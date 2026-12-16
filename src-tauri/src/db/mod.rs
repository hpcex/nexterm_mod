//! Database panes: a session with `protocol: "database"` opens a browser / SQL editor
//! instead of a terminal. Each pane (`instance_id`) has its connections here; the frontend
//! is `src/components/DbPane.tsx`.
//!
//! SQL engines keep one connection per use ("meta" for the tree and table pages, one per
//! editor tab so that transactions and session settings stay with the tab), opened on first
//! use. PostgreSQL connections belong to one database, so its slots are per database too.

pub mod clickhouse;
pub mod commands;
pub mod config;
pub mod dialect;
pub mod edit;
pub mod model;
pub mod mongo;
pub mod mongo_import;
pub mod mssql;
pub mod mysql;
pub mod postgres;
pub mod redis;
pub mod resp;
pub mod sql;
pub mod sqlite;
pub mod sqltext;
pub mod transfer;
pub mod transport;
pub mod value;

#[cfg(test)]
mod live_tests;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

use crate::manager::TerminalSink;
use crate::models::SessionConfig;
use config::{Engine, Opts};
use model::{DbInfo, ResultSet};
use sql::{Cancel, SqlConn};
use transport::{Dialer, Listener, Shim};

/// What every connection of a pane shares.
pub struct Ctx {
    pub opts: Opts,
    pub dialer: Arc<Dialer>,
    /// MySQL through a jump host / proxy: the local port leading to the server.
    pub forward: Option<Listener>,
    /// MongoDB / ClickHouse through a jump host / proxy.
    pub shim: Option<Shim>,
}

pub struct Slot {
    pub conn: Option<SqlConn>,
    database: String,
    used: Instant,
}

/// A connection taken for one operation (other users of the same slot wait).
pub struct SlotGuard(OwnedMutexGuard<Slot>);

impl SlotGuard {
    pub fn conn(&mut self) -> &mut SqlConn {
        self.0.conn.as_mut().expect("connected slot")
    }
    /// Close the connection (it is in an unknown state); the next use reconnects.
    pub fn discard(&mut self) {
        self.0.conn = None;
    }
    pub fn is_open(&self) -> bool {
        self.0.conn.is_some()
    }
}

struct Running {
    token: CancellationToken,
    cancel: Option<Cancel>,
}

pub struct PaneDb {
    pub ctx: Arc<Ctx>,
    pub info: DbInfo,
    slots: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Slot>>>>,
    running: Mutex<HashMap<String, Running>>,
    pub redis: tokio::sync::Mutex<Option<redis::Conn>>,
    pub mongo: Option<mongodb::Client>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Drop connections on the async runtime: some drivers spawn a task when a connection is
/// dropped (MongoDB ends its sessions), which panics on a thread without one (synchronous
/// commands such as `disconnect_terminal` run on the main thread).
fn drop_in_runtime<T: Send + 'static>(value: T) {
    tauri::async_runtime::spawn(async move { drop(value) });
}

/// Idle time after which a connection is checked before use.
const PING_AFTER: Duration = Duration::from_secs(60);

impl PaneDb {
    pub fn engine(&self) -> Engine {
        self.ctx.opts.engine
    }

    /// The connection of `slot`, pointed at `database` (empty: the session's default).
    pub async fn conn(&self, slot: &str, database: &str) -> Result<SlotGuard> {
        let engine = self.engine();
        let database = if database.is_empty() { self.ctx.opts.database.clone() } else { database.to_string() };
        let key = if engine == Engine::Postgres { format!("{slot}@{database}") } else { slot.to_string() };
        let cell = {
            let mut slots = lock(&self.slots);
            Arc::clone(slots.entry(key).or_insert_with(|| {
                Arc::new(tokio::sync::Mutex::new(Slot { conn: None, database: String::new(), used: Instant::now() }))
            }))
        };
        let mut g = cell.lock_owned().await;
        if g.conn.is_some() && g.used.elapsed() > PING_AFTER {
            let alive = match g.conn.as_mut() {
                Some(c) => c.ping().await,
                None => false,
            };
            if !alive {
                g.conn = None;
            }
        }
        if g.conn.is_none() {
            let open_db = if engine == Engine::Postgres { database.as_str() } else { "" };
            g.conn = Some(SqlConn::open(&self.ctx, open_db).await?);
            g.database = if engine == Engine::Postgres { database.clone() } else { self.ctx.opts.database.clone() };
        }
        if !database.is_empty() && g.database != database && engine != Engine::Postgres && engine != Engine::Sqlite {
            g.conn.as_mut().unwrap().use_database(engine, &database).await?;
            g.database = database;
        }
        g.used = Instant::now();
        Ok(SlotGuard(g))
    }

    /// Close the connections of `slot` (an editor tab that closed).
    pub fn drop_slot(&self, slot: &str) {
        let prefix = format!("{slot}@");
        let mut gone = Vec::new();
        lock(&self.slots).retain(|k, v| {
            let keep = k != slot && !k.starts_with(&prefix);
            if !keep {
                gone.push(Arc::clone(v));
            }
            keep
        });
        drop_in_runtime(gone);
    }

    pub fn register(&self, exec_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        lock(&self.running).insert(exec_id.to_string(), Running { token: token.clone(), cancel: None });
        token
    }

    pub fn set_cancel(&self, exec_id: &str, cancel: Cancel) {
        if let Some(r) = lock(&self.running).get_mut(exec_id) {
            r.cancel = Some(cancel);
        }
    }

    pub fn unregister(&self, exec_id: &str) {
        lock(&self.running).remove(exec_id);
    }

    /// Stop what `exec_id` runs: ask the server where the engine can, and stop waiting.
    pub fn cancel(self: &Arc<Self>, exec_id: &str) {
        let Some(r) = lock(&self.running).remove(exec_id) else { return };
        let me = Arc::clone(self);
        // Called from a synchronous command too: not `tokio::spawn`.
        tauri::async_runtime::spawn(async move {
            match r.cancel {
                Some(Cancel::Sqlite(h)) => h.interrupt(),
                Some(Cancel::Postgres(t)) => {
                    let _ = postgres::cancel(&me.ctx.opts, &me.ctx.dialer, &t).await;
                }
                Some(Cancel::Mysql(id)) => {
                    if let Ok(mut c) = SqlConn::open(&me.ctx, "").await {
                        let _ = c.run(&format!("KILL QUERY {id}"), 0).await;
                    }
                }
                Some(Cancel::Clickhouse(c)) => c.kill().await,
                Some(Cancel::None) | None => {}
            }
            // Give the server a moment to stop the statement before the runner gives up on it.
            tokio::time::sleep(Duration::from_millis(300)).await;
            r.token.cancel();
        });
    }

    /// Run one statement on a slot's connection, stoppable by `token` and the editor timeout.
    /// A statement that does not stop leaves its connection closed.
    pub async fn run_on(&self, g: &mut SlotGuard, exec_id: &str, token: &CancellationToken, sql: &str, max_rows: usize) -> Result<Vec<ResultSet>> {
        self.set_cancel(exec_id, g.conn().cancel_handle());
        let timeout = self.ctx.opts.query_timeout();
        let mut broken = false;
        let result = {
            let fut = g.conn().run(sql, max_rows);
            tokio::pin!(fut);
            let deadline = async {
                match timeout {
                    Some(t) => tokio::time::sleep(t).await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                r = &mut fut => r,
                _ = token.cancelled() => match tokio::time::timeout(Duration::from_secs(5), &mut fut).await {
                    Ok(Ok(_)) | Ok(Err(_)) => Err(anyhow::anyhow!("已取消")),
                    Err(_) => {
                        broken = true;
                        Err(anyhow::anyhow!("已取消（连接已重置）"))
                    }
                },
                _ = deadline => {
                    broken = true;
                    Err(anyhow::anyhow!("执行超时（{} 秒），连接已重置", timeout.map(|t| t.as_secs()).unwrap_or(0)))
                }
            }
        };
        if broken {
            g.discard();
        }
        result
    }
}

/// What MCP's list_panes shows of a database pane, connected or not.
#[derive(Debug, Clone)]
pub struct PaneStatus {
    /// Session name.
    pub label: String,
    pub engine: String,
    /// "host:port", or the SQLite file.
    pub target: String,
    /// "connecting" | "connected" | "error"
    pub status: &'static str,
    pub error: Option<String>,
    pub read_only: bool,
}

#[derive(Default)]
pub struct DbManager {
    /// Every pane with a connect attempt (until it disconnects).
    statuses: Mutex<HashMap<String, PaneStatus>>,
    panes: Mutex<HashMap<String, Arc<PaneDb>>>,
    /// The newest connect attempt of each pane: only it may install the pane. Attempts are
    /// numbered by the frontend, because two calls can reach the backend in either order.
    attempts: Mutex<HashMap<String, u64>>,
    /// Attempts for callers that do not number them (tests).
    next: AtomicU64,
}

impl DbManager {
    pub fn get(&self, instance_id: &str) -> Result<Arc<PaneDb>, String> {
        lock(&self.panes).get(instance_id).cloned().ok_or_else(|| "数据库未连接".to_string())
    }

    pub fn count(&self) -> usize {
        lock(&self.panes).len()
    }

    pub fn status(&self, instance_id: &str) -> Option<PaneStatus> {
        lock(&self.statuses).get(instance_id).cloned()
    }

    pub fn statuses(&self) -> Vec<(String, PaneStatus)> {
        lock(&self.statuses).iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    pub fn disconnect(&self, instance_id: &str) {
        lock(&self.statuses).remove(instance_id);
        lock(&self.attempts).remove(instance_id);
        let pane = lock(&self.panes).remove(instance_id);
        drop_in_runtime(pane);
    }

    pub async fn connect(&self, instance_id: &str, session: SessionConfig, sink: Arc<dyn TerminalSink>) -> Result<DbInfo> {
        let attempt = self.next.fetch_add(1, Ordering::Relaxed);
        self.connect_attempt(instance_id, session, sink, attempt).await
    }

    /// Connect as attempt `attempt`; an older attempt than one already started is refused.
    pub async fn connect_attempt(&self, instance_id: &str, session: SessionConfig, sink: Arc<dyn TerminalSink>, attempt: u64) -> Result<DbInfo> {
        {
            let mut attempts = lock(&self.attempts);
            if attempts.get(instance_id).is_some_and(|newest| *newest > attempt) {
                bail!("已被新的连接取代");
            }
            attempts.insert(instance_id.to_string(), attempt);
            lock(&self.panes).remove(instance_id);
            let db = session.db.clone().unwrap_or_default();
            let target = if db.engine == "sqlite" {
                db.file.clone()
            } else if session.port > 0 {
                format!("{}:{}", session.host, session.port)
            } else {
                session.host.clone()
            };
            lock(&self.statuses).insert(
                instance_id.to_string(),
                PaneStatus { label: session.label.clone(), engine: db.engine.clone(), target, status: "connecting", error: None, read_only: db.read_only },
            );
        }
        let current = || lock(&self.attempts).get(instance_id) == Some(&attempt);
        sink.emit_state(instance_id, "connecting", None);
        let result = open_pane(instance_id, &session, Arc::clone(&sink)).await;
        if !current() {
            bail!("已被新的连接取代");
        }
        if let Some(s) = lock(&self.statuses).get_mut(instance_id) {
            s.status = if result.is_ok() { "connected" } else { "error" };
            s.error = result.as_ref().err().map(|e| format!("{e:#}"));
        }
        match result {
            Ok(pane) => {
                let info = pane.info.clone();
                lock(&self.panes).insert(instance_id.to_string(), Arc::new(pane));
                sink.emit_state(instance_id, "connected", None);
                Ok(info)
            }
            Err(e) => {
                sink.emit_state(instance_id, "error", Some(format!("{e:#}")));
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod manager_tests {
    use super::*;

    struct Sink(Mutex<Vec<String>>);
    impl TerminalSink for Sink {
        fn emit_output(&self, _: &str, _: &[u8]) {}
        fn emit_state(&self, _: &str, status: &str, _: Option<String>) {
            lock(&self.0).push(status.to_string());
        }
    }

    fn sqlite(dir: &std::path::Path) -> SessionConfig {
        SessionConfig {
            protocol: crate::models::ProtocolType::Database,
            db: Some(crate::models::DbConfig {
                engine: "sqlite".into(),
                file: dir.join("m.db").display().to_string(),
                options: Some(serde_json::json!({"create": true})),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn the_newest_attempt_wins_whatever_the_order() {
        let dir = tempfile::tempdir().unwrap();
        let m = DbManager::default();
        let sink = Arc::new(Sink(Mutex::default()));
        // Attempt 2 reaches the backend first; attempt 1 arrives late and is refused.
        assert!(m.connect_attempt("p", sqlite(dir.path()), sink.clone(), 2).await.is_ok());
        assert!(m.connect_attempt("p", sqlite(dir.path()), sink.clone(), 1).await.is_err());
        assert!(m.get("p").is_ok());
        assert_eq!(m.count(), 1);
        assert_eq!(m.status("p").map(|s| s.status), Some("connected"));
        m.disconnect("p");
        assert!(m.get("p").is_err());
        assert!(m.status("p").is_none());
        assert!(lock(&sink.0).iter().any(|s| s == "connected"));
    }
}

async fn open_pane(instance_id: &str, session: &SessionConfig, sink: Arc<dyn TerminalSink>) -> Result<PaneDb> {
    let opts = Opts::from_session(session)?;
    let engine = opts.engine;
    let dialer = Dialer::new(instance_id, session, sink, opts.connect_timeout).await?;
    let forward = if engine == Engine::Mysql && !dialer.is_direct() {
        Some(transport::forward(Arc::clone(&dialer), opts.host.clone(), opts.port).await?)
    } else {
        None
    };
    let shim = if matches!(engine, Engine::Mongodb | Engine::Clickhouse) && !dialer.is_direct() {
        Some(transport::socks_shim(Arc::clone(&dialer)).await?)
    } else {
        None
    };
    let ctx = Arc::new(Ctx { opts, dialer, forward, shim });
    let o = &ctx.opts;
    let mut info = DbInfo {
        engine: engine.name().into(),
        variant: o.variant.clone(),
        database: o.database.clone(),
        read_only: o.read_only,
        schemas: matches!(engine, Engine::Postgres | Engine::Sqlserver),
        editable: engine.editable(&o.variant) && !o.read_only,
        ..Default::default()
    };
    let mut pane = PaneDb {
        ctx: Arc::clone(&ctx),
        info: DbInfo::default(),
        slots: Mutex::default(),
        running: Mutex::default(),
        redis: tokio::sync::Mutex::new(None),
        mongo: None,
    };
    match engine {
        Engine::Redis => {
            let mut c = redis::open(&ctx).await?;
            info.version = c.info().await.unwrap_or_default();
            info.database = o.opt_u64("db").or_else(|| o.database.parse().ok()).unwrap_or(0).to_string();
            pane.redis = tokio::sync::Mutex::new(Some(c));
        }
        Engine::Mongodb => {
            let client = mongo::open(&ctx).await?;
            info.version = mongo::version(&client).await;
            if info.database.is_empty() {
                info.database = client.default_database().map(|d| d.name().to_string()).unwrap_or_default();
            }
            pane.mongo = Some(client);
        }
        _ => {
            let mut g = pane.conn("meta", "").await?;
            let v = g.conn().query(dialect::version(engine)).await.context("无法读取服务器版本")?;
            info.version = v.texts(0).into_iter().next().unwrap_or_default();
            if info.database.is_empty() {
                if let Ok(d) = g.conn().query(dialect::current_database(engine)).await {
                    info.database = d.texts(0).into_iter().next().unwrap_or_default();
                }
            }
        }
    }
    info.route = ctx.dialer.via_route();
    pane.info = info;
    Ok(pane)
}
