//! API workbench panes (protocol `api`, Issue #34). A session is one collection: an
//! OpenCollection directory in Nexterm's data folder (`<data>/api/<id>`, synced) or anywhere on
//! disk (usually a git repository). The engine is the `nexterm-api` crate; this module holds what
//! is open (collections, panes, responses), the route of each pane and the local stores.
//!
//! Panes do not go through `ConnectionManager`: [`ApiManager`] keeps them by `instance_id`, like
//! `db::DbManager` and `files::FileManager`; `terminal-state` reports them as connected once the
//! collection is open.

pub mod cli;
pub mod commands;
pub mod flow;
pub mod grpc_scripts;
pub mod history;
pub mod links;
pub mod live;
pub mod more;
pub mod oauth;
pub mod proxy;
pub mod route;
pub mod store;
pub mod streams;
pub mod sync;
pub mod trust;

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use anyhow::{anyhow, bail, Result};
use nexterm_api::collection::Collection;
use nexterm_api::http::{ConnPool, CookieJar, ResponseBody};
use nexterm_api::net::Connector;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::app_paths::data_dir;
use crate::manager::TerminalSink;
use crate::models::{ProtocolType, SessionConfig};

pub use route::{Route, RouteDesc};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where managed collections live.
pub fn managed_root() -> PathBuf {
    data_dir().join("api")
}

pub const DRAFTS_ID: &str = "_drafts";

/// An open collection, shared by every pane showing it.
pub struct CollectionState {
    /// `id:<collection id>` or `path:<folder>` (`store.rs`).
    pub key: String,
    pub collection: Collection,
    /// Bruno's runtime variables: set by scripts and actions, kept while Nexterm runs.
    pub runtime_vars: Mutex<Map<String, Value>>,
    /// Environment variables scripts set without `persist`: kept while Nexterm runs, per
    /// environment, on top of the file.
    pub env_overrides: Mutex<HashMap<String, Map<String, Value>>>,
    pub cookies: Arc<Mutex<CookieJar>>,
    /// Signature of the files, to notice changes made elsewhere.
    signature: Mutex<u64>,
}

impl CollectionState {
    /// Keeps what a request's scripts and actions changed: runtime variables in memory,
    /// environment variables in memory or (named in `persist`) in the environment file — secret
    /// ones in the local secret store —, global variables in `api_globals.json`.
    pub fn apply_changes(&self, environment: Option<&str>, changes: &nexterm_api::script::VarChanges) {
        changes.runtime.apply(&mut lock(&self.runtime_vars));
        if let Some(env) = environment.filter(|e| !e.is_empty()) {
            let persist: Vec<&String> = changes.environment.set.keys().filter(|k| changes.persist.contains(k)).collect();
            {
                let mut overrides = lock(&self.env_overrides);
                let o = overrides.entry(env.to_string()).or_default();
                for (k, v) in &changes.environment.set {
                    if !persist.contains(&k) {
                        o.insert(k.clone(), v.clone());
                    }
                }
                for k in &changes.environment.deleted {
                    o.remove(k);
                }
            }
            if !persist.is_empty() {
                if let Err(e) = self.persist_env(env, changes, &persist) {
                    eprintln!("api persist env: {e:#}");
                }
            }
        }
        if !changes.global.is_empty() {
            let mut globals = store::globals();
            for k in &changes.global.deleted {
                globals.retain(|g| &g.name != k);
            }
            for (k, v) in &changes.global.set {
                match globals.iter_mut().find(|g| &g.name == k) {
                    Some(g) => g.value = v.clone(),
                    None => globals.push(nexterm_api::model::Variable { name: k.clone(), value: v.clone(), ..Default::default() }),
                }
            }
            let _ = store::set_globals(&globals);
        }
    }

    fn persist_env(&self, env: &str, changes: &nexterm_api::script::VarChanges, names: &[&String]) -> Result<()> {
        let Some(rel) = self.collection.environment_path(env) else { return Ok(()) };
        let f = self.collection.read(&rel)?;
        let mut json = f.node.to_json();
        let vars = json.as_object_mut().map(|o| o.entry("variables").or_insert_with(|| Value::Array(vec![])));
        let Some(Value::Array(list)) = vars else { return Ok(()) };
        for name in names {
            let value = changes.environment.set.get(*name).cloned().unwrap_or(Value::Null);
            let text = match &value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            match list.iter_mut().find(|v| v.get("name").and_then(Value::as_str) == Some(name.as_str())) {
                Some(v) if v.get("secret").and_then(Value::as_bool) == Some(true) => {
                    store::set_secret(&self.key, env, name, Some(&text))?;
                }
                Some(v) => {
                    v["value"] = Value::String(text);
                }
                None => list.push(serde_json::json!({ "name": name, "value": text })),
            }
        }
        self.collection.write(&rel, &json, Some(&f.hash))?;
        Ok(())
    }

    pub fn save_cookies(&self) {
        let jar = lock(&self.cookies).clone();
        if let Err(e) = store::save_cookies(&self.key, &jar) {
            eprintln!("api cookies: {e:#}");
        }
    }
}

struct Pane {
    root: PathBuf,
    session: SessionConfig,
    route: Route,
    connector: Option<Arc<dyn Connector>>,
    /// Bumped when the route or the session changes: a connector set up for the old one is not kept.
    route_epoch: u64,
    status: RouteStatus,
    /// Idle connections for collections that reuse them (`nexterm.json` `reuseConnections`);
    /// replaced with the connector, so a new route never gets an old connection.
    pool: Arc<ConnPool>,
    running: HashMap<String, CancellationToken>,
}

/// What a pane's route is and how far it got (the "经由" picker; `api-route-state` events).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteStatus {
    pub desc: RouteDesc,
    /// `idle` (not set up yet), `connecting` (logging in to the jump host / the session gone
    /// through), `connected` or `failed`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RouteStatus {
    fn idle(desc: RouteDesc) -> Self {
        Self { desc, state: "idle", error: None }
    }
}

/// The SSH connection a pane's route goes through, for the port forward panel of that SSH pane.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RouteSsh {
    /// Through this saved SSH session.
    pub session: Option<String>,
    /// Through this SSH pane.
    pub pane: Option<String>,
}

fn emit_status(sink: &Arc<dyn TerminalSink>, instance_id: &str, status: &RouteStatus) {
    sink.emit_event("api-route-state", serde_json::json!({ "instanceId": instance_id, "status": status }));
}

/// A response kept for the viewer (bodies are fetched separately, possibly in pieces).
pub struct StoredResponse {
    pub instance_id: String,
    pub body: ResponseBody,
}

#[derive(Default)]
pub struct ApiManager {
    collections: Mutex<HashMap<PathBuf, Arc<CollectionState>>>,
    panes: Mutex<HashMap<String, Pane>>,
    responses: Mutex<VecDeque<(String, Arc<StoredResponse>)>>,
}

/// What `api_open` tells the pane.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    pub root: String,
    /// `id:...` / `path:...`: the key of local stores (secrets) and of the frontend's state.
    pub key: String,
    /// In Nexterm's data folder (synced) rather than a folder of the user's.
    pub managed: bool,
    pub drafts: bool,
    pub snapshot: nexterm_api::collection::Snapshot,
}

const MAX_RESPONSES: usize = 60;

fn canonical(p: &Path) -> PathBuf {
    let c = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    // `\\?\C:\...` is awkward to show and to compare with user input.
    let s = c.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

/// The store key of a collection in a folder of the user's.
pub fn folder_key(path: &Path) -> String {
    format!("path:{}", canonical(path).to_string_lossy().to_lowercase())
}

/// Prevent a local folder from aliasing managed data (including another session or drafts).
fn local_root(folder: &str, managed: &Path) -> Result<PathBuf> {
    let path = canonical(Path::new(folder));
    let root = canonical(managed).to_string_lossy().to_lowercase();
    if path.ancestors().any(|p| p.to_string_lossy().to_lowercase() == root) {
        bail!("请选择 Nexterm 管理目录以外的文件夹");
    }
    Ok(path)
}

/// Check every save path, including duplicate, import and the missing-folder picker.
pub(crate) fn validate_sessions(sessions: &[SessionConfig], managed: &Path) -> Result<()> {
    let mut ids = std::collections::HashSet::new();
    let mut folders = HashMap::new();
    for session in sessions.iter().filter(|s| s.protocol == ProtocolType::Api) {
        if !sync::valid_id(&session.id) || !ids.insert(session.id.to_ascii_lowercase()) {
            bail!("API 会话 ID 无效或重复：{}", session.id);
        }
        let Some(cfg) = &session.api else { continue };
        if cfg.drafts || cfg.pane.is_some() {
            bail!("临时调试设置不能保存到 API 会话");
        }
        if let Some(folder) = cfg.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
            let path = local_root(folder, managed)?;
            if let Some(owner) = folders.insert(path.to_string_lossy().to_lowercase(), &session.label) {
                bail!("API 会话“{owner}”已使用此目录，请在原会话中切换经由");
            }
        }
    }
    Ok(())
}

/// Session identity alone determines managed storage. Route changes never select another root.
pub fn locate(session: &SessionConfig) -> Result<(PathBuf, String, bool)> {
    let cfg = session.api.as_ref();
    if let Some(folder) = cfg.and_then(|c| c.folder.as_deref()).map(str::trim).filter(|f| !f.is_empty()) {
        let path = local_root(folder, &managed_root())?;
        if !path.is_dir() {
            bail!("folder_missing: 请求目录不存在：{folder}，请在会话设置里重新选择");
        }
        let key = folder_key(&path);
        return Ok((path, key, false));
    }
    let id = if cfg.is_some_and(|c| c.drafts) {
        DRAFTS_ID
    } else {
        if !sync::valid_id(&session.id) {
            bail!("无效的 API 会话 ID：{}", session.id);
        }
        &session.id
    };
    Ok((managed_root().join(id), format!("id:{id}"), true))
}

/// Saved profiles may receive a request before the user first opens them.
fn ensure_managed(root: &Path, label: &str, drafts: bool) -> Result<()> {
    if !root.join(nexterm_api::collection::ROOT_FILE).exists() {
        let name = if drafts { "草稿" } else if label.trim().is_empty() { "API" } else { label.trim() };
        Collection::create(root, name)?;
    }
    Ok(())
}

/// A cheap signature of a collection directory (names, sizes and modification times).
fn signature(root: &Path) -> u64 {
    fn walk(dir: &Path, h: &mut u64, depth: usize) {
        if depth > 12 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name();
            let n = name.to_string_lossy();
            if n.starts_with('.') && n != ".env" || n == "node_modules" {
                continue;
            }
            let mix = |h: &mut u64, v: u64| {
                *h ^= v;
                *h = h.wrapping_mul(0x100000001b3);
            };
            for b in n.as_bytes() {
                mix(h, *b as u64);
            }
            if let Ok(md) = e.metadata() {
                mix(h, md.len());
                if let Ok(t) = md.modified() {
                    mix(h, t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0));
                }
                if md.is_dir() {
                    walk(&e.path(), h, depth + 1);
                }
            }
        }
    }
    let mut h = 0xcbf29ce484222325u64;
    walk(root, &mut h, 0);
    h
}

impl ApiManager {
    /// Opens (creating a managed collection when it does not exist yet) the session's collection
    /// for a pane.
    pub fn open(&self, instance_id: &str, session: SessionConfig) -> Result<OpenInfo> {
        let (root, key, managed) = locate(&session)?;
        let drafts = key == format!("id:{DRAFTS_ID}");
        if managed {
            ensure_managed(&root, &session.label, drafts)?;
        }
        let state = self.collection(&root, &key)?;
        let snapshot = state.collection.snapshot()?;
        *lock(&state.signature) = signature(&root);
        lock(&self.panes).insert(
            instance_id.to_string(),
            Pane {
                root: root.clone(),
                status: RouteStatus::idle(route::describe(&session)),
                session,
                route: Route::Session,
                connector: None,
                pool: Arc::new(ConnPool::new()),
                route_epoch: 0,
                running: HashMap::new(),
            },
        );
        Ok(OpenInfo { root: root.to_string_lossy().into_owned(), key, managed, drafts, snapshot })
    }

    pub fn close(&self, instance_id: &str) {
        streams::close_pane(instance_id);
        let Some(pane) = lock(&self.panes).remove(instance_id) else { return };
        for token in pane.running.values() {
            token.cancel();
        }
        lock(&self.responses).retain(|(_, r)| r.instance_id != instance_id);
        // Drop the collection when no pane shows it any more.
        let still_open = lock(&self.panes).values().any(|p| p.root == pane.root);
        if !still_open {
            if let Some(state) = lock(&self.collections).remove(&pane.root) {
                state.save_cookies();
            }
        }
    }

    pub fn is_pane(&self, instance_id: &str) -> bool {
        lock(&self.panes).contains_key(instance_id)
    }

    /// Open panes for `list_panes`: (pane, session label, collection root).
    pub fn statuses(&self) -> Vec<(String, String, String)> {
        lock(&self.panes).iter().map(|(id, p)| (id.clone(), p.session.label.clone(), p.root.to_string_lossy().into_owned())).collect()
    }

    /// Cancels the pane's requests whose id starts with `prefix` (the agent's: "mcp-").
    pub fn cancel_prefix(&self, instance_id: &str, prefix: &str) {
        if let Some(p) = lock(&self.panes).get(instance_id) {
            p.running.iter().filter(|(k, _)| k.starts_with(prefix)).for_each(|(_, t)| t.cancel());
        }
    }

    /// The open collection at `root` (opened now when needed).
    pub fn collection(&self, root: &Path, key: &str) -> Result<Arc<CollectionState>> {
        let mut map = lock(&self.collections);
        if let Some(s) = map.get(root) {
            return Ok(Arc::clone(s));
        }
        let collection = Collection::open(root)?;
        let state = Arc::new(CollectionState {
            key: key.to_string(),
            collection,
            runtime_vars: Mutex::new(Map::new()),
            env_overrides: Mutex::new(HashMap::new()),
            cookies: Arc::new(Mutex::new(store::load_cookies(key))),
            signature: Mutex::new(0),
        });
        map.insert(root.to_path_buf(), Arc::clone(&state));
        Ok(state)
    }

    /// The collection behind a root path the frontend passes back.
    pub fn by_root(&self, root: &str) -> Result<Arc<CollectionState>> {
        let path = PathBuf::from(root);
        lock(&self.collections).get(&path).cloned().ok_or_else(|| anyhow!("集合未打开：{root}"))
    }

    pub fn pane_root(&self, instance_id: &str) -> Option<PathBuf> {
        lock(&self.panes).get(instance_id).map(|p| p.root.clone())
    }

    pub fn pane_session(&self, instance_id: &str) -> Option<SessionConfig> {
        lock(&self.panes).get(instance_id).map(|p| p.session.clone())
    }

    /// Collections whose files changed since the last check (and their new snapshot).
    pub fn changed(&self) -> Vec<(String, Arc<CollectionState>)> {
        let open: Vec<(PathBuf, Arc<CollectionState>)> = lock(&self.collections).iter().map(|(k, v)| (k.clone(), Arc::clone(v))).collect();
        let mut out = Vec::new();
        for (root, state) in open {
            let sig = signature(&root);
            let changed = {
                let mut last = lock(&state.signature);
                let changed = *last != sig;
                *last = sig;
                changed
            };
            if changed {
                out.push((root.to_string_lossy().into_owned(), state));
            }
        }
        out
    }

    /// Notes the current state of a collection after Nexterm itself wrote to it.
    pub fn touch(&self, state: &CollectionState) {
        *lock(&state.signature) = signature(state.collection.root());
    }

    pub fn set_route(&self, instance_id: &str, route: Route) -> Result<RouteStatus> {
        let mut panes = lock(&self.panes);
        let pane = panes.get_mut(instance_id).ok_or_else(|| anyhow!("窗格未打开"))?;
        pane.route = route;
        pane.connector = None;
        pane.route_epoch += 1;
        pane.pool = Arc::new(ConnPool::new());
        pane.status = RouteStatus::idle(route::describe_route(&pane.session, &pane.route));
        Ok(pane.status.clone())
    }

    /// Replaces the session (edited in the session editor while the pane is open).
    pub fn update_session(&self, instance_id: &str, session: SessionConfig) {
        if let Some(p) = lock(&self.panes).get_mut(instance_id) {
            p.session = session;
            p.connector = None;
            p.route_epoch += 1;
            p.pool = Arc::new(ConnPool::new());
            p.status = RouteStatus::idle(route::describe_route(&p.session, &p.route));
        }
    }

    pub fn route_status(&self, instance_id: &str) -> Option<RouteStatus> {
        lock(&self.panes).get(instance_id).map(|p| p.status.clone())
    }

    /// The SSH session or pane the pane's route goes through, if any.
    pub fn route_ssh(&self, instance_id: &str) -> RouteSsh {
        let panes = lock(&self.panes);
        let Some(p) = panes.get(instance_id) else { return RouteSsh::default() };
        match &p.route {
            Route::Pane { pane_id } => RouteSsh { session: None, pane: Some(pane_id.clone()) },
            Route::Via { session_id } => RouteSsh { session: Some(session_id.clone()), pane: None },
            Route::Session => RouteSsh { session: p.session.via_session().map(str::to_string), pane: None },
            Route::Direct | Route::Node { .. } => RouteSsh::default(),
        }
    }

    fn set_status(&self, instance_id: &str, epoch: u64, status: RouteStatus, sink: &Arc<dyn TerminalSink>) {
        {
            let mut panes = lock(&self.panes);
            let Some(p) = panes.get_mut(instance_id).filter(|p| p.route_epoch == epoch) else { return };
            if p.status == status {
                return;
            }
            p.status = status.clone();
        }
        emit_status(sink, instance_id, &status);
    }

    /// The pane's pool of idle connections when its collection reuses connections
    /// (`nexterm.json` `reuseConnections`, off by default).
    pub fn pool_for(&self, instance_id: &str, state: &CollectionState) -> Option<Arc<ConnPool>> {
        let on = state.collection.settings().extra.get("reuseConnections").and_then(Value::as_bool).unwrap_or(false);
        if !on {
            return None;
        }
        lock(&self.panes).get(instance_id).map(|p| Arc::clone(&p.pool))
    }

    /// The pane's connector, set up on first use. The pane's route status follows (and the
    /// windows hear of it: `api-route-state`).
    pub async fn connector(&self, instance_id: &str, sink: Arc<dyn TerminalSink>) -> Result<Arc<dyn Connector>> {
        let (route, session, root, epoch, desc) = {
            let panes = lock(&self.panes);
            let pane = panes.get(instance_id).ok_or_else(|| anyhow!("窗格未打开"))?;
            if let Some(c) = &pane.connector {
                let (c, epoch) = (Arc::clone(c), pane.route_epoch);
                drop(panes);
                // Through a saved session the connection can change (its pane closed).
                self.set_status(instance_id, epoch, RouteStatus { desc: RouteDesc::of(&*c), state: "connected", error: None }, &sink);
                return Ok(c);
            }
            (pane.route.clone(), route::routed_session(&pane.session, &pane.route), pane.root.clone(), pane.route_epoch, pane.status.desc.clone())
        };
        self.set_status(instance_id, epoch, RouteStatus { desc: desc.clone(), state: "connecting", error: None }, &sink);
        match self.make_connector(instance_id, &route, &session, &root, sink.clone()).await {
            Ok(c) => {
                if let Some(p) = lock(&self.panes).get_mut(instance_id).filter(|p| p.route_epoch == epoch) {
                    p.connector = Some(Arc::clone(&c));
                }
                self.set_status(instance_id, epoch, RouteStatus { desc: RouteDesc::of(&*c), state: "connected", error: None }, &sink);
                Ok(c)
            }
            Err(e) => {
                self.set_status(instance_id, epoch, RouteStatus { desc, state: "failed", error: Some(format!("{e:#}")) }, &sink);
                Err(e)
            }
        }
    }

    async fn make_connector(&self, instance_id: &str, route: &Route, session: &SessionConfig, root: &Path, sink: Arc<dyn TerminalSink>) -> Result<Arc<dyn Connector>> {
        if let Route::Pane { pane_id } = route {
            return Ok(Arc::new(route::PaneConnector::new(pane_id)?));
        }
        Ok(match self.collection_proxy(route, session, root) {
            Some(proxy) => route::collection_proxy_connector(proxy),
            None => route::connector_for(instance_id, session, sink).await?,
        })
    }

    /// A session that goes direct uses the collection file's proxy, when the collection is
    /// trusted (a cloned repository must not send requests through a proxy of its choosing).
    /// `session`: with the pane's route applied.
    fn collection_proxy(&self, route: &Route, session: &SessionConfig, root: &Path) -> Option<nexterm_api::proxy::ProxySpec> {
        if matches!(route, Route::Direct | Route::Pane { .. }) || route::uses_route(session) {
            return None;
        }
        lock(&self.collections)
            .get(root)
            .filter(|s| trust::trusted(&s.key))
            .and_then(|s| s.collection.read(nexterm_api::collection::ROOT_FILE).ok())
            .and_then(|f| nexterm_api::proxy::collection_proxy(&f.node.to_json()))
    }

    /// What a request whose proxy setting is "inherit" goes through, before connecting: the
    /// collection's proxy when it applies, else the pane's route.
    pub fn inherited_route(&self, instance_id: &str) -> Option<RouteDesc> {
        let (route, session, root) = {
            let panes = lock(&self.panes);
            let p = panes.get(instance_id)?;
            (p.route.clone(), route::routed_session(&p.session, &p.route), p.root.clone())
        };
        Some(match self.collection_proxy(&route, &session, &root) {
            Some(p) => RouteDesc::CollectionProxy { host: p.host, port: p.port, kind: Some(p.protocol.as_str().into()), bypassed: false },
            None => lock(&self.panes).get(instance_id).map(|p| route::describe_route(&p.session, &p.route)).unwrap_or(RouteDesc::Direct),
        })
    }

    /// Forget the connectors of every pane of a collection: its trust changed, and with it whether
    /// the collection proxy applies.
    pub fn reset_connectors(&self, root: &Path) {
        for p in lock(&self.panes).values_mut().filter(|p| p.root == root) {
            p.connector = None;
        }
    }

    /// Forget a connector that failed (the next request sets up a new one).
    pub fn reset_connector(&self, instance_id: &str) {
        if let Some(p) = lock(&self.panes).get_mut(instance_id) {
            p.connector = None;
            p.pool = Arc::new(ConnPool::new());
        }
    }

    pub fn start(&self, instance_id: &str, request_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        if let Some(p) = lock(&self.panes).get_mut(instance_id) {
            p.running.insert(request_id.to_string(), token.clone());
        }
        token
    }

    pub fn finish(&self, instance_id: &str, request_id: &str) {
        if let Some(p) = lock(&self.panes).get_mut(instance_id) {
            p.running.remove(request_id);
        }
    }

    pub fn cancel(&self, instance_id: &str, request_id: Option<&str>) {
        if let Some(p) = lock(&self.panes).get_mut(instance_id) {
            match request_id {
                Some(id) => {
                    if let Some(t) = p.running.get(id) {
                        t.cancel();
                    }
                }
                None => p.running.values().for_each(|t| t.cancel()),
            }
        }
    }

    pub fn keep_response(&self, response: StoredResponse) -> String {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let mut list = lock(&self.responses);
        list.push_back((id.clone(), Arc::new(response)));
        while list.len() > MAX_RESPONSES {
            if let Some((_, old)) = list.pop_front() {
                if let ResponseBody::File { path, .. } = &old.body {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        id
    }

    pub fn response(&self, id: &str) -> Option<Arc<StoredResponse>> {
        lock(&self.responses).iter().find(|(k, _)| k == id).map(|(_, r)| Arc::clone(r))
    }
}

/// Temporary files of large responses.
pub fn spill_dir() -> PathBuf {
    std::env::temp_dir().join("nexterm-api")
}

/// Removes temporary response files of earlier runs.
pub fn clean_spill_dir() {
    let _ = std::fs::remove_dir_all(spill_dir());
}

/// Polls the open collections for changes made elsewhere (git pull, an editor, Bruno) and tells
/// the windows (`api-collection-changed` with the root).
pub fn watch(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            use tauri::{Emitter, Manager};
            let Some(ctx) = app.try_state::<crate::AppContext>() else { continue };
            for (root, _) in ctx.apis.changed() {
                let _ = app.emit("api-collection-changed", root);
            }
        }
    });
}

#[cfg(test)]
mod session_tests {
    use super::*;
    use crate::models::ApiConfig;

    fn session(id: &str) -> SessionConfig {
        SessionConfig { protocol: ProtocolType::Api, id: id.into(), label: "Orders".into(), ..Default::default() }
    }

    #[test]
    fn managed_storage_follows_session_identity_only() {
        let mut a = session("a");
        let storage = locate(&a).unwrap();
        assert_eq!(storage, (managed_root().join("a"), "id:a".into(), true));
        a.via = Some("bastion".into());
        a.label = "Renamed".into();
        assert_eq!(locate(&a).unwrap(), storage);
        assert_ne!(locate(&session("b")).unwrap(), storage);
        for id in ["", "../oops", "_drafts", "_DRAFTS"] {
            assert!(locate(&session(id)).is_err());
        }
    }

    #[test]
    fn drafts_are_only_for_quick_requests() {
        let mut quick = session("quick");
        quick.api = Some(ApiConfig { drafts: true, ..Default::default() });
        assert_eq!(locate(&quick).unwrap().1, "id:_drafts");
        assert!(validate_sessions(&[quick], &managed_root()).is_err());
    }

    #[test]
    fn each_saved_profile_has_its_own_directory() {
        let temp = tempfile::tempdir().unwrap();
        let managed = temp.path().join("api");
        let local = temp.path().join("orders");
        std::fs::create_dir_all(&local).unwrap();
        let mut a = session("a");
        let mut b = session("b");
        let folder = |p: &Path| Some(ApiConfig { folder: Some(p.to_string_lossy().into_owned()), ..Default::default() });
        a.api = folder(&local);
        assert!(validate_sessions(&[a.clone(), b.clone()], &managed).is_ok());
        b.api = folder(&local.join("..").join("orders"));
        assert!(validate_sessions(&[a, b.clone()], &managed).is_err());
        b.api = folder(&managed.join("a"));
        assert!(validate_sessions(&[b], &managed).is_err());
        assert!(validate_sessions(&[session("same"), session("SAME")], &managed).is_err());
    }
}
