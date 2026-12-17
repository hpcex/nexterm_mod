//! `api_*` commands of the API workbench panes.

use std::path::Path;
use std::sync::Arc;

use nexterm_api::collection::{ItemKind, NextermSettings, RequestSettings, Snapshot};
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
    // Values of credential references stay in the backend.
    Ok(store::stored_secrets(&s.key, &environment))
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
pub fn api_route_set(ctx: State<'_, AppContext>, instance_id: String, route: Route) -> Result<super::RouteStatus, String> {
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
            // The user's own collection.
            super::trust::set(&super::folder_key(&root), true);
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
    /// The request's own settings (proxy, certificate check) instead of `nexterm.json`'s for
    /// `path`: an unsaved request keeps its own until its first save.
    #[serde(default)]
    pub request_settings: Option<RequestSettings>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    pub summary: RunSummary,
    /// The response body is in a temporary file (too large to keep in memory).
    pub spilled: bool,
    /// Charset of a text body (`live.rs`): the viewer decodes with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub charset: Option<super::live::Charset>,
}

fn environment_chain(s: &CollectionState, environment: Option<&str>) -> Vec<Environment> {
    environment.filter(|e| !e.is_empty()).map(|e| run::environment_chain(&s.collection, e)).unwrap_or_default()
}

/// Global, environment (with secrets), runtime and process.env variables (this machine's
/// environment only for a trusted collection, `trust.rs`).
pub(crate) fn base_scopes(s: &CollectionState, environment: Option<&str>) -> (Scopes, Vec<Environment>) {
    let chain = environment_chain(s, environment);
    let secrets = environment.map(|e| store::secrets(&s.key, e)).unwrap_or_default();
    let scopes = Scopes {
        global: store::global_values(),
        environment: {
            let mut e = environment_vars(&chain, &secrets);
            if let Some(o) = environment.and_then(|n| s.env_overrides.lock().unwrap_or_else(|e| e.into_inner()).get(n).cloned()) {
                e.extend(o);
            }
            e
        },
        runtime: s.runtime_vars.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        process_env: run::process_env(s.collection.root(), &chain, super::trust::trusted(&s.key)),
        oauth2: nexterm_api::auth::oauth2_variables(&super::oauth::CollectionTokens { key: s.key.clone() }),
        ..Default::default()
    };
    (scopes, chain)
}

/// Client certificates from the collection and the environment, Nexterm's TLS settings, and the
/// Windows logon for NTLM. These come from files anyone with the repository can change, so an
/// untrusted collection gets none of them (`trust.rs`); the ones it has are named in the
/// timeline (`ClientConfig::ignored_tls_settings`).
pub(crate) fn tls_setup(s: &CollectionState, chain: &[Environment], scopes: &Scopes, cfg: &mut ClientConfig) -> anyhow::Result<()> {
    tls_setup_as(s, chain, scopes, cfg, super::trust::trusted(&s.key))
}

/// [`tls_setup`] with the trust decided by the caller (the command line runner: the user named
/// the folder, so it counts as trusted).
pub(crate) fn tls_setup_as(s: &CollectionState, chain: &[Environment], scopes: &Scopes, cfg: &mut ClientConfig, trusted: bool) -> anyhow::Result<()> {
    // Requests' own proxies (`nexterm.json` `requestProxies`) change where requests go, like the
    // collection's proxy: only for a trusted collection.
    cfg.request_proxy = if trusted { nexterm_api::proxy::RequestProxyPolicy::Apply } else { nexterm_api::proxy::RequestProxyPolicy::Untrusted };
    let settings = s.collection.settings();
    let insecure = settings.extra.get("insecureTls").and_then(Value::as_bool).unwrap_or(false);
    let ca = settings.extra.get("caCertificate").and_then(Value::as_str).filter(|c| !c.trim().is_empty()).map(str::to_string);
    let root_dir = s.collection.root();
    let root_json = s.collection.read(nexterm_api::collection::ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Null);
    let mut certs: Vec<Value> = root_json.pointer("/config/clientCertificates").and_then(Value::as_array).cloned().unwrap_or_default();
    for e in chain {
        certs.extend(e.client_certificates.iter().cloned());
    }
    if !trusted {
        let mut ignored = Vec::new();
        if insecure {
            ignored.push("insecureTls".to_string());
        }
        if ca.is_some() {
            ignored.push("caCertificate".to_string());
        }
        if super::trust::enabled_certificates(Some(&Value::Array(certs))) {
            ignored.push("clientCertificates".to_string());
        }
        cfg.ignored_tls_settings = ignored;
        return Ok(());
    }
    cfg.windows_logon = true;
    cfg.insecure = insecure;
    if let Some(ca) = ca {
        let bytes = std::fs::read(root_dir.join(&ca)).map_err(|e| anyhow::anyhow!("无法读取 CA 证书 {ca}：{e}"))?;
        cfg.roots = TlsOptions::roots_from(&bytes)?;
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
                request_id: run::new_request_id(),
                started_at: None,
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
            return Ok(SendResult { response_id: None, summary, spilled: false, charset: None });
        }
    };
    let mut client = ClientConfig::new(connector);
    client.cookies = Some(Arc::clone(&s.cookies));
    client.spill_dir = Some(super::spill_dir());
    client.cancel = ctx.apis.start(&instance_id, &args.request_id);
    client.pool = ctx.apis.pool_for(&instance_id, &s);
    let live = super::live::LiveStream::attach(&mut client, events, &args.request_id);
    if let Err(e) = tls_setup(&s, &chain, &scopes, &mut client) {
        ctx.apis.finish(&instance_id, &args.request_id);
        live.finish();
        return Err(err(e));
    }
    let name = item_ctx.item.pointer("/info/name").and_then(Value::as_str).unwrap_or("").to_string();
    let mut setup = script_setup(&s, &args.path, args.environment.as_deref(), nexterm_api::script::ExecutionMode::Standalone);
    setup.request_settings = args.request_settings.clone();
    let out = run::run_http(RunInput { ctx: item_ctx, scopes, client, auth: hooks, script: setup }).await;
    live.finish();
    let charset = out.response.as_ref().and_then(super::live::body_charset);
    s.apply_changes(args.environment.as_deref(), &out.changes);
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
            max_entries: super::history::limit_of(ctx.settings_extra("apiHistoryLimit").as_ref()),
        });
    }
    let (response_id, spilled) = match out.response {
        Some(r) => {
            let spilled = matches!(r.body, ResponseBody::File { .. });
            (Some(ctx.apis.keep_response(StoredResponse { instance_id: instance_id.clone(), body: r.body })), spilled)
        }
        None => (None, false),
    };
    Ok(SendResult { response_id, summary: out.summary, spilled, charset })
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
    /// The request's own proxy setting, for "copy as cURL" (`--proxy` / `--noproxy`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<super::proxy::CommandProxy>,
}

/// The request as it would be sent (for "copy as cURL" and code snippets).
#[tauri::command]
pub fn api_prepare(ctx: State<'_, AppContext>, args: SendArgs) -> Result<PreparedResult, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let item_ctx = run::item_context(&s.collection, &args.path, args.item.clone()).map_err(err)?;
    let (scopes, _) = base_scopes(&s, args.environment.as_deref());
    let (request, mut unresolved) = run::prepare_only(&item_ctx, &scopes).map_err(err)?;
    let own = super::proxy::own_settings(&s, &args.path, args.request_settings.as_ref());
    let (proxy, missing) = super::proxy::command_proxy(&s, &own, &nexterm_api::prepare::scopes(&item_ctx, &scopes));
    unresolved.extend(missing.into_iter().filter(|m| !unresolved.contains(m)).collect::<Vec<_>>());
    Ok(PreparedResult { request, unresolved, proxy })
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
    /// Unsaved edits of the request at `path` (an unsaved request has no file yet).
    #[serde(default)]
    pub item: Option<Value>,
    /// The request's own settings (an unsaved request's; else `nexterm.json`'s for `path`).
    #[serde(default)]
    pub request_settings: Option<RequestSettings>,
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
        run::item_context(&s.collection, &args.path, args.item.clone()).map(|c| nexterm_api::prepare::scopes(&c, &base)).unwrap_or(base)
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
    // A request's token goes out the way the request does (its own proxy setting).
    let is_request = args.path.ends_with(".yml") && !args.path.ends_with(nexterm_api::collection::FOLDER_FILE) && args.path != nexterm_api::collection::ROOT_FILE;
    let own = if is_request { super::proxy::own_settings(&s, &args.path, args.request_settings.as_ref()) } else { RequestSettings::default() };
    let connector = super::proxy::request_connector(&ctx.apis, &instance_id, sink, &s, &own, &scopes).await.map_err(err)?;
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
    // No scripts; the request's own settings (proxy, certificate check) do apply.
    let setup = run::ScriptSetup { path: args.path.clone(), request_settings: args.request_settings.clone(), ..Default::default() };
    let out = run::run_http(RunInput { ctx: item_ctx, scopes, client, auth: hooks, script: setup }).await;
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

// ---- import ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedItem {
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub folder: Option<Value>,
    #[serde(default)]
    pub json: Option<Value>,
    #[serde(default)]
    pub items: Vec<ImportedItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedEnv {
    pub name: String,
    pub json: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedSecret {
    pub environment: String,
    pub name: String,
    pub value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedCollection {
    pub name: String,
    #[serde(default)]
    pub root: Value,
    #[serde(default)]
    pub items: Vec<ImportedItem>,
    #[serde(default)]
    pub environments: Vec<ImportedEnv>,
    #[serde(default)]
    pub secrets: Vec<ImportedSecret>,
    #[serde(default)]
    pub globals: Vec<Variable>,
    /// Only environments (a Postman environment file): imported into a collection, they need no
    /// folder.
    #[serde(default)]
    pub environments_only: bool,
    /// Other files to put in the collection (`.proto` files), paths relative to its root.
    #[serde(default)]
    pub files: Vec<ImportedFile>,
}

#[derive(Deserialize)]
pub struct ImportedFile {
    pub path: String,
    pub text: String,
}

/// Writes the extra files of an import; refuses before writing anything when one would replace
/// a different file.
fn write_import_files(c: &nexterm_api::collection::Collection, files: &[ImportedFile]) -> anyhow::Result<()> {
    let mut todo = Vec::new();
    for f in files {
        let rel = f.path.replace('\\', "/");
        let abs = c.resolve(&rel)?;
        match std::fs::read(&abs) {
            Ok(old) if old == f.text.as_bytes() => {}
            Ok(_) => anyhow::bail!("集合里已有不同内容的文件：{rel}"),
            Err(_) => todo.push((abs, f)),
        }
    }
    c.ensure_writable()?;
    for (abs, f) in todo {
        if let Some(dir) = abs.parent() {
            std::fs::create_dir_all(dir)?;
        }
        nexterm_api::collection::write_atomic(&abs, f.text.as_bytes())?;
    }
    Ok(())
}

/// Environments of an import into an existing collection: a name already taken gets " (2)",
/// " (3)"...; returns (imported name, name written).
fn write_import_environments(c: &nexterm_api::collection::Collection, envs: &[ImportedEnv]) -> anyhow::Result<Vec<(String, String)>> {
    let mut renamed = Vec::new();
    for env in envs {
        let base = env.name.trim();
        let base = if base.is_empty() { "Imported" } else { base };
        let taken = |n: &str| c.environments().iter().any(|e| e.name.eq_ignore_ascii_case(n));
        let name = if taken(base) { (2..1000).map(|i| format!("{base} ({i})")).find(|n| !taken(n)).unwrap_or_else(|| base.to_string()) } else { base.to_string() };
        let rel = c.create_environment(&name)?;
        let mut json = env.json.clone();
        if json.is_object() {
            json["name"] = Value::String(name.clone());
            c.write(&rel, &json, None)?;
        }
        renamed.push((env.name.clone(), name));
    }
    Ok(renamed)
}

/// `config.protobuf` of an import merged into the collection's: proto files and import paths
/// it does not list yet.
fn merge_protobuf(c: &nexterm_api::collection::Collection, imported: &Value) -> anyhow::Result<()> {
    use nexterm_api::collection::ROOT_FILE;
    let Some(pb) = imported.pointer("/config/protobuf").filter(|p| p.is_object()) else { return Ok(()) };
    let f = c.read(ROOT_FILE)?;
    let mut root = f.node.to_json();
    if !root.get("config").is_some_and(Value::is_object) {
        root["config"] = serde_json::json!({});
    }
    if !root["config"].get("protobuf").is_some_and(Value::is_object) {
        root["config"]["protobuf"] = serde_json::json!({});
    }
    for key in ["protoFiles", "importPaths"] {
        let Some(add) = pb.get(key).and_then(Value::as_array) else { continue };
        let mut list = root["config"]["protobuf"].get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        for entry in add {
            let path = entry.get("path").and_then(Value::as_str);
            if !list.iter().any(|e| e.get("path").and_then(Value::as_str) == path) {
                list.push(entry.clone());
            }
        }
        root["config"]["protobuf"][key] = Value::Array(list);
    }
    c.write(ROOT_FILE, &root, Some(&f.hash))?;
    Ok(())
}

/// Where an import goes: a new collection in the data folder, a new collection in a folder, or
/// a new folder inside an open collection.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImportTarget {
    Managed,
    Folder { folder: String },
    Into { root: String, parent: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDone {
    pub root: String,
    /// New collection in the data folder: its id (for the session).
    pub collection_id: Option<String>,
    /// Imported into an open collection: the new folder's path.
    pub folder: Option<String>,
    pub requests: usize,
    /// Environments written (with the name each got).
    pub environments: Vec<String>,
}

fn write_items(c: &nexterm_api::collection::Collection, parent: &str, items: &[ImportedItem], count: &mut usize) -> anyhow::Result<()> {
    use nexterm_api::collection::{join_rel, sanitize_name, FOLDER_FILE};
    let dir = c.resolve(parent)?;
    std::fs::create_dir_all(&dir)?;
    for (i, item) in items.iter().enumerate() {
        let seq = i as i64 + 1;
        if item.kind == "folder" {
            let name = unique_name(&dir, &sanitize_name(&item.name), "");
            let rel = join_rel(parent, &name);
            std::fs::create_dir_all(c.resolve(&rel)?)?;
            let mut f = item.folder.clone().filter(Value::is_object).unwrap_or_else(|| serde_json::json!({}));
            if !f.get("info").is_some_and(Value::is_object) {
                f["info"] = serde_json::json!({});
            }
            f["info"]["name"] = Value::String(item.name.clone());
            f["info"]["type"] = Value::String("folder".into());
            if f["info"].get("seq").is_none() {
                f["info"]["seq"] = Value::from(seq);
            }
            if f.get("request").is_none() {
                f["request"] = serde_json::json!({ "auth": "inherit" });
            }
            c.write(&join_rel(&rel, FOLDER_FILE), &f, None)?;
            write_items(c, &rel, &item.items, count)?;
        } else {
            let mut json = item.json.clone().filter(Value::is_object).unwrap_or_else(|| serde_json::json!({}));
            if !json.get("info").is_some_and(Value::is_object) {
                json["info"] = serde_json::json!({});
            }
            if json["info"].get("name").is_none() {
                json["info"]["name"] = Value::String(item.name.clone());
            }
            if json["info"].get("seq").is_none() {
                json["info"]["seq"] = Value::from(seq);
            }
            let name = unique_name(&dir, &sanitize_name(&item.name), ".yml");
            c.write(&join_rel(parent, &name), &json, None)?;
            *count += 1;
        }
    }
    Ok(())
}

fn unique_name(dir: &Path, stem: &str, ext: &str) -> String {
    let taken = |n: &str| dir.join(n).exists() || std::fs::read_dir(dir).map(|it| it.flatten().any(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(n))).unwrap_or(false);
    let first = format!("{stem}{ext}");
    if !taken(&first) {
        return first;
    }
    (2..1000).map(|n| format!("{stem} ({n}){ext}")).find(|c| !taken(c)).unwrap_or(first)
}

/// Writes an imported collection (from the frontend importers) as OpenCollection files.
#[tauri::command]
pub fn api_import(ctx: State<'_, AppContext>, target: ImportTarget, collection: ImportedCollection) -> Result<ImportDone, String> {
    use nexterm_api::collection::{Collection, ROOT_FILE};
    let mut count = 0usize;
    let name = if collection.name.trim().is_empty() { "Imported".to_string() } else { collection.name.trim().to_string() };
    // Environments written, by the name they had in the import.
    let mut env_names: Vec<(String, String)> = Vec::new();
    let into = matches!(target, ImportTarget::Into { .. });
    let (c, collection_id, folder, key) = match target {
        ImportTarget::Into { root, parent } => {
            let s = ctx.apis.by_root(&root).map_err(err)?;
            let c = Collection::open(s.collection.root()).map_err(err)?;
            c.ensure_writable().map_err(err)?;
            write_import_files(&c, &collection.files).map_err(err)?;
            merge_protobuf(&c, &collection.root).map_err(err)?;
            // Environments only (a Postman environment file): no folder.
            let rel = if collection.environments_only && collection.items.is_empty() {
                None
            } else {
                let dir = s.collection.resolve(&parent).map_err(err)?;
                let folder_name = unique_name(&dir, &nexterm_api::collection::sanitize_name(&name), "");
                let rel = nexterm_api::collection::join_rel(&parent, &folder_name);
                // The collection's own defaults become the new folder's.
                let mut f = serde_json::json!({ "info": { "name": name, "type": "folder" } });
                if let Some(req) = collection.root.get("request").filter(|r| r.is_object()) {
                    f["request"] = req.clone();
                } else {
                    f["request"] = serde_json::json!({ "auth": "inherit" });
                }
                if let Some(docs) = collection.root.get("docs") {
                    f["docs"] = docs.clone();
                }
                std::fs::create_dir_all(c.resolve(&rel).map_err(err)?).map_err(|e| e.to_string())?;
                c.write(&format!("{rel}/{}", nexterm_api::collection::FOLDER_FILE), &f, None).map_err(err)?;
                write_items(&c, &rel, &collection.items, &mut count).map_err(err)?;
                Some(rel)
            };
            // The environments join the collection's (a name already there gets a suffix).
            env_names = write_import_environments(&c, &collection.environments).map_err(err)?;
            let key = s.key.clone();
            ctx.apis.touch(&s);
            (c, None, rel, key)
        }
        ImportTarget::Managed => {
            let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
            let c = Collection::create(super::managed_root().join(&id), &name).map_err(err)?;
            (c, Some(id.clone()), None, format!("id:{id}"))
        }
        ImportTarget::Folder { folder } => {
            let path = std::path::PathBuf::from(folder.trim());
            if path.join(ROOT_FILE).exists() {
                return Err("目标目录里已经有集合".into());
            }
            let c = Collection::create(&path, &name).map_err(err)?;
            let key = super::folder_key(&path);
            // What the user imported is trusted, like collections in the data folder.
            super::trust::set(&key, true);
            (c, None, None, key)
        }
    };
    if !into {
        // opencollection.yml: what the importer made, with our version and the name.
        let mut root = collection.root.clone();
        if !root.is_object() {
            root = serde_json::json!({});
        }
        root["opencollection"] = Value::String("1.0.0".into());
        if !root.get("info").is_some_and(Value::is_object) {
            root["info"] = serde_json::json!({});
        }
        root["info"]["name"] = Value::String(name.clone());
        let mut existing = c.read(ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Null);
        if let (Some(e), Some(r)) = (existing.as_object_mut(), root.as_object()) {
            for (k, v) in r {
                e.insert(k.clone(), v.clone());
            }
        }
        c.write(ROOT_FILE, &existing, None).map_err(err)?;
        write_import_files(&c, &collection.files).map_err(err)?;
        write_items(&c, "", &collection.items, &mut count).map_err(err)?;
        env_names = write_import_environments(&c, &collection.environments).map_err(err)?;
    }
    // Secret values go with their environment, under the name it was written with; one that
    // was not written (no such environment in the import) is dropped rather than attached to an
    // unrelated environment of the collection.
    for s in &collection.secrets {
        if let Some((_, written)) = env_names.iter().find(|(from, _)| from == &s.environment) {
            store::set_secret(&key, written, &s.name, Some(&s.value)).map_err(err)?;
        }
    }
    if !collection.globals.is_empty() {
        let mut globals = store::globals();
        for g in collection.globals {
            if !globals.iter().any(|x| x.name == g.name) {
                globals.push(g);
            }
        }
        store::set_globals(&globals).map_err(err)?;
    }
    let environments = env_names.into_iter().map(|(_, n)| n).collect();
    Ok(ImportDone { root: c.root().to_string_lossy().into_owned(), collection_id, folder, requests: count, environments })
}

/// Reads a folder for the multi-file importers (`.bru` collections, Postman v3, `.http` files):
/// text files up to 4 MB, at most 5000, paths relative to `folder` with `/`.
#[tauri::command]
pub fn api_read_folder(folder: String) -> Result<Vec<Value>, String> {
    let root = std::path::PathBuf::from(&folder);
    if !root.is_dir() {
        return Err("目录不存在".into());
    }
    let mut out = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name == "node_modules" || name == ".git" {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            if e.metadata().map(|m| m.len()).unwrap_or(0) > 4 * 1024 * 1024 || out.len() >= 5000 {
                continue;
            }
            if let Ok(text) = std::fs::read_to_string(&p) {
                let rel = p.strip_prefix(&root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                out.push(serde_json::json!({ "path": rel, "text": text }));
            }
        }
    }
    Ok(out)
}

/// Scripts of the request run when the collection is trusted (`trust.rs`).
pub(crate) fn script_setup(s: &CollectionState, path: &str, environment: Option<&str>, mode: nexterm_api::script::ExecutionMode) -> run::ScriptSetup {
    run::ScriptSetup {
        enabled: super::trust::trusted(&s.key),
        path: path.to_string(),
        env_name: environment.map(str::to_string),
        collection_name: s.collection.snapshot().map(|sn| sn.name).unwrap_or_default(),
        mode,
        hooks: Default::default(),
        request_settings: None,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustState {
    pub trusted: bool,
    /// The collection has script code.
    pub has_scripts: bool,
    /// What trusting it turns on (so trusting it matters when any is there).
    pub features: super::trust::Features,
    pub needs_trust: bool,
    pub managed: bool,
}

#[tauri::command]
pub fn api_trust_get(ctx: State<'_, AppContext>, root: String) -> Result<TrustState, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let features = super::trust::features(&s.collection);
    Ok(TrustState {
        trusted: super::trust::trusted(&s.key),
        has_scripts: features.scripts,
        needs_trust: features.any(),
        features,
        managed: s.key.starts_with("id:"),
    })
}

#[tauri::command]
pub fn api_trust_set(ctx: State<'_, AppContext>, root: String, trusted: bool) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    super::trust::set(&s.key, trusted);
    ctx.apis.reset_connectors(s.collection.root());
    Ok(())
}

// ---- collection runner ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerArgs {
    pub root: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default)]
    pub iterations: Option<u32>,
    /// A CSV or JSON data file: one iteration per row.
    #[serde(default)]
    pub data_file: Option<String>,
    #[serde(default)]
    pub delay_ms: Option<u64>,
    #[serde(default)]
    pub bail: bool,
    #[serde(default)]
    pub include_tags: Vec<String>,
    #[serde(default)]
    pub exclude_tags: Vec<String>,
    /// Streams (WebSocket, gRPC, subscriptions, SSE): messages to receive (`None`: the kind's
    /// default) and the longest time open, in ms.
    #[serde(default)]
    pub stream_max_messages: Option<u32>,
    #[serde(default)]
    pub stream_max_ms: Option<u64>,
    #[serde(default)]
    pub run_id: String,
}

static LAST_RUNS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, nexterm_api::runner::RunnerResult>>> =
    std::sync::LazyLock::new(Default::default);

/// Runs a folder (or the collection); each request's result arrives on `events` as it ends.
#[tauri::command]
pub async fn api_runner_start(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: RunnerArgs, events: tauri::ipc::Channel<Value>) -> Result<nexterm_api::runner::RunnerResult, String> {
    use nexterm_api::runner::{read_data_file, run_collection, RunnerOptions};
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let env = args.environment.clone().filter(|e| !e.is_empty());
    let (scopes, chain) = base_scopes(&s, env.as_deref());
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app: app.clone() });
    let connector = ctx.apis.connector(&instance_id, sink).await.map_err(|e| format!("无法建立网络路由：{e:#}"))?;
    let mut template = ClientConfig::new(connector);
    template.cookies = Some(Arc::clone(&s.cookies));
    template.spill_dir = Some(super::spill_dir());
    tls_setup(&s, &chain, &scopes, &mut template).map_err(err)?;
    template.cancel = ctx.apis.start(&instance_id, &args.run_id);
    template.pool = ctx.apis.pool_for(&instance_id, &s);
    let token = template.cancel.clone();
    let data = match args.data_file.as_deref().filter(|d| !d.trim().is_empty()) {
        Some(p) => read_data_file(std::path::Path::new(p)).map_err(err)?,
        None => Vec::new(),
    };
    let opts = RunnerOptions {
        folder: args.folder.clone(),
        iterations: args.iterations.unwrap_or(1).max(1),
        data,
        delay: std::time::Duration::from_millis(args.delay_ms.unwrap_or(0)),
        bail: args.bail,
        include_tags: args.include_tags.clone(),
        exclude_tags: args.exclude_tags.clone(),
        stream: nexterm_api::stream_run::StreamLimits {
            max_messages: args.stream_max_messages.filter(|n| *n > 0).map(|n| n as usize),
            max_duration: std::time::Duration::from_millis(args.stream_max_ms.filter(|m| *m > 0).unwrap_or(nexterm_api::stream_run::DEFAULT_STREAM_MS)),
        },
    };
    let hooks = auth_hooks(&app, &s);
    let template = Arc::new(template);
    let make_client = {
        let t = Arc::clone(&template);
        move || {
            let mut c = run::client_like(&t);
            c.cancel = t.cancel.child_token();
            c
        }
    };
    let cancelled = { let t = token.clone(); move || t.is_cancelled() };
    let progress = move |r: &nexterm_api::runner::ItemResult| {
        let _ = events.send(serde_json::json!({ "type": "item", "item": r }));
    };
    let result = run_collection(&s.collection, &opts, env.as_deref(), scopes, super::trust::trusted(&s.key), &make_client, hooks, &cancelled, &progress).await;
    ctx.apis.finish(&instance_id, &args.run_id);
    let result = result.map_err(err)?;
    s.apply_changes(env.as_deref(), &result.changes);
    s.save_cookies();
    LAST_RUNS.lock().unwrap_or_else(|e| e.into_inner()).insert(instance_id, result.clone());
    Ok(result)
}

/// Writes the pane's last run as a report (`junit`, `html` or `json`).
#[tauri::command]
pub fn api_runner_report(instance_id: String, format: String, path: String) -> Result<(), String> {
    let runs = LAST_RUNS.lock().unwrap_or_else(|e| e.into_inner());
    let r = runs.get(&instance_id).ok_or("还没有运行结果")?;
    let text = match format.as_str() {
        "junit" => nexterm_api::runner::junit(r),
        "html" => nexterm_api::runner::html(r),
        _ => serde_json::to_string_pretty(r).unwrap_or_default(),
    };
    std::fs::write(&path, text).map_err(|e| e.to_string())
}
