//! gRPC calls and WebSocket connections of API panes. Both stay open while the user sends
//! messages: each gets an id, its events go to the pane through a `Channel`, and messages sent
//! later are interpolated with the variables the call started with (as the hooks of a gRPC call
//! change them, `grpc_scripts.rs`).

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use nexterm_api::collection::RequestSettings;
use nexterm_api::grpc::{self, CallOptions, CallSender, DescriptorPool, GrpcTarget};
use nexterm_api::http::{ClientConfig, OutgoingRequest, RequestBody};
use nexterm_api::net::{Connector, TlsOptions};
use nexterm_api::vars::{Interpolator, Scopes};
use nexterm_api::ws::{self, WsOptions, WsSender};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use super::commands::{auth_hooks, base_scopes, tls_setup};
use super::grpc_scripts::{self, GrpcScripts};
use super::CollectionState;
use crate::manager::{TauriSink, TerminalSink};
use crate::AppContext;

enum Handle {
    Grpc { sender: CallSender, vars: Value, scripts: Option<Arc<GrpcScripts>> },
    Ws { sender: WsSender, vars: Value },
}

struct Entry {
    instance_id: String,
    handle: Handle,
}

static STREAMS: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Descriptors per pane and request (reflection or `.proto` files).
static POOLS: LazyLock<Mutex<HashMap<(String, String), DescriptorPool>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn streams() -> std::sync::MutexGuard<'static, HashMap<String, Entry>> {
    STREAMS.lock().unwrap_or_else(|e| e.into_inner())
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Ends every call / connection of a closed pane.
pub fn close_pane(instance_id: &str) {
    stop_pane_forwards(instance_id);
    let mut map = streams();
    let ids: Vec<String> = map.iter().filter(|(_, e)| e.instance_id == instance_id).map(|(k, _)| k.clone()).collect();
    for id in ids {
        if let Some(e) = map.remove(&id) {
            match e.handle {
                Handle::Grpc { sender, scripts, .. } => {
                    sender.cancel();
                    if let Some(s) = scripts {
                        s.close();
                    }
                }
                Handle::Ws { sender, .. } => sender.close(1001, "pane closed"),
            }
        }
    }
    POOLS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(i, _), _| i != instance_id);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamArgs {
    pub root: String,
    pub path: String,
    #[serde(default)]
    pub item: Option<Value>,
    #[serde(default)]
    pub environment: Option<String>,
    /// Lets `api_cancel(instance_id, connect_id)` give up a call / connection still being set up.
    #[serde(default)]
    pub connect_id: Option<String>,
    /// The request's own settings instead of `nexterm.json`'s for `path` (an unsaved request's).
    #[serde(default)]
    pub request_settings: Option<RequestSettings>,
}

/// Runs the setup of a call or connection; `api_cancel` with the args' `connect_id` abandons it
/// (dropping the half-open connection) instead of leaving it to finish in the background.
async fn cancellable<T>(ctx: &AppContext, instance_id: &str, args: &StreamArgs, fut: impl std::future::Future<Output = Result<T, String>>) -> Result<T, String> {
    let Some(cid) = args.connect_id.as_deref() else { return fut.await };
    let token = ctx.apis.start(instance_id, cid);
    let r = tokio::select! {
        r = fut => r,
        _ = token.cancelled() => Err("已取消".into()),
    };
    ctx.apis.finish(instance_id, cid);
    r
}

/// Variables, interpolated block of the request, and the headers its auth adds.
struct Resolved {
    state: Arc<CollectionState>,
    /// The request's variables (its proxy setting uses them).
    scopes: Scopes,
    /// Its own settings (`nexterm.json`'s, or an unsaved request's given with the call).
    own: RequestSettings,
    vars: Value,
    /// The request's own block (`grpc` / `websocket`), interpolated.
    block: Value,
    /// Headers from collection / folder defaults and from auth (interpolated).
    headers: Vec<(String, String)>,
    settings: Value,
}

async fn resolve(app: &AppHandle, ctx: &AppContext, instance_id: &str, args: &StreamArgs, kind: &str) -> Result<Resolved, String> {
    let s = ctx.apis.by_root(&args.root).map_err(err)?;
    let item_ctx = nexterm_api::run::item_context(&s.collection, &args.path, args.item.clone()).map_err(|e| format!("{e:#}"))?;
    let own = super::proxy::own_settings(&s, &args.path, args.request_settings.as_ref());
    let (base, chain) = base_scopes(&s, args.environment.as_deref());
    let scopes = nexterm_api::prepare::scopes(&item_ctx, &base);
    let vars = scopes.combined();
    let mut interp = Interpolator::from_value(vars.clone());
    let raw = item_ctx.item.get(kind).cloned().unwrap_or(Value::Object(Default::default()));
    // Messages are interpolated when they are sent.
    let mut block_no_msg = raw.clone();
    if let Some(o) = block_no_msg.as_object_mut() {
        o.remove("message");
        o.remove("auth");
    }
    let mut block = nexterm_api::prepare::interpolate_value(&block_no_msg, &mut interp);
    if let (Some(o), Some(m)) = (block.as_object_mut(), raw.get("message")) {
        o.insert("message".into(), m.clone());
    }
    // Default headers (collection, folders) for WebSocket; gRPC metadata defaults.
    let mut headers: Vec<(String, String)> = Vec::new();
    let list_key = if kind == "grpc" { "metadata" } else { "headers" };
    let mut push = |list: Option<&Value>| {
        for h in list.and_then(Value::as_array).into_iter().flatten() {
            if h.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let name = interp.interpolate(h.get("name").and_then(Value::as_str).unwrap_or(""));
            if name.trim().is_empty() {
                continue;
            }
            let value = interp.interpolate(h.get("value").and_then(Value::as_str).unwrap_or(""));
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&name));
            headers.push((name, value));
        }
    };
    push(item_ctx.root.pointer(&format!("/request/{list_key}")));
    for f in item_ctx.folders.iter().flatten() {
        push(f.pointer(&format!("/request/{list_key}")));
    }
    push(raw.get(list_key));
    // Auth into headers.
    let auth = nexterm_api::prepare::effective_auth(&item_ctx, raw.get("auth"));
    if !auth.is_null() {
        let auth = nexterm_api::prepare::interpolate_value(&auth, &mut interp);
        let url = block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        let http_url = url.replacen("ws://", "http://", 1).replacen("wss://", "https://", 1).replacen("grpcs://", "https://", 1).replacen("grpc://", "http://", 1);
        let http_url = if http_url.contains("://") { http_url } else { format!("http://{http_url}") };
        let mut req = OutgoingRequest { method: "GET".into(), url: http_url.clone(), headers: headers.clone(), body: RequestBody::Empty };
        // Token requests (OAuth 2) go out like the request itself: through the pane's route and
        // the request's own proxy, with the collection's TLS settings and cookies.
        let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app: app.clone() });
        let connector = super::proxy::request_connector(&ctx.apis, instance_id, sink, &s, &own, &scopes).await.map_err(|e| format!("{e:#}"))?;
        let mut client = ClientConfig::new(connector);
        client.cookies = Some(Arc::clone(&s.cookies));
        tls_setup(&s, &chain, &scopes, &mut client).map_err(|e| format!("{e:#}"))?;
        let hooks = auth_hooks(app, &s);
        let cx = nexterm_api::auth::AuthContext { client: &client, oauth2: hooks.oauth2.as_ref(), interactive: hooks.interactive.as_deref(), collection_dir: Some(s.collection.root()) };
        nexterm_api::auth::apply_detailed(&auth, &mut req, &cx).await.map_err(|e| format!("认证失败：{e:#}"))?;
        headers = req.headers;
    }
    Ok(Resolved { state: s, scopes, own, vars, block, headers, settings: item_ctx.item.get("settings").cloned().unwrap_or(Value::Null) })
}

/// The pane's route with the request's own proxy setting (`nexterm.json` `requestProxies`, or an
/// unsaved request's own).
async fn request_connector(app: &AppHandle, ctx: &AppContext, instance_id: &str, r: &Resolved) -> Result<Arc<dyn Connector>, String> {
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app: app.clone() });
    super::proxy::request_connector(&ctx.apis, instance_id, sink, &r.state, &r.own, &r.scopes).await.map_err(|e| format!("{e:#}"))
}

fn tls_options(ctx: &AppContext, r: &Resolved, host: &str, environment: Option<&str>) -> Result<TlsOptions, String> {
    let mut client = ClientConfig::new(Arc::new(nexterm_api::net::DirectConnector::default()));
    let (scopes, chain) = base_scopes(&r.state, environment);
    tls_setup(&r.state, &chain, &scopes, &mut client).map_err(|e| format!("{e:#}"))?;
    let _ = ctx;
    let identity = client
        .identities
        .iter()
        .find(|d| d.domain == "*" || d.domain.eq_ignore_ascii_case(host) || d.domain.split(':').next().is_some_and(|h| h.eq_ignore_ascii_case(host)))
        .map(|d| d.identity.clone());
    Ok(TlsOptions { insecure: client.insecure, alpn: vec![], identity, roots: client.roots })
}

// ---- gRPC ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrpcDescription {
    pub services: Vec<grpc::ServiceInfo>,
    pub warnings: Vec<String>,
    /// `reflection` or `proto`.
    pub source: String,
}

fn proto_sources(r: &Resolved) -> Option<(Vec<std::path::PathBuf>, Vec<std::path::PathBuf>)> {
    let root = r.state.collection.root();
    let config = r.state.collection.read(nexterm_api::collection::ROOT_FILE).ok().map(|f| f.node.to_json());
    let pb = config
        .as_ref()
        .and_then(|c| c.pointer("/config/protobuf"))
        .and_then(|p| grpc::spec::ProtobufConfig::from_json(p).ok())
        .unwrap_or_default();
    let own = r.block.get("protoFilePath").and_then(Value::as_str).filter(|p| !p.trim().is_empty());
    let files = match own {
        Some(p) => vec![grpc::spec::resolve(root, p)],
        None => pb.proto_files(root),
    };
    if files.is_empty() {
        None
    } else {
        Some((files, pb.import_paths(root)))
    }
}

/// The services and methods of the request's server (reflection) or `.proto` files.
#[tauri::command]
pub async fn api_grpc_describe(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: StreamArgs, source: Option<String>) -> Result<GrpcDescription, String> {
    let r = resolve(&app, &ctx, &instance_id, &args, "grpc").await?;
    let use_proto = match source.as_deref() {
        Some("proto") => true,
        Some("reflection") => false,
        _ => proto_sources(&r).is_some() && r.block.get("protoFilePath").and_then(Value::as_str).is_some_and(|p| !p.trim().is_empty()),
    };
    let (pool, warnings, src) = if use_proto {
        let (files, imports) = proto_sources(&r).ok_or("没有可用的 .proto 文件：请在请求或集合设置里添加")?;
        (grpc::compile_protos(&files, &imports).map_err(|e| format!("{e:#}"))?, vec![], "proto")
    } else {
        let url = r.block.get("url").and_then(Value::as_str).unwrap_or("");
        let target = GrpcTarget::parse(url).map_err(|e| format!("{e:#}"))?;
        let connector = request_connector(&app, &ctx, &instance_id, &r).await?;
        let opts = CallOptions { tls: tls_options(&ctx, &r, &target.host, args.environment.as_deref())?, deadline: Some(Duration::from_secs(30)), ..Default::default() };
        let result = grpc::reflect(connector, &target, r.headers.clone(), opts).await.map_err(|e| format!("{e:#}"))?;
        (result.pool, result.warnings, "reflection")
    };
    let services = grpc::list_services(&pool);
    POOLS.lock().unwrap_or_else(|e| e.into_inner()).insert((instance_id, args.path.clone()), pool);
    Ok(GrpcDescription { services, warnings, source: src.into() })
}

fn pool_of(instance_id: &str, path: &str) -> Option<DescriptorPool> {
    POOLS.lock().unwrap_or_else(|e| e.into_inner()).get(&(instance_id.to_string(), path.to_string())).cloned()
}

/// An example input message and the JSON schema of the input type, for the editor.
#[tauri::command]
pub fn api_grpc_template(instance_id: String, path: String, method: String) -> Result<Value, String> {
    let pool = pool_of(&instance_id, &path).ok_or("请先加载服务列表")?;
    let m = grpc::find_method(&pool, &method).map_err(|e| format!("{e:#}"))?;
    let input = m.input().full_name().to_string();
    let opts = grpc::JsonOptions::default();
    let example = grpc::example_message(&pool, &input, &opts).map_err(|e| format!("{e:#}"))?;
    let schema = grpc::message_schema(&pool, &input, &opts).map_err(|e| format!("{e:#}"))?;
    Ok(serde_json::json!({ "inputType": input, "outputType": m.output().full_name(), "example": example, "schema": schema }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStarted {
    pub id: String,
}

/// Starts a call; events (`connected`, `headers`, `message`, `trailers`, `error`) arrive on
/// `events`, and the results of the request's hooks as `script` events (each after the event its
/// hook ran for). Messages are sent with `api_grpc_send`.
#[tauri::command]
pub async fn api_grpc_start(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: StreamArgs, events: Channel<Value>) -> Result<StreamStarted, String> {
    let (call, vars, scripts) = cancellable(&ctx, &instance_id, &args, grpc_open(&app, ctx.clone(), &instance_id, &args, &events)).await?;
    let (sender, stream) = call.split();
    let id = uuid::Uuid::new_v4().simple().to_string();
    streams().insert(id.clone(), Entry { instance_id: instance_id.clone(), handle: Handle::Grpc { sender, vars, scripts: scripts.clone() } });
    let done_id = id.clone();
    tauri::async_runtime::spawn(async move {
        // Batched, with flow control (`flow.rs`): messages may be skipped, the end always goes.
        let size = |ev: &grpc::CallEvent| match ev {
            grpc::CallEvent::Message { size, .. } => Some(*size as u64),
            _ => None,
        };
        match scripts {
            None => super::flow::forward(&done_id, stream, events, size, grpc::CallEvent::is_final).await,
            Some(s) => forward_with_hooks(&done_id, stream, events, size, &s).await,
        }
        streams().remove(&done_id);
    });
    Ok(StreamStarted { id })
}

/// Forwards a call's events like `flow::forward`, one event per batch, running the request's
/// hooks after each event went out (so a hook's `script` event follows the event it ran for).
/// Hooks see every message, also those the webview is too far behind to be shown.
async fn forward_with_hooks(id: &str, mut stream: grpc::CallEvents, events: Channel<Value>, size: fn(&grpc::CallEvent) -> Option<u64>, scripts: &GrpcScripts) {
    use super::flow::{self, Batcher};
    let mut out = Batcher::new(flow::register(id));
    // How the call ended, for After Call End: status code and trailers.
    let mut end: Option<(i32, Vec<(String, String)>)> = None;
    let mut abandoned = false;
    loop {
        let next = tokio::select! {
            ev = stream.next() => ev,
            _ = out.acked() => {
                if out.flush(&events).is_err() {
                    abandoned = true;
                    break;
                }
                continue;
            }
        };
        let Some(ev) = next else {
            out.report();
            abandoned = out.flush(&events).is_err();
            break;
        };
        let last = ev.is_final();
        match size(&ev) {
            Some(bytes) => out.message_with(bytes, || serde_json::to_value(&ev).unwrap_or(Value::Null)),
            None => out.event(serde_json::to_value(&ev).unwrap_or(Value::Null)),
        }
        if last {
            out.report();
        }
        if out.flush(&events).is_err() {
            abandoned = true;
            break;
        }
        match &ev {
            grpc::CallEvent::Headers { metadata } => scripts.headers(metadata.clone()).await,
            grpc::CallEvent::Message { json, .. } => scripts.after_message_receive(json.clone()).await,
            grpc::CallEvent::Trailers(st) => end = Some(grpc_scripts::status_end(st)),
            grpc::CallEvent::Error { message } => end = Some((grpc_scripts::error_code(message), Vec::new())),
            grpc::CallEvent::Connected(_) => {}
        }
        if last {
            break;
        }
    }
    if !abandoned {
        let (code, trailers) = end.unwrap_or_else(|| (grpc::status::UNKNOWN, Vec::new()));
        scripts.after_call_end(code, trailers).await;
    }
    flow::unregister(id);
}

/// Resolves the request, runs its Before Call Start hook and opens the call: the call, the
/// variables later messages use and the call's hooks.
async fn grpc_open(
    app: &AppHandle,
    ctx: State<'_, AppContext>,
    instance_id: &str,
    args: &StreamArgs,
    events: &Channel<Value>,
) -> Result<(grpc::GrpcCall, Value, Option<Arc<GrpcScripts>>), String> {
    let r = resolve(app, &ctx, instance_id, args, "grpc").await?;
    let url = r.block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let method = r.block.get("method").and_then(Value::as_str).unwrap_or("").to_string();
    if method.trim().is_empty() {
        return Err("请先选择方法".into());
    }
    let target = GrpcTarget::parse(&url).map_err(|e| format!("{e:#}"))?;
    let pool = match pool_of(instance_id, &args.path) {
        Some(p) => p,
        None => {
            let describe = StreamArgs {
                root: args.root.clone(),
                path: args.path.clone(),
                item: args.item.clone(),
                environment: args.environment.clone(),
                connect_id: None,
                request_settings: args.request_settings.clone(),
            };
            api_grpc_describe(app.clone(), ctx.clone(), instance_id.to_string(), describe, None).await?;
            pool_of(instance_id, &args.path).ok_or("无法获取服务描述")?
        }
    };
    let connector = request_connector(app, &ctx, instance_id, &r).await?;
    let timeout = r.settings.get("timeout").and_then(Value::as_u64).filter(|t| *t > 0).map(Duration::from_millis);
    let opts = CallOptions { tls: tls_options(&ctx, &r, &target.host, args.environment.as_deref())?, deadline: timeout, ..Default::default() };
    let mut metadata = r.headers.clone();
    let descriptor = grpc::find_method(&pool, &method).map_err(|e| format!("{e:#}"))?;
    let scripts = GrpcScripts::prepare(&r.state, args, Arc::clone(&connector), &target, &descriptor, &metadata, events)?;
    if let Some(s) = &scripts {
        s.before_call_start(&mut metadata).await?;
    }
    let call = grpc::start_call(connector, &target, &pool, &method, metadata, opts).await.map_err(|e| format!("{e:#}"))?;
    if let Some(s) = &scripts {
        s.call_started();
    }
    Ok((call, r.vars, scripts))
}

type GrpcHandle = (CallSender, Value, Option<Arc<GrpcScripts>>);

fn grpc_sender(id: &str) -> Result<GrpcHandle, String> {
    match streams().get(id).map(|e| &e.handle) {
        Some(Handle::Grpc { sender, vars, scripts }) => Ok((sender.clone(), vars.clone(), scripts.clone())),
        _ => Err("调用已结束".into()),
    }
}

/// What a send actually put on the wire: the message after `{{var}}` substitution (base64 for
/// binary WebSocket frames) and its size in bytes, so the message log shows the filled-in values.
#[derive(Serialize)]
pub struct Sent {
    pub text: String,
    pub size: usize,
}

/// Sends a message; with hooks, Before Message Send runs first (on the message as it will go out)
/// and the message is recorded for `bru.grpc.request.messages` once it went out.
#[tauri::command]
pub async fn api_grpc_send(id: String, message: String) -> Result<Sent, String> {
    let (sender, vars, scripts) = grpc_sender(&id)?;
    let Some(scripts) = scripts else {
        let text = Interpolator::from_value(vars).interpolate_json(&message);
        let size = sender.send(&text).await.map_err(|e| format!("{e:#}"))?;
        return Ok(Sent { text, size });
    };
    let text = Interpolator::from_value(scripts.vars()).interpolate_json(&message);
    let parsed = grpc::message_from_json(sender.method().input(), &text).map_err(|e| format!("{e:#}"))?;
    let data = serde_json::from_str(if text.trim().is_empty() { "{}" } else { &text }).unwrap_or_else(|_| Value::String(text.clone()));
    let seen = scripts.before_message_send(data).await;
    let size = sender.send_message(&parsed).await.map_err(|e| format!("{e:#}"))?;
    scripts.sent(seen).await;
    Ok(Sent { text, size })
}

#[tauri::command]
pub fn api_grpc_end(id: String) -> Result<(), String> {
    let (sender, ..) = grpc_sender(&id)?;
    sender.close_send();
    Ok(())
}

#[tauri::command]
pub fn api_grpc_cancel(id: String) {
    if let Ok((sender, _, scripts)) = grpc_sender(&id) {
        sender.cancel();
        if let Some(s) = scripts {
            s.cancel_call();
        }
    }
}

// ---- WebSocket ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WsStarted {
    pub id: String,
    pub info: ws::WsConnectInfo,
}

#[tauri::command]
pub async fn api_ws_connect(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, args: StreamArgs, events: Channel<Value>) -> Result<WsStarted, String> {
    let (conn, vars) = cancellable(&ctx, &instance_id, &args, ws_open(&app, &ctx, &instance_id, &args)).await?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let ws::WsConnection { info, sender, events: incoming } = conn;
    streams().insert(id.clone(), Entry { instance_id, handle: Handle::Ws { sender, vars } });
    let done_id = id.clone();
    tauri::async_runtime::spawn(async move {
        // Batched, with flow control (`flow.rs`): messages may be skipped, the close always goes.
        let size = |ev: &ws::WsEvent| match ev {
            ws::WsEvent::Message { size, .. } => Some(*size as u64),
            _ => None,
        };
        let last = |ev: &ws::WsEvent| matches!(ev, ws::WsEvent::Closed { .. });
        super::flow::forward(&done_id, incoming, events, size, last).await;
        streams().remove(&done_id);
    });
    Ok(WsStarted { id, info })
}

/// Resolves the request and completes the handshake: the connection and the variables later
/// messages use.
async fn ws_open(app: &AppHandle, ctx: &AppContext, instance_id: &str, args: &StreamArgs) -> Result<(ws::WsConnection, Value), String> {
    let r = resolve(app, ctx, instance_id, args, "websocket").await?;
    let url = r.block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let parsed = ws::normalize_url(&url).map_err(|e| format!("{e:#}"))?;
    let host = parsed.host_str().unwrap_or("").to_string();
    let tls = tls_options(ctx, &r, &host, args.environment.as_deref())?;
    let ms = |k: &str| r.settings.get(k).and_then(Value::as_u64).filter(|t| *t > 0).map(Duration::from_millis);
    let mut headers = r.headers.clone();
    // Sec-WebSocket-Protocol from the headers table becomes the offered subprotocols.
    let mut subprotocols = Vec::new();
    headers.retain(|(k, v)| {
        if k.eq_ignore_ascii_case("sec-websocket-protocol") {
            subprotocols.extend(v.split(',').map(|p| p.trim().to_string()).filter(|p| !p.is_empty()));
            false
        } else {
            true
        }
    });
    let mut identities = Vec::new();
    if let Some(id) = tls.identity.clone() {
        identities.push(nexterm_api::http::DomainIdentity { domain: host.clone(), identity: id });
    }
    let opts = WsOptions { headers, subprotocols, insecure: tls.insecure, roots: tls.roots, identities, timeout: ms("timeout").or(Some(Duration::from_secs(30))), keepalive: ms("keepAliveInterval") };
    let connector = request_connector(app, ctx, instance_id, &r).await?;
    let conn = ws::connect(connector, parsed.as_str(), opts).await.map_err(|e| format!("{e:#}"))?;
    Ok((conn, r.vars))
}

fn ws_sender(id: &str) -> Result<(WsSender, Value), String> {
    match streams().get(id).map(|e| &e.handle) {
        Some(Handle::Ws { sender, vars }) => Ok((sender.clone(), vars.clone())),
        _ => Err("连接已关闭".into()),
    }
}

/// `kind`: text, json, xml (interpolated as text, JSON-escaping dynamic values for json) or
/// binary (`data` is base64).
#[tauri::command]
pub fn api_ws_send(id: String, kind: String, data: String) -> Result<Sent, String> {
    use base64::Engine;
    let (sender, vars) = ws_sender(&id)?;
    let mut interp = Interpolator::from_value(vars);
    let text = match kind.as_str() {
        "binary" => {
            let text = data.trim().to_string();
            let bytes = base64::engine::general_purpose::STANDARD.decode(&text).map_err(|_| "二进制消息不是合法的 base64".to_string())?;
            let size = bytes.len();
            sender.send_binary(bytes).map_err(|e| format!("{e:#}"))?;
            return Ok(Sent { text, size });
        }
        "json" => interp.interpolate_json(&data),
        _ => interp.interpolate(&data),
    };
    sender.send_text(&text).map_err(|e| format!("{e:#}"))?;
    Ok(Sent { size: text.len(), text })
}

#[tauri::command]
pub fn api_ws_ping(id: String) -> Result<(), String> {
    let (sender, _) = ws_sender(&id)?;
    sender.ping().map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn api_ws_close(id: String, code: Option<u16>, reason: Option<String>) {
    if let Ok((sender, _)) = ws_sender(&id) {
        sender.close(code.unwrap_or(1000), reason.as_deref().unwrap_or(""));
    }
}

// ---- temporary forwards ("在浏览器中打开"：经窗格的路由转发到本机) ----

struct Forward {
    instance_id: String,
    target: String,
    port: u16,
    /// The SSH session / pane the route goes through (the forward shows in that pane's port
    /// forward panel too).
    ssh: super::RouteSsh,
    /// The accept loop; the connections it accepted are its own tasks and end with it.
    task: tauri::async_runtime::JoinHandle<()>,
}

static FORWARDS: LazyLock<Mutex<HashMap<String, Forward>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn forwards() -> std::sync::MutexGuard<'static, HashMap<String, Forward>> {
    FORWARDS.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardInfo {
    pub id: String,
    /// `host:port` reached through the route.
    pub target: String,
    pub local_port: u16,
    /// The URL with its host replaced by the local port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_url: Option<String>,
    /// The API pane it belongs to (in an SSH pane's list).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    /// That pane's session label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Accepts on `listener` and connects each client to `host:port` through `connector`. The
/// connections live in a `JoinSet` owned by this future: aborting it (stopping the forward,
/// closing the pane) ends them too, not only the accept loop.
async fn serve_forward(listener: tokio::net::TcpListener, connector: Arc<dyn nexterm_api::net::Connector>, host: String, port: u16) {
    let mut conns = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((mut sock, _)) = accepted else { break };
                let connector = Arc::clone(&connector);
                let host = host.clone();
                conns.spawn(async move {
                    if let Ok(d) = connector.dial(&host, port).await {
                        let mut remote = d.stream;
                        let _ = sock.set_nodelay(true);
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut remote).await;
                    }
                });
            }
            // Reap finished connections so the set does not grow.
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
        }
    }
}

/// Forwards 127.0.0.1:<random port> to the URL's host and port through the pane's route
/// (the browser then opens `local_url`). Stopped with the pane or `api_forward_stop`. With
/// `request` (the request "open in browser" was chosen for), its own proxy setting is taken too,
/// so the browser reaches the server the way the request does.
#[tauri::command]
pub async fn api_forward_start(app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, url: String, request: Option<super::commands::SendArgs>) -> Result<ForwardInfo, String> {
    let parsed = url::Url::parse(url.trim()).map_err(|e| format!("地址无效：{e}"))?;
    let host = parsed.host_str().ok_or("地址缺少主机名")?.trim_start_matches('[').trim_end_matches(']').to_string();
    let port = parsed.port_or_known_default().ok_or("地址缺少端口")?;
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app });
    let connector = match request.filter(|r| !r.path.is_empty()) {
        Some(r) => {
            let s = ctx.apis.by_root(&r.root).map_err(|e| format!("{e:#}"))?;
            let item_ctx = nexterm_api::run::item_context(&s.collection, &r.path, r.item.clone()).map_err(|e| format!("{e:#}"))?;
            let (base, _) = base_scopes(&s, r.environment.as_deref());
            let scopes = nexterm_api::prepare::scopes(&item_ctx, &base);
            let own = super::proxy::own_settings(&s, &r.path, r.request_settings.as_ref());
            super::proxy::request_connector(&ctx.apis, &instance_id, sink, &s, &own, &scopes).await.map_err(|e| format!("{e:#}"))?
        }
        None => ctx.apis.connector(&instance_id, sink).await.map_err(|e| format!("无法建立网络路由：{e:#}"))?,
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| format!("无法监听本地端口：{e}"))?;
    let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let task = tauri::async_runtime::spawn(serve_forward(listener, connector, host.clone(), port));
    let id = uuid::Uuid::new_v4().simple().to_string();
    let target = format!("{host}:{port}");
    let mut local = parsed.clone();
    let _ = local.set_host(Some("127.0.0.1"));
    let _ = local.set_port(Some(local_port));
    let ssh = ctx.apis.route_ssh(&instance_id);
    forwards().insert(id.clone(), Forward { instance_id, target: target.clone(), port: local_port, ssh, task });
    Ok(ForwardInfo { id, target, local_port, local_url: Some(local.to_string()), pane_id: None, source: None })
}

#[tauri::command]
pub fn api_forward_list(instance_id: String) -> Vec<ForwardInfo> {
    forwards()
        .iter()
        .filter(|(_, f)| f.instance_id == instance_id)
        .map(|(id, f)| ForwardInfo { id: id.clone(), target: f.target.clone(), local_port: f.port, local_url: None, pane_id: None, source: None })
        .collect()
}

/// The forwards of API panes whose route goes through the SSH pane `instance_id` (or its saved
/// session `session_id`), for that pane's port forward panel.
#[tauri::command]
pub fn api_forward_list_ssh(ctx: State<'_, AppContext>, instance_id: String, session_id: Option<String>) -> Vec<ForwardInfo> {
    let session_id = session_id.filter(|s| !s.trim().is_empty());
    let mut list: Vec<ForwardInfo> = forwards()
        .iter()
        .filter(|(_, f)| f.ssh.pane.as_deref() == Some(instance_id.as_str()) || (session_id.is_some() && f.ssh.session == session_id))
        .map(|(id, f)| ForwardInfo {
            id: id.clone(),
            target: f.target.clone(),
            local_port: f.port,
            local_url: None,
            pane_id: Some(f.instance_id.clone()),
            source: None,
        })
        .collect();
    for f in &mut list {
        f.source = f.pane_id.as_deref().and_then(|p| ctx.apis.pane_session(p)).map(|s| s.label);
    }
    list.sort_by_key(|f| f.local_port);
    list
}

#[tauri::command]
pub fn api_forward_stop(id: String) {
    if let Some(f) = forwards().remove(&id) {
        f.task.abort();
    }
}

fn stop_pane_forwards(instance_id: &str) {
    let mut map = forwards();
    let ids: Vec<String> = map.iter().filter(|(_, f)| f.instance_id == instance_id).map(|(k, _)| k.clone()).collect();
    for id in ids {
        if let Some(f) = map.remove(&id) {
            f.task.abort();
        }
    }
}

#[cfg(test)]
mod forward_tests {
    use super::*;
    use nexterm_api::net::{Connector, DirectConnector};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Stopping a forward ends the connections it already made, not only new ones.
    #[tokio::test]
    async fn stopping_a_forward_closes_its_open_connections() {
        // An echo server standing in for the remote service.
        let server = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let server_port = server.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = server.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 || s.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let local = listener.local_addr().unwrap().port();
        let connector: Arc<dyn Connector> = Arc::new(DirectConnector::default());
        let task = tokio::spawn(serve_forward(listener, connector, "127.0.0.1".into(), server_port));

        let mut client = tokio::net::TcpStream::connect(("127.0.0.1", local)).await.unwrap();
        client.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        client.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"ping");

        task.abort();
        let _ = task.await;
        // The established connection is closed: reading ends (EOF or reset) instead of hanging.
        let read = tokio::time::timeout(Duration::from_secs(5), client.read(&mut buf)).await.expect("the connection stayed open");
        assert!(matches!(read, Ok(0) | Err(_)));
    }
}
