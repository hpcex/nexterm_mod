//! Running one HTTP / GraphQL request end to end: draft, pre-request scripts, interpolation,
//! auth, the exchange, then post-response scripts, assertions, actions and tests. The app, the
//! MCP tools, the collection runner and the command line all go through here.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::Serialize;
use serde_json::{Map, Value};

use std::sync::Arc;

use crate::auth::{self, AuthContext, OAuth2Interactive, OAuth2Store};
use crate::script;
use crate::collection::{Collection, RequestSettings, FOLDER_FILE, ROOT_FILE};
use crate::http::{execute, ClientConfig, Exchange, HttpResponse};
use crate::model::Environment;
use crate::prepare::{self, ItemContext, RequestView};
use crate::stream_run::StreamInfo;
use crate::vars::{parse_dotenv, Interpolator, Scopes};

/// Builds the context of a request file: the collection root, its folders' `folder.yml` and
/// the request itself (`item`: unsaved edits from the editor, else the file on disk).
pub fn item_context(collection: &Collection, rel: &str, item: Option<Value>) -> Result<ItemContext> {
    let root = collection.read(ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Object(Map::new()));
    let mut folders = Vec::new();
    let parts: Vec<&str> = rel.trim_matches('/').split('/').collect();
    let mut dir = String::new();
    for seg in &parts[..parts.len().saturating_sub(1)] {
        dir = if dir.is_empty() { seg.to_string() } else { format!("{dir}/{seg}") };
        let path = format!("{dir}/{FOLDER_FILE}");
        folders.push(if collection.resolve(&path)?.is_file() { collection.read(&path).ok().map(|f| f.node.to_json()) } else { None });
    }
    let item = match item {
        Some(i) => i,
        None => collection.read(rel)?.node.to_json(),
    };
    Ok(ItemContext { collection_dir: collection.root().to_path_buf(), root, folders, item })
}

/// The environment `name` and the ones it extends, base first.
pub fn environment_chain(collection: &Collection, name: &str) -> Vec<Environment> {
    let mut chain = Vec::new();
    let mut next = Some(name.to_string());
    while let Some(n) = next.take() {
        if chain.len() > 8 || chain.iter().any(|e: &Environment| e.name == n) {
            break;
        }
        let Some(path) = collection.environment_path(&n) else { break };
        let Ok(f) = collection.read(&path) else { break };
        let env: Environment = serde_json::from_value(f.node.to_json()).unwrap_or_default();
        next = env.extends.clone().filter(|e| !e.trim().is_empty());
        chain.push(env);
    }
    chain.reverse();
    chain
}

/// `path` (relative to `dir`, or absolute) when it is a file inside `dir`: no `..` out of it, no
/// link or junction pointing elsewhere.
pub fn file_inside(dir: &Path, path: &str) -> Option<PathBuf> {
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    let real_dir = std::fs::canonicalize(dir).ok()?;
    let real = std::fs::canonicalize(dir.join(path)).ok()?;
    (real.starts_with(&real_dir) && real.is_file()).then_some(real)
}

/// `process.env`: the collection's `.env` and the environment's `dotEnvFilePath` (later ones
/// win), on top of this machine's environment when `system` is set. Only a trusted collection
/// gets the machine's environment: `{{process.env.X}}` in a URL sends a value anywhere, no script
/// needed. `.env` files must be inside the collection folder ([`file_inside`]).
pub fn process_env(collection_dir: &Path, chain: &[Environment], system: bool) -> Map<String, Value> {
    let mut env: Map<String, Value> = if system { std::env::vars().map(|(k, v)| (k, Value::String(v))).collect() } else { Map::new() };
    let files = std::iter::once(".env").chain(chain.iter().filter_map(|e| e.dot_env_file_path.as_deref()));
    for p in files {
        if let Some(text) = file_inside(collection_dir, p).and_then(|f| std::fs::read_to_string(f).ok()) {
            env.extend(parse_dotenv(&text));
        }
    }
    env
}

/// A test (`test("name", fn)`) or assertion of a request.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TestView {
    pub name: String,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A `console.log` line of a script.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogView {
    /// log, info, warn, error
    pub level: String,
    pub text: String,
    /// before-request, after-response, tests
    pub phase: String,
}

/// What a run produced.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    /// Names this send (the Performance view shows it; the history entry has it as its id).
    pub request_id: String,
    /// When the request went out (Unix milliseconds): the start of its first hop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    /// The request as sent (after scripts, interpolation and auth).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<RequestView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<(String, String)>,
    pub timeline: Vec<Exchange>,
    pub total_ms: f64,
    pub body_size: u64,
    pub wire_size: u64,
    pub unresolved: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Final URL (after redirects).
    pub url: String,
    /// The body was stopped while it was arriving (a stream the user stopped).
    pub aborted: bool,
    /// Script tests.
    pub tests: Vec<TestView>,
    /// Assertions of the request.
    pub assertions: Vec<TestView>,
    /// Script output.
    pub logs: Vec<LogView>,
    /// Script errors (a failing pre-request script stops the request).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub script_errors: Vec<String>,
    /// Runtime variables after the request (scripts and actions may set them).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_after: Option<serde_json::Map<String, Value>>,
    /// Runner directive from a script: a request path to go to, "skip" or "stop".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

pub struct RunInput {
    pub ctx: ItemContext,
    /// Global, environment, runtime, process.env and OAuth2 variables; the collection, folder
    /// and request variables are added from `ctx`.
    pub scopes: Scopes,
    pub client: ClientConfig,
    pub auth: AuthHooks,
    pub script: ScriptSetup,
}

/// What authentication needs from the caller.
#[derive(Clone)]
pub struct AuthHooks {
    pub oauth2: Arc<dyn OAuth2Store>,
    /// Opens a browser for OAuth 2 authorization code / implicit; `None` where there is none.
    pub interactive: Option<Arc<dyn OAuth2Interactive>>,
}

impl Default for AuthHooks {
    fn default() -> Self {
        Self { oauth2: Arc::new(auth::MemoryOAuth2Store::default()), interactive: None }
    }
}

/// How scripts run for a request.
#[derive(Clone, Default)]
pub struct ScriptSetup {
    /// Run the collection's scripts (an untrusted collection: no; assertions and variable
    /// actions still run, sandboxed, and their expressions only read `req`, `res` and variables).
    pub enabled: bool,
    /// The request's path in the collection (`users/create.yml`).
    pub path: String,
    pub env_name: Option<String>,
    pub collection_name: String,
    pub mode: script::ExecutionMode,
    /// `bru.sendRequest` / `bru.runRequest` / cookies. A missing `send_request` is filled in
    /// with one that goes through the request's own client settings.
    pub hooks: script::ScriptHooks,
    /// The request's own settings (proxy, certificate check) when the caller has them: an
    /// unsaved request keeps its own until its first save writes them into `nexterm.json`.
    /// `None`: `nexterm.json`'s for `path`.
    pub request_settings: Option<RequestSettings>,
}

impl ScriptSetup {
    /// The request's own settings: the ones given, else `nexterm.json`'s for `path`.
    pub fn own_settings(&self, collection_dir: &Path) -> RequestSettings {
        self.request_settings.clone().unwrap_or_else(|| RequestSettings::of_path(collection_dir, &self.path))
    }
}

pub struct RunOutput {
    pub summary: RunSummary,
    pub response: Option<HttpResponse>,
    /// Variables scripts and actions changed (the caller keeps runtime / environment / global
    /// changes; environment names in `persist` are written to the environment file).
    pub changes: script::VarChanges,
    /// A stream run to an end (WebSocket, gRPC, a subscription, an event stream read with
    /// limits): what was sent and received.
    pub stream: Option<StreamInfo>,
}

/// A new id for a send (32 hex digits).
pub fn new_request_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub(crate) fn summary_of(request: Option<RequestView>, unresolved: Vec<String>, response: Option<&HttpResponse>, error: Option<String>) -> RunSummary {
    RunSummary {
        request_id: new_request_id(),
        started_at: response.map(|r| r.started_at).filter(|t| *t > 0),
        request,
        status: response.map(|r| r.status),
        status_text: response.map(|r| r.status_text.clone()).unwrap_or_default(),
        http_version: response.map(|r| r.http_version.clone()).unwrap_or_default(),
        headers: response.map(|r| r.headers.clone()).unwrap_or_default(),
        timeline: response.map(|r| r.exchanges.clone()).unwrap_or_default(),
        total_ms: response.map(|r| r.total_ms).unwrap_or(0.0),
        body_size: response.map(|r| r.body_size).unwrap_or(0),
        wire_size: response.map(|r| r.wire_size).unwrap_or(0),
        unresolved,
        error,
        url: response.map(|r| r.url.clone()).unwrap_or_default(),
        aborted: response.is_some_and(|r| r.aborted),
        tests: Vec::new(),
        assertions: Vec::new(),
        logs: Vec::new(),
        script_errors: Vec::new(),
        runtime_after: None,
        next: None,
    }
}

/// Prepares the request only (for "copy as cURL" and code snippets).
pub fn prepare_only(ctx: &ItemContext, scopes: &Scopes) -> Result<(RequestView, Vec<String>)> {
    let draft = prepare::draft(ctx).ok_or_else(|| anyhow!("不是 HTTP / GraphQL 请求"))?;
    let mut interp = Interpolator::new(&prepare::scopes(ctx, scopes));
    let p = prepare::finalize(&draft, &mut interp, &ctx.collection_dir)?;
    Ok((p.view, p.unresolved))
}

/// A client with the same route, TLS, cookies and cancellation, for requests scripts send.
pub fn client_like(c: &ClientConfig) -> ClientConfig {
    let mut n = ClientConfig::new(Arc::clone(&c.connector));
    n.insecure = c.insecure;
    n.roots = c.roots.clone();
    n.identities = c.identities.clone();
    n.cookies = c.cookies.clone();
    n.spill_dir = c.spill_dir.clone();
    n.cancel = c.cancel.child_token();
    n.windows_logon = c.windows_logon;
    n.ignored_tls_settings = c.ignored_tls_settings.clone();
    n.pool = c.pool.clone();
    n.request_proxy = c.request_proxy;
    n
}

/// `bru.sendRequest` / `axios` through the request's client settings (also used for the hooks of
/// gRPC calls, with the pane's route).
pub fn send_hook(base: &ClientConfig) -> script::SendRequestHook {
    let template = Arc::new(client_like(base));
    Arc::new(move |req: script::ScriptHttpRequest| {
        let mut c = client_like(&template);
        if let Some(t) = req.timeout {
            c.timeout = Some(t);
        }
        if let Some(m) = req.max_redirects {
            c.max_redirects = m;
        }
        Box::pin(async move { execute(&c, req.request, None).await })
    })
}

pub(crate) fn log_views(logs: &[script::ConsoleEntry], phase: &str) -> Vec<LogView> {
    logs.iter()
        .map(|l| LogView { level: serde_json::to_value(l.level).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "log".into()), text: l.text.clone(), phase: phase.into() })
        .collect()
}

pub(crate) fn test_views(tests: &[script::TestResult]) -> Vec<TestView> {
    tests.iter().map(|t| TestView { name: t.name.clone(), passed: t.passed, error: t.error.clone() }).collect()
}

/// How deep `bru.runRequest` may nest (a request running itself, or two running each other).
pub const MAX_RUN_REQUEST_DEPTH: usize = 10;

/// A request file of the collection by the path `bru.runRequest` names (relative to the
/// collection folder, `.yml` added when missing, like Bruno).
fn run_request_path(collection: &Collection, path: &str) -> Option<String> {
    let p = path.trim().replace('\\', "/");
    let p = p.trim_start_matches("./").trim_matches('/');
    let rel = if p.to_ascii_lowercase().ends_with(".yml") || p.to_ascii_lowercase().ends_with(".yaml") { p.to_string() } else { format!("{p}.yml") };
    collection.resolve(&rel).ok().filter(|f| f.is_file()).map(|_| rel)
}

/// `bru.runRequest(path)`: runs another request of the collection like a send — its scripts,
/// assertions and tests included — through `client`'s route, TLS and cookies, starting from the
/// caller's current variables; what it changes goes back to the caller (Bruno shares the variable
/// objects). Resolves with `{ status, statusText, headers, data, duration, size, url }`;
/// WebSocket and gRPC requests with `{ status: "skipped", ... }` (Bruno's desktop app); a request
/// that could not be sent with `{ status: "error", statusText, error }`.
pub fn run_request_hook(collection_dir: PathBuf, client: &ClientConfig, auth: AuthHooks, base: Scopes, setup: &ScriptSetup, depth: usize) -> script::RunRequestHook {
    let template = Arc::new(client_like(client));
    let setup = setup.clone();
    Arc::new(move |call: script::RunRequestCall| {
        let template = Arc::clone(&template);
        let (dir, auth, base, setup) = (collection_dir.clone(), auth.clone(), base.clone(), setup.clone());
        Box::pin(async move {
            if depth >= MAX_RUN_REQUEST_DEPTH {
                anyhow::bail!("bru.runRequest: 嵌套超过 {MAX_RUN_REQUEST_DEPTH} 层（请求可能在循环运行自己）");
            }
            let collection = Collection::open(&dir)?;
            let rel = run_request_path(&collection, &call.path).ok_or_else(|| anyhow!("bru.runRequest: invalid request path - {}", call.path))?;
            let ctx = item_context(&collection, &rel, None)?;
            let kind = crate::stream_run::item_kind(&ctx.item);
            if kind == "grpc" || kind == "websocket" {
                let label = if kind == "grpc" { "gRPC" } else { "WebSocket" };
                let response = serde_json::json!({ "status": "skipped", "statusText": format!("bru.runRequest does not support {label} requests"), "headers": {}, "data": null, "duration": 0, "size": 0 });
                return Ok(script::RunRequestOutput { response, changes: script::VarChanges::default() });
            }
            let mut scopes = base;
            if let Some(v) = &call.vars {
                for (key, scope) in [("runtime", &mut scopes.runtime), ("environment", &mut scopes.environment), ("global", &mut scopes.global)] {
                    if let Some(m) = v.get(key).and_then(Value::as_object) {
                        *scope = m.clone();
                    }
                }
            }
            let mut inner = setup.clone();
            inner.path = rel.clone();
            // Another (saved) request: its own settings are those of its path.
            inner.request_settings = None;
            let client = client_like(&template);
            inner.hooks = script::ScriptHooks {
                run_request: Some(run_request_hook(dir.clone(), &client, auth.clone(), scopes.clone(), &setup, depth + 1)),
                ..Default::default()
            };
            let out = Box::pin(run_http(RunInput { ctx, scopes, client, auth, script: inner })).await;
            let response = match (&out.response, &out.summary.error) {
                (Some(resp), _) => {
                    let mut v = script::ResponseView::from_http(resp, script::ScriptLimits::default().max_body)?.to_json();
                    v["url"] = Value::String(resp.url.clone());
                    v
                }
                (None, Some(e)) if e.starts_with("请求前脚本出错") => anyhow::bail!("{e}"),
                (None, e) => {
                    let e = e.clone().unwrap_or_default();
                    serde_json::json!({ "status": "error", "statusText": e, "error": e, "headers": null, "data": null, "duration": 0, "size": 0 })
                }
            };
            Ok(script::RunRequestOutput { response, changes: out.changes })
        })
    })
}

/// Sends an HTTP / GraphQL request: pre-request scripts, interpolation, auth, the exchange,
/// then (Bruno's order) post-response variables, post-response scripts, assertions, tests.
pub async fn run_http(input: RunInput) -> RunOutput {
    run_http_with(input, None).await
}

/// What a request of any kind runs with besides [`RunInput`].
#[derive(Clone, Default)]
pub struct ItemOptions {
    /// When streams end (see `stream_run`).
    pub limits: crate::stream_run::StreamLimits,
    /// Messages to send instead of the saved ones (WebSocket, gRPC).
    pub messages: Option<Vec<crate::stream_run::OutMessage>>,
    /// gRPC descriptors already at hand; else the request's `.proto` file or server reflection.
    pub grpc_pool: Option<crate::grpc::DescriptorPool>,
}

/// Runs a request of any kind to its end (the runner, MCP, the command line): HTTP and GraphQL
/// through [`run_http_with`] with stream limits (event streams read until the limits, GraphQL
/// subscriptions over WebSocket), WebSocket and gRPC requests through `stream_run`.
pub async fn run_item(input: RunInput, opts: ItemOptions) -> RunOutput {
    match crate::stream_run::item_kind(&input.ctx.item) {
        "grpc" => crate::stream_run::run_grpc(input, &opts.limits, opts.messages, opts.grpc_pool).await,
        "websocket" => crate::stream_run::run_websocket(input, &opts.limits, opts.messages).await,
        _ => run_http_with(input, Some(opts.limits)).await,
    }
}

/// [`run_http`]; with `limits`, an event-stream response is read until enough events arrived or
/// the time is up (its events are the body), and a GraphQL subscription runs over WebSocket.
pub async fn run_http_with(input: RunInput, limits: Option<crate::stream_run::StreamLimits>) -> RunOutput {
    let RunInput { ctx, scopes: base, mut client, auth: hooks, script: setup } = input;
    let mut changes = script::VarChanges::default();
    let Some(mut draft) = prepare::draft(&ctx) else {
        return RunOutput { summary: summary_of(None, vec![], None, Some("不是 HTTP / GraphQL 请求".into())), response: None, changes, stream: None };
    };
    let mut scopes = prepare::scopes(&ctx, &base);
    let mut logs: Vec<LogView> = Vec::new();
    let mut script_errors: Vec<String> = Vec::new();
    // The request's own proxy (`nexterm.json` `requestProxies`, or an unsaved request's own) over
    // the route: for the request, its token requests and what its scripts send. Set again once
    // pre-request scripts may have changed the variables it uses (a variable only they define is
    // not an error yet).
    let own = setup.own_settings(&ctx.collection_dir);
    let own_proxy = own.proxy();
    let route = Arc::clone(&client.connector);
    let proxy_pending = match crate::proxy::apply_request_proxy(&mut client, &route, &own_proxy, &scopes) {
        Ok(()) => false,
        Err(_) if setup.enabled => true,
        Err(e) => return RunOutput { summary: summary_of(None, vec![], None, Some(format!("{e:#}"))), response: None, changes, stream: None },
    };
    let flow = script::ScriptFlow::of_collection(&ctx.root);
    let mut script_hooks = setup.hooks.clone();
    let own_send = script_hooks.send_request.is_none();
    if own_send {
        script_hooks.send_request = Some(send_hook(&client));
    }
    if script_hooks.cookies.is_none() {
        if let Some(jar) = &client.cookies {
            script_hooks.cookies = Some(Arc::new(script::JarCookies(Arc::clone(jar))));
        }
    }
    let own_run = script_hooks.run_request.is_none() && setup.enabled;
    if own_run {
        script_hooks.run_request = Some(run_request_hook(ctx.collection_dir.clone(), &client, hooks.clone(), base.clone(), &setup, 0));
    }
    let mut env = script::ScriptEnv {
        scopes: scopes.clone(),
        env_name: setup.env_name.clone(),
        collection_name: setup.collection_name.clone(),
        collection_dir: Some(ctx.collection_dir.clone()),
        request_name: ctx.item.pointer("/info/name").and_then(Value::as_str).unwrap_or("").to_string(),
        request_tags: ctx.item.pointer("/info/tags").and_then(Value::as_array).map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        execution_mode: setup.mode,
        cancel: client.cancel.clone(),
        trusted: setup.enabled,
        ..Default::default()
    };
    let mut next: Option<String> = None;
    let mut disable_json = false;
    // Pre-request scripts.
    if setup.enabled {
        let blocks = script::ordered_blocks(&ctx, &setup.path, script::ScriptPhase::BeforeRequest, flow);
        let pre = script::run_before_request(&blocks, &mut draft, &env, &script_hooks).await;
        logs.extend(log_views(&pre.logs, "before-request"));
        pre.changes.apply_to(&mut scopes);
        changes.merge(&pre.changes);
        disable_json = pre.disable_response_json;
        if let Some(n) = flow_next(&pre.flow) {
            next = Some(n);
        }
        if let Some(e) = pre.error {
            let mut s = summary_of(None, vec![], None, Some(format!("请求前脚本出错：{e}")));
            s.logs = logs;
            s.runtime_after = Some(scopes.runtime.clone());
            s.next = next;
            return RunOutput { summary: s, response: None, changes, stream: None };
        }
        if pre.flow.skip_request {
            let mut s = summary_of(None, vec![], None, Some("请求被脚本跳过（bru.runner.skipRequest）".into()));
            s.logs = logs;
            s.runtime_after = Some(scopes.runtime.clone());
            s.next = Some("skip".into());
            return RunOutput { summary: s, response: None, changes, stream: None };
        }
        if proxy_pending || !pre.changes.is_empty() {
            if let Err(e) = crate::proxy::apply_request_proxy(&mut client, &route, &own_proxy, &scopes) {
                let mut s = summary_of(None, vec![], None, Some(format!("{e:#}")));
                s.logs = logs;
                return RunOutput { summary: s, response: None, changes, stream: None };
            }
            if own_send {
                script_hooks.send_request = Some(send_hook(&client));
            }
            if own_run {
                script_hooks.run_request = Some(run_request_hook(ctx.collection_dir.clone(), &client, hooks.clone(), base.clone(), &setup, 0));
            }
        }
    }
    env.scopes = scopes.clone();
    let mut interp = Interpolator::new(&scopes);
    // An untrusted collection uploads only files of its own folder.
    draft.confine_files = !setup.enabled;
    let prepared = match prepare::finalize(&draft, &mut interp, &ctx.collection_dir) {
        Ok(p) => p,
        Err(e) => {
            let mut s = summary_of(None, interp.take_unresolved(), None, Some(format!("{e:#}")));
            s.logs = logs;
            return RunOutput { summary: s, response: None, changes, stream: None };
        }
    };
    let st = &prepared.settings;
    if st.timeout_ms > 0 {
        client.timeout = Some(Duration::from_millis(st.timeout_ms));
    }
    client.follow_redirects = st.follow_redirects;
    client.max_redirects = st.max_redirects;
    client.forward_authorization = st.forward_authorization_header;
    client.http_version = st.http_version.clone();
    client.omit_headers.extend(st.omit_headers.iter().cloned());
    // The request's own "ignore certificate errors" (`nexterm.json`, or an unsaved request's own)
    // over the collection's.
    if let Some(insecure) = own.insecure_tls {
        client.insecure = insecure;
    }
    if let Some(v) = auth::required_http_version(&prepared.auth) {
        client.http_version = v.into();
    }
    // Auth that signs the final request or fetches tokens (digest / NTLM answer challenges).
    let mut request = prepared.request.clone();
    let mut token_exchanges = Vec::new();
    let mut challenge = None;
    if !prepared.auth.is_null() {
        let cx = AuthContext { client: &client, oauth2: hooks.oauth2.as_ref(), interactive: hooks.interactive.as_deref(), collection_dir: Some(&ctx.collection_dir) };
        match auth::apply_detailed(&prepared.auth, &mut request, &cx).await {
            Ok(applied) => {
                challenge = applied.challenge;
                token_exchanges = applied.exchanges;
            }
            Err(e) => {
                let mut s = summary_of(Some(prepared.view), prepared.unresolved, None, Some(format!("认证失败：{e:#}")));
                s.logs = logs;
                return RunOutput { summary: s, response: None, changes, stream: None };
            }
        }
    }
    // The view shows what was really sent (signature, token).
    let mut view = prepared.view.clone();
    view.url = request.url.clone();
    view.headers = request.headers.iter().map(|(k, v)| prepare::NameValue { name: k.clone(), value: v.clone() }).collect();
    let subscription = limits.is_some() && draft.graphql && matches!(&draft.body, crate::model::Body::Graphql { query, .. } if crate::stream_run::graphql_operation(query, None) == Some("subscription"));
    let (result, stream) = match &limits {
        Some(l) if subscription => {
            view.method = "SUBSCRIBE".into();
            let (r, info) = crate::stream_run::subscribe(&client, &request, l, client.timeout).await;
            (r, Some(info))
        }
        Some(l) => crate::stream_run::execute_limited(&mut client, request, challenge, l).await,
        None => (execute(&client, request, challenge).await, None),
    };
    let mut resp = match result {
        Ok(r) => r,
        Err(e) => {
            let mut s = summary_of(Some(view), prepared.unresolved, None, Some(format!("{e:#}")));
            s.logs = logs;
            s.runtime_after = Some(scopes.runtime.clone());
            s.next = next;
            return RunOutput { summary: s, response: None, changes, stream };
        }
    };
    if !token_exchanges.is_empty() {
        for ex in &mut token_exchanges {
            ex.token_request = true;
        }
        token_exchanges.append(&mut resp.exchanges);
        resp.exchanges = token_exchanges;
    }
    let mut summary = summary_of(Some(view), prepared.unresolved.clone(), Some(&resp), None);
    // After the response.
    let info = script::RequestInfo::from_prepared(&prepared, &draft);
    let max_body = env.limits.max_body;
    let mut rview = match script::ResponseView::from_http(&resp, max_body) {
        Ok(v) => v,
        Err(e) => {
            summary.script_errors.push(format!("无法读取响应体：{e}"));
            summary.logs = logs;
            return RunOutput { summary, response: Some(resp), changes, stream };
        }
    };
    if disable_json {
        rview.parse_json = false;
    }
    let runtime = crate::model::runtime_of(&ctx.item);
    // Post-response variables (actions), from the collection, folders and request.
    let actions = script::merged_actions(&ctx);
    if !actions.is_empty() {
        env.scopes = scopes.clone();
        let out = script::run_actions(&actions, &info, &rview, &env).await;
        logs.extend(log_views(&out.logs, "after-response"));
        out.changes.apply_to(&mut scopes);
        changes.merge(&out.changes);
        if let Some(m) = out.error_message() {
            script_errors.push(m);
        }
    }
    if setup.enabled {
        let blocks = script::ordered_blocks(&ctx, &setup.path, script::ScriptPhase::AfterResponse, flow);
        env.scopes = scopes.clone();
        let post = script::run_after_response(&blocks, &info, &rview, &env, &script_hooks).await;
        logs.extend(log_views(&post.logs, "after-response"));
        post.changes.apply_to(&mut scopes);
        changes.merge(&post.changes);
        if let Some(n) = flow_next(&post.flow) {
            next = Some(n);
        }
        if let Some(body) = &post.response_body {
            // res.setBody: what tests and the viewer see.
            rview.body = match body {
                Value::String(s) => s.clone().into_bytes(),
                other => other.to_string().into_bytes(),
            };
        }
        if let Some(e) = post.error {
            script_errors.push(format!("响应后脚本出错：{e}"));
        }
    }
    // Assertions.
    env.scopes = scopes.clone();
    let assertion_results = script::run_assertions(&runtime.assertions, &info, &rview, &env).await;
    summary.assertions = assertion_results
        .iter()
        .map(|a| TestView { name: format!("{} {}", a.lhs_expr, a.rhs_expr), passed: a.passed, error: a.error.clone() })
        .collect();
    // Tests.
    if setup.enabled {
        let blocks = script::ordered_blocks(&ctx, &setup.path, script::ScriptPhase::Tests, flow);
        let tests = script::run_tests(&blocks, &info, &rview, &env, &script_hooks, &assertion_results).await;
        logs.extend(log_views(&tests.logs, "tests"));
        tests.changes.apply_to(&mut scopes);
        changes.merge(&tests.changes);
        summary.tests = test_views(&tests.tests);
        if let Some(n) = flow_next(&tests.flow) {
            next = Some(n);
        }
        if let Some(e) = tests.error {
            script_errors.push(format!("测试脚本出错：{e}"));
        }
    }
    summary.logs = logs;
    summary.script_errors = script_errors;
    summary.runtime_after = Some(scopes.runtime.clone());
    summary.next = next;
    RunOutput { summary, response: Some(resp), changes, stream }
}

fn flow_next(f: &script::FlowControl) -> Option<String> {
    if f.stop_execution {
        return Some("stop".into());
    }
    match &f.next_request {
        Some(script::NextRequest::Stop) => Some("stop".into()),
        Some(script::NextRequest::Name(n)) => Some(n.clone()),
        None => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_with(path: &str) -> Environment {
        Environment { name: "dev".into(), dot_env_file_path: Some(path.into()), ..Default::default() }
    }

    #[test]
    fn process_env_stays_in_the_collection() {
        let base = tempfile::tempdir().unwrap();
        let coll = base.path().join("coll");
        std::fs::create_dir_all(coll.join("env")).unwrap();
        std::fs::write(coll.join(".env"), "A=root\nB=root").unwrap();
        std::fs::write(coll.join("env/.env.dev"), "B=dev").unwrap();
        std::fs::write(base.path().join("secrets.env"), "LEAK=1").unwrap();
        let outside = base.path().join("secrets.env").to_string_lossy().into_owned();

        let e = process_env(&coll, &[env_with("env/.env.dev")], false);
        assert_eq!(e.get("A"), Some(&Value::String("root".into())));
        assert_eq!(e.get("B"), Some(&Value::String("dev".into())));
        // No system environment for an untrusted collection.
        let (k, _) = std::env::vars().next().expect("some environment variable");
        assert!(!e.contains_key(&k));
        assert!(process_env(&coll, &[], true).contains_key(&k));

        // Paths out of the collection are not read, trusted or not.
        for p in ["../secrets.env", outside.as_str(), "env/../../secrets.env"] {
            assert!(!process_env(&coll, &[env_with(p)], false).contains_key("LEAK"), "{p}");
            assert!(!process_env(&coll, &[env_with(p)], true).contains_key("LEAK"), "{p}");
        }
        // An absolute path inside the collection is fine.
        let inside = coll.join("env/.env.dev").to_string_lossy().into_owned();
        assert_eq!(process_env(&coll, &[env_with(&inside)], false).get("B"), Some(&Value::String("dev".into())));
        assert!(file_inside(&coll, "env").is_none(), "a folder is not a file");
        assert!(file_inside(&coll, "").is_none());
    }
}
