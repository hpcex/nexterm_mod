//! `api_*` commands of the API workbench panes.

use std::path::Path;
use std::sync::Arc;

use nexterm_api::collection::{ItemKind, NextermSettings, Snapshot};
use nexterm_api::http::{ClientConfig, DomainIdentity, ResponseBody};
use nexterm_api::model::{Environment, Variable};
use nexterm_api::net::TlsOptions;
use nexterm_api::prepare::{environment_vars, RequestView};
use nexterm_api::run::{self, AuthHooks, RunInput, RunSummary};
use nexterm_api::vars::{Interpolator, Scopes};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, State};

use super::{store, CollectionState, OpenInfo, Route, StoredResponse};
use crate::manager::{TauriSink, TerminalSink};
use crate::models::SessionConfig;
use crate::AppContext;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tauri::command]
pub async fn api_open(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, mut session: SessionConfig) -> Result<OpenInfo, String> {
    let sink = TauriSink { app };
    // Jump host logins from the credential manager; a via session replaces the other routes.
    ctx.apply_credentials(&instance_id, &mut session, &sink)?;
    match ctx.apis.open(&instance_id, session) {
        Ok(info) => {
            sink.emit_state(&instance_id, "connected", None);
            Ok(info)
        }
        Err(e) => {
            let msg = err(e);
            sink.emit_state(&instance_id, "error", Some(msg.clone()));
            Err(msg)
        }
    }
}

#[tauri::command]
pub fn api_close(ctx: State<'_, AppContext>, instance_id: String) {
    ctx.apis.close(&instance_id);
}

/// The pane's session changed in the session editor.
#[tauri::command]
pub fn api_update_session(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, mut session: SessionConfig) -> Result<(), String> {
    ctx.apply_credentials(&instance_id, &mut session, &TauriSink { app })?;
    ctx.apis.update_session(&instance_id, session);
    Ok(())
}

#[tauri::command]
pub fn api_snapshot(ctx: State<'_, AppContext>, root: String) -> Result<Snapshot, String> {
    ctx.apis.by_root(&root).and_then(|s| s.collection.snapshot()).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub json: Value,
    pub hash: String,
}

#[tauri::command]
pub fn api_read(ctx: State<'_, AppContext>, root: String, path: String) -> Result<FileContent, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let f = s.collection.read(&path).map_err(err)?;
    Ok(FileContent { json: f.node.to_json(), hash: f.hash })
}

fn after_write(ctx: &AppContext, s: &CollectionState) {
    ctx.apis.touch(s);
}

#[tauri::command]
pub fn api_write(ctx: State<'_, AppContext>, root: String, path: String, json: Value, base_hash: Option<String>) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let hash = s.collection.write(&path, &json, base_hash.as_deref()).map_err(err)?;
    after_write(&ctx, &s);
    Ok(hash)
}

#[tauri::command]
pub fn api_create(ctx: State<'_, AppContext>, root: String, parent: String, name: String, kind: String) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let out = match kind.as_str() {
        "folder" => s.collection.create_folder(&parent, &name),
        "graphql" => s.collection.create_request(&parent, &name, ItemKind::Graphql),
        "grpc" => s.collection.create_request(&parent, &name, ItemKind::Grpc),
        "websocket" => s.collection.create_request(&parent, &name, ItemKind::Websocket),
        _ => s.collection.create_request(&parent, &name, ItemKind::Http),
    }
    .map_err(err)?;
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_rename(ctx: State<'_, AppContext>, root: String, path: String, name: String) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let out = s.collection.rename(&path, &name).map_err(err)?;
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_move(ctx: State<'_, AppContext>, root: String, path: String, parent: String, index: usize) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let out = s.collection.move_item(&path, &parent, index).map_err(err)?;
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_delete(ctx: State<'_, AppContext>, root: String, path: String) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    s.collection.delete(&path).map_err(err)?;
    after_write(&ctx, &s);
    Ok(())
}

#[tauri::command]
pub fn api_duplicate(ctx: State<'_, AppContext>, root: String, path: String) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let out = s.collection.duplicate(&path).map_err(err)?;
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_env_create(ctx: State<'_, AppContext>, root: String, name: String) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let out = s.collection.create_environment(&name).map_err(err)?;
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_env_rename(ctx: State<'_, AppContext>, root: String, path: String, name: String) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let old = s.collection.read(&path).ok().and_then(|f| f.node.get("name").and_then(|n| n.as_str().map(str::to_string)));
    let out = s.collection.rename_environment(&path, &name).map_err(err)?;
    if let Some(old) = old {
        store::rename_secret_env(&s.key, &old, name.trim()).map_err(err)?;
    }
    after_write(&ctx, &s);
    Ok(out)
}

#[tauri::command]
pub fn api_env_delete(ctx: State<'_, AppContext>, root: String, path: String) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    s.collection.delete_environment(&path).map_err(err)?;
    after_write(&ctx, &s);
    Ok(())
}

#[tauri::command]
pub fn api_settings_save(ctx: State<'_, AppContext>, root: String, settings: NextermSettings) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    s.collection.save_settings(&settings).map_err(err)?;
    after_write(&ctx, &s);
    Ok(())
}

#[tauri::command]
pub fn api_secrets_get(ctx: State<'_, AppContext>, root: String, environment: String) -> Result<Map<String, Value>, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    Ok(store::secrets(&s.key, &environment))
}

#[tauri::command]
pub fn api_secret_set(ctx: State<'_, AppContext>, root: String, environment: String, name: String, value: Option<String>) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    store::set_secret(&s.key, &environment, &name, value.as_deref()).map_err(err)
}

#[tauri::command]
pub fn api_globals_get() -> Vec<Variable> {
    store::globals()
}

#[tauri::command]
pub fn api_globals_set(vars: Vec<Variable>) -> Result<(), String> {
    store::set_globals(&vars).map_err(err)
}

#[tauri::command]
pub fn api_runtime_vars(ctx: State<'_, AppContext>, root: String) -> Result<Map<String, Value>, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let vars = s.runtime_vars.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Ok(vars)
}

#[tauri::command]
pub fn api_runtime_vars_set(ctx: State<'_, AppContext>, root: String, vars: Map<String, Value>) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    *s.runtime_vars.lock().unwrap_or_else(|e| e.into_inner()) = vars;
    Ok(())
}

#[tauri::command]
pub fn api_cookies(ctx: State<'_, AppContext>, root: String) -> Result<Vec<nexterm_api::http::cookies::StoredCookie>, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let jar = s.cookies.lock().unwrap_or_else(|e| e.into_inner());
    Ok(jar.cookies.clone())
}

#[tauri::command]
pub fn api_cookies_clear(ctx: State<'_, AppContext>, root: String, domain: Option<String>) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    {
        let mut jar = s.cookies.lock().unwrap_or_else(|e| e.into_inner());
        match domain {
            Some(d) => jar.cookies.retain(|c| c.domain != d),
            None => jar.clear(),
        }
    }
    s.save_cookies();
    Ok(())
}

#[tauri::command]
pub fn api_cookie_delete(ctx: State<'_, AppContext>, root: String, domain: String, path: String, name: String) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    s.cookies.lock().unwrap_or_else(|e| e.into_inner()).remove(&domain, &path, &name);
    s.save_cookies();
    Ok(())
}

#[tauri::command]
pub fn api_route_set(ctx: State<'_, AppContext>, instance_id: String, route: Route) -> Result<String, String> {
    ctx.apis.set_route(&instance_id, route).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedCollection {
    pub id: String,
    pub name: String,
    pub root: String,
}

/// Collections in Nexterm's data folder (for the session editor).
#[tauri::command]
pub fn api_collections() -> Vec<ManagedCollection> {
    let Ok(rd) = std::fs::read_dir(super::managed_root()) else { return Vec::new() };
    let mut out: Vec<ManagedCollection> = rd
        .flatten()
        .filter(|e| e.path().join(nexterm_api::collection::ROOT_FILE).is_file())
        .map(|e| {
            let id = e.file_name().to_string_lossy().into_owned();
            let name = nexterm_api::collection::Collection::open(e.path())
                .ok()
                .and_then(|c| c.read(nexterm_api::collection::ROOT_FILE).ok())
                .and_then(|f| f.node.at(&["info", "name"]).and_then(|n| n.as_str().map(str::to_string)))
                .unwrap_or_else(|| id.clone());
            ManagedCollection { id, name, root: e.path().to_string_lossy().into_owned() }
        })
        .filter(|c| c.id != super::DRAFTS_ID)
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

/// A new collection: in Nexterm's data folder (no `folder`), or in an (empty or new) folder.
#[tauri::command]
pub fn api_collection_create(name: String, folder: Option<String>) -> Result<ManagedCollection, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    match folder.map(|f| f.trim().to_string()).filter(|f| !f.is_empty()) {
        Some(f) => {
            let root = std::path::PathBuf::from(&f);
            nexterm_api::collection::Collection::create(&root, &name).map_err(err)?;
            Ok(ManagedCollection { id: String::new(), name, root: f })
        }
        None => {
            let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
            let root = super::managed_root().join(&id);
            nexterm_api::collection::Collection::create(&root, &name).map_err(err)?;
            Ok(ManagedCollection { id, name, root: root.to_string_lossy().into_owned() })
        }
    }
}

/// Whether a folder holds a collection (`opencollection.yml`), a Bruno `.bru` one, or nothing.
#[tauri::command]
pub fn api_folder_kind(folder: String) -> String {
    let p = Path::new(&folder);
    if p.join(nexterm_api::collection::ROOT_FILE).is_file() {
        "opencollection".into()
    } else if p.join("bruno.json").is_file() {
        "bru".into()
    } else if p.is_dir() && std::fs::read_dir(p).map(|mut d| d.next().is_none()).unwrap_or(false) {
        "empty".into()
    } else if p.is_dir() {
        "other".into()
    } else {
        "missing".into()
    }
}

// ---- sending ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendArgs {
    pub root: String,
    pub path: String,
    /// Unsaved edits of the request (the file on disk otherwise).
    #[serde(default)]
    pub item: Option<Value>,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default)]
    pub request_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    pub summary: RunSummary,
    /// The response body is in a temporary file (too large to keep in memory).
    pub spilled: bool,
}

fn environment_chain(s: &CollectionState, environment: Option<&str>) -> Vec<Environment> {
    environment.filter(|e| !e.is_empty()).map(|e| run::environment_chain(&s.collection, e)).unwrap_or_default()
}

/// Global, environment (with secrets), runtime and process.env variables.
pub(crate) fn base_scopes(s: &CollectionState, environment: Option<&str>) -> (Scopes, Vec<Environment>) {
    let chain = environment_chain(s, environment);
    let secrets = environment.map(|e| store::secrets(&s.key, e)).unwrap_or_default();
    let scopes = Scopes {
        global: store::global_values(),
        environment: environment_vars(&chain, &secrets),
        runtime: s.runtime_vars.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        process_env: run::process_env(s.collection.root(), &chain),
        oauth2: nexterm_api::auth::oauth2_variables(&super::oauth::CollectionTokens { key: s.key.clone() }),
        ..Default::default()
    };
    (scopes, chain)
}

/// Client certificates from the collection and the environment, and Nexterm's TLS settings.
pub(crate) fn tls_setup(s: &CollectionState, chain: &[Environment], scopes: &Scopes, cfg: &mut ClientConfig) -> anyhow::Result<()> {
    let settings = s.collection.settings();
    cfg.insecure = settings.extra.get("insecureTls").and_then(Value::as_bool).unwrap_or(false);
    let root_dir = s.collection.root();
    if let Some(ca) = settings.extra.get("caCertificate").and_then(Value::as_str).filter(|c| !c.trim().is_empty()) {
        let bytes = std::fs::read(root_dir.join(ca)).map_err(|e| anyhow::anyhow!("无法读取 CA 证书 {ca}：{e}"))?;
        cfg.roots = TlsOptions::roots_from(&bytes)?;
    }
    let root_json = s.collection.read(nexterm_api::collection::ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Null);
    let mut certs: Vec<Value> = root_json.pointer("/config/clientCertificates").and_then(Value::as_array).cloned().unwrap_or_default();
    for e in chain {
        certs.extend(e.client_certificates.iter().cloned());
    }
    let mut interp = Interpolator::new(scopes);
    for c in certs.iter().filter(|c| c.get("disabled").and_then(Value::as_bool) != Some(true)) {
        let field = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let domain = interp.interpolate(&field("domain"));
        let pass = interp.interpolate(&field("passphrase"));
        let identity = match c.get("type").and_then(Value::as_str) {
            Some("pkcs12") => {
                let p = root_dir.join(interp.interpolate(&field("pkcs12FilePath")));
                let der = std::fs::read(&p).map_err(|e| anyhow::anyhow!("无法读取客户端证书 {}：{e}", p.display()))?;
                TlsOptions::pkcs12_identity(&der, &pass)?
            }
            _ => {
                let cp = root_dir.join(interp.interpolate(&field("certificateFilePath")));
                let kp = root_dir.join(interp.interpolate(&field("privateKeyFilePath")));
                let cert = std::fs::read(&cp).map_err(|e| anyhow::anyhow!("无法读取客户端证书 {}：{e}", cp.display()))?;
                let key = std::fs::read(&kp).map_err(|e| anyhow::anyhow!("无法读取私钥 {}：{e}", kp.display()))?;
                TlsOptions::pem_identity(&cert, &key)?
            }
        };
        cfg.identities.push(DomainIdentity { domain, identity });
    }
    Ok(())
}

#[tauri::command]
pub async fn api_send(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: SendArgs, events: tauri::ipc::Channel<Value>) -> Result<SendResult, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let item_ctx = run::item_context(&s.collection, &args.path, args.item.clone()).map_err(err)?;
    let (scopes, chain) = base_scopes(&s, args.environment.as_deref());
    let hooks = auth_hooks(&app, &s);
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app });
    let connector = match ctx.apis.connector(&instance_id, sink).await {
        Ok(c) => c,
        Err(e) => {
            let summary = RunSummary {
                request: None,
                status: None,
                status_text: String::new(),
                http_version: String::new(),
                headers: vec![],
                timeline: vec![],
                total_ms: 0.0,
                body_size: 0,
                wire_size: 0,
                unresolved: vec![],
                error: Some(format!("无法建立网络路由：{e:#}")),
                url: String::new(),
                aborted: false,
                tests: vec![],
                assertions: vec![],
                logs: vec![],
                script_errors: vec![],
                runtime_after: None,
                next: None,
            };
            return Ok(SendResult { response_id: None, summary, spilled: false });
        }
    };
    let mut client = ClientConfig::new(connector);
    client.cookies = Some(Arc::clone(&s.cookies));
    client.spill_dir = Some(super::spill_dir());
    client.cancel = ctx.apis.start(&instance_id, &args.request_id);
    stream_events(&mut client, events);
    if let Err(e) = tls_setup(&s, &chain, &scopes, &mut client) {
        ctx.apis.finish(&instance_id, &args.request_id);
        return Err(err(e));
    }
    let name = item_ctx.item.pointer("/info/name").and_then(Value::as_str).unwrap_or("").to_string();
    let out = run::run_http(RunInput { ctx: item_ctx, scopes, client, auth: hooks }).await;
    ctx.apis.finish(&instance_id, &args.request_id);
    if out.summary.error.as_deref().is_some_and(|e| e.contains("跳板机") || e.contains("节点")) {
        ctx.apis.reset_connector(&instance_id);
    }
    s.save_cookies();
    if history_enabled(&ctx) {
        let secrets = args.environment.as_deref().map(|e| store::secrets(&s.key, e)).unwrap_or_default();
        super::history::record(super::history::Record {
            collection: &s.key,
            root: &args.root,
            path: &args.path,
            name: &name,
            summary: &out.summary,
            body: out.response.as_ref().and_then(|r| r.bytes()),
            secrets: &super::history::secret_values(&secrets),
        });
    }
    let (response_id, spilled) = match out.response {
        Some(r) => {
            let spilled = matches!(r.body, ResponseBody::File { .. });
            (Some(ctx.apis.keep_response(StoredResponse { instance_id: instance_id.clone(), body: r.body })), spilled)
        }
        None => (None, false),
    };
    Ok(SendResult { response_id, summary: out.summary, spilled })
}

#[tauri::command]
pub fn api_cancel(ctx: State<'_, AppContext>, instance_id: String, request_id: Option<String>) {
    ctx.apis.cancel(&instance_id, request_id.as_deref());
}

/// Part of a response body as raw bytes (an `ArrayBuffer` on the frontend).
#[tauri::command]
pub fn api_response_body(ctx: State<'_, AppContext>, response_id: String, offset: u64, length: u64) -> Result<tauri::ipc::Response, String> {
    let r = ctx.apis.response(&response_id).ok_or_else(|| "响应已过期".to_string())?;
    let bytes = match &r.body {
        ResponseBody::Memory(b) => {
            let start = (offset as usize).min(b.len());
            let end = start.saturating_add(length as usize).min(b.len());
            b[start..end].to_vec()
        }
        ResponseBody::File { path, .. } => {
            use std::io::{Read, Seek, SeekFrom};
            let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            f.take(length).read_to_end(&mut buf).map_err(|e| e.to_string())?;
            buf
        }
    };
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn api_response_save(ctx: State<'_, AppContext>, response_id: String, path: String) -> Result<(), String> {
    let r = ctx.apis.response(&response_id).ok_or_else(|| "响应已过期".to_string())?;
    match &r.body {
        ResponseBody::Memory(b) => std::fs::write(&path, b),
        ResponseBody::File { path: src, .. } => std::fs::copy(src, &path).map(|_| ()),
    }
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedResult {
    pub request: RequestView,
    pub unresolved: Vec<String>,
}

/// The request as it would be sent (for "copy as cURL" and code snippets).
#[tauri::command]
pub fn api_prepare(ctx: State<'_, AppContext>, args: SendArgs) -> Result<PreparedResult, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let item_ctx = run::item_context(&s.collection, &args.path, args.item.clone()).map_err(err)?;
    let (scopes, _) = base_scopes(&s, args.environment.as_deref());
    let (request, unresolved) = run::prepare_only(&item_ctx, &scopes).map_err(err)?;
    Ok(PreparedResult { request, unresolved })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VarEntry {
    pub name: String,
    pub value: Value,
    pub secret: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeVars {
    /// global, collection, environment, folder, request, runtime, processEnv
    pub scope: String,
    pub vars: Vec<VarEntry>,
}

/// The variables a request sees, by scope (for highlighting, hover and completion). Secret
/// values are left out.
#[tauri::command]
pub fn api_variables(ctx: State<'_, AppContext>, args: SendArgs) -> Result<Vec<ScopeVars>, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let (base, chain) = base_scopes(&s, args.environment.as_deref());
    let scopes = if args.path.is_empty() {
        base
    } else {
        let item_ctx = run::item_context(&s.collection, &args.path, args.item.clone()).map_err(err)?;
        nexterm_api::prepare::scopes(&item_ctx, &base)
    };
    let secret_names: Vec<String> = chain.iter().flat_map(|e| e.variables.iter().filter(|v| v.secret).map(|v| v.name.clone())).collect();
    let list = |name: &str, m: &Map<String, Value>, secrets: &[String]| ScopeVars {
        scope: name.into(),
        vars: m
            .iter()
            .map(|(k, v)| {
                let secret = secrets.contains(k);
                VarEntry { name: k.clone(), value: if secret { Value::Null } else { v.clone() }, secret }
            })
            .collect(),
    };
    // process.env is large: only what the collection's .env files add.
    let os: std::collections::HashSet<String> = std::env::vars().map(|(k, _)| k).collect();
    let process: Map<String, Value> = scopes.process_env.iter().filter(|(k, _)| !os.contains(*k)).map(|(k, v)| (k.clone(), v.clone())).collect();
    Ok(vec![
        list("global", &scopes.global, &[]),
        list("collection", &scopes.collection, &[]),
        list("environment", &scopes.environment, &secret_names),
        list("folder", &scopes.folder, &[]),
        list("request", &scopes.request, &[]),
        list("runtime", &scopes.runtime, &[]),
        list("processEnv", &process, &[]),
    ])
}

pub(crate) fn auth_hooks(app: &AppHandle, s: &CollectionState) -> AuthHooks {
    AuthHooks {
        oauth2: Arc::new(super::oauth::CollectionTokens { key: s.key.clone() }),
        interactive: Some(Arc::new(super::oauth::WindowAuthorizer { app: app.clone() })),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuth2Args {
    pub root: String,
    /// The request (or folder / collection file) the auth belongs to, for its variables.
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub environment: Option<String>,
    /// The OAuth 2 auth object as in the file (variables not yet replaced).
    pub auth: Value,
    /// `fetch`, `refresh` or `clear`.
    pub action: String,
}

/// "Get access token" / "Refresh" / "Clear" of an OAuth 2 auth form. Returns the stored
/// credentials (token response) after fetching or refreshing.
#[tauri::command]
pub async fn api_oauth2(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: OAuth2Args) -> Result<Value, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let (base, _) = base_scopes(&s, args.environment.as_deref());
    let scopes = if args.path.ends_with(".yml") && !args.path.ends_with(nexterm_api::collection::FOLDER_FILE) && args.path != nexterm_api::collection::ROOT_FILE {
        run::item_context(&s.collection, &args.path, None).map(|c| nexterm_api::prepare::scopes(&c, &base)).unwrap_or(base)
    } else {
        base
    };
    let mut interp = Interpolator::new(&scopes);
    let auth = nexterm_api::prepare::interpolate_value(&args.auth, &mut interp);
    let hooks = auth_hooks(&app, &s);
    if args.action == "clear" {
        nexterm_api::auth::oauth2_clear(&auth, hooks.oauth2.as_ref()).map_err(err)?;
        return Ok(Value::Null);
    }
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app });
    let connector = ctx.apis.connector(&instance_id, sink).await.map_err(err)?;
    let mut client = ClientConfig::new(connector);
    client.cookies = Some(Arc::clone(&s.cookies));
    let cx = nexterm_api::auth::AuthContext {
        client: &client,
        oauth2: hooks.oauth2.as_ref(),
        interactive: hooks.interactive.as_deref(),
        collection_dir: Some(s.collection.root()),
    };
    let result = if args.action == "refresh" {
        nexterm_api::auth::oauth2_refresh_token(&auth, &cx).await
    } else {
        nexterm_api::auth::oauth2_fetch_token(&auth, &cx).await
    }
    .map_err(err)?;
    Ok(result.credentials.map(|c| c.credentials).unwrap_or(Value::Null))
}

/// Stored OAuth 2 tokens of a collection.
#[tauri::command]
pub fn api_oauth2_list(ctx: State<'_, AppContext>, root: String) -> Result<Vec<Value>, String> {
    use nexterm_api::auth::OAuth2Store;
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let store = super::oauth::CollectionTokens { key: s.key.clone() };
    Ok(store.list().into_iter().map(|c| serde_json::json!({ "url": c.url, "credentialsId": c.credentials_id, "credentials": c.credentials })).collect())
}

/// Live events of a request while its response arrives: `start` (status, headers), `sse` (each
/// server-sent event) and `progress` (bytes received).
fn stream_events(client: &mut ClientConfig, events: tauri::ipc::Channel<Value>) {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    let parser: Arc<Mutex<Option<nexterm_api::sse::SseParser>>> = Arc::new(Mutex::new(None));
    let start_parser = Arc::clone(&parser);
    let start_events = events.clone();
    client.on_response_start = Some(Arc::new(move |status, headers| {
        let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str()).unwrap_or("");
        let sse = nexterm_api::sse::is_event_stream(ct);
        *start_parser.lock().unwrap_or_else(|e| e.into_inner()) = sse.then(nexterm_api::sse::SseParser::new);
        let _ = start_events.send(serde_json::json!({ "type": "start", "status": status, "headers": headers, "sse": sse }));
    }));
    let received = Arc::new(AtomicU64::new(0));
    let reported = Arc::new(AtomicU64::new(0));
    client.on_chunk = Some(Arc::new(move |chunk: &[u8]| {
        if let Some(p) = parser.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            for ev in p.push(chunk) {
                let _ = events.send(serde_json::json!({ "type": "sse", "event": ev }));
            }
        }
        let total = received.fetch_add(chunk.len() as u64, Ordering::Relaxed) + chunk.len() as u64;
        if total - reported.load(Ordering::Relaxed) >= 256 * 1024 {
            reported.store(total, Ordering::Relaxed);
            let _ = events.send(serde_json::json!({ "type": "progress", "received": total }));
        }
    }));
}

/// The standard introspection query (graphql-js `getIntrospectionQuery()` with descriptions).
const INTROSPECTION_QUERY: &str = "query IntrospectionQuery { __schema { queryType { name } mutationType { name } subscriptionType { name } types { ...FullType } directives { name description locations args { ...InputValue } } } } fragment FullType on __Type { kind name description fields(includeDeprecated: true) { name description args { ...InputValue } type { ...TypeRef } isDeprecated deprecationReason } inputFields { ...InputValue } interfaces { ...TypeRef } enumValues(includeDeprecated: true) { name description isDeprecated deprecationReason } possibleTypes { ...TypeRef } } fragment InputValue on __InputValue { name description type { ...TypeRef } defaultValue } fragment TypeRef on __Type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } } }";

/// Fetches a GraphQL schema by introspection, through the request's URL, headers, auth and
/// route. Returns the `data` of the response (`{ __schema }`).
#[tauri::command]
pub async fn api_graphql_schema(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: SendArgs) -> Result<Value, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let mut item = match args.item.clone() {
        Some(i) => i,
        None => s.collection.read(&args.path).map_err(err)?.node.to_json(),
    };
    let block = item.get_mut("graphql").and_then(Value::as_object_mut).ok_or("不是 GraphQL 请求")?;
    block.insert("method".into(), Value::String("POST".into()));
    block.insert("body".into(), serde_json::json!({ "query": INTROSPECTION_QUERY, "variables": "" }));
    let mut item_ctx = run::item_context(&s.collection, &args.path, Some(item)).map_err(err)?;
    // Scripts and assertions of the request are not for this.
    if let Some(o) = item_ctx.item.as_object_mut() {
        o.remove("runtime");
    }
    let (scopes, chain) = base_scopes(&s, args.environment.as_deref());
    let hooks = auth_hooks(&app, &s);
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app });
    let connector = ctx.apis.connector(&instance_id, sink).await.map_err(|e| format!("无法建立网络路由：{e:#}"))?;
    let mut client = ClientConfig::new(connector);
    client.cookies = Some(Arc::clone(&s.cookies));
    tls_setup(&s, &chain, &scopes, &mut client).map_err(err)?;
    let out = run::run_http(RunInput { ctx: item_ctx, scopes, client, auth: hooks }).await;
    if let Some(e) = out.summary.error {
        return Err(e);
    }
    let resp = out.response.ok_or("没有响应")?;
    let body = resp.bytes().ok_or("响应太大")?;
    let json: Value = serde_json::from_slice(body).map_err(|_| format!("服务器没有返回 JSON（HTTP {}）", resp.status))?;
    if let Some(errors) = json.get("errors").filter(|e| e.as_array().is_some_and(|a| !a.is_empty())) {
        if json.get("data").is_none_or(Value::is_null) {
            return Err(format!("内省查询失败：{}", errors));
        }
    }
    json.get("data").cloned().filter(|d| d.get("__schema").is_some()).ok_or_else(|| format!("内省查询没有返回 schema（HTTP {}）", resp.status))
}

/// `settings.extra.apiHistory` (default on).
fn history_enabled(ctx: &AppContext) -> bool {
    ctx.settings_extra("apiHistory").and_then(|v| v.as_bool()).unwrap_or(true)
}

#[tauri::command]
pub fn api_history_list(collection: Option<String>) -> Vec<super::history::Entry> {
    super::history::list(collection.as_deref())
}

#[tauri::command]
pub fn api_history_get(id: String) -> Option<super::history::Detail> {
    super::history::get(&id)
}

#[tauri::command]
pub fn api_history_delete(id: String) {
    super::history::delete(&id);
}

#[tauri::command]
pub fn api_history_clear(collection: Option<String>) {
    super::history::clear(collection.as_deref());
}
