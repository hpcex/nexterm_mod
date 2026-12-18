//! Hooks of gRPC calls (Bruno's gRPC scripting, beta; the engine is `nexterm_api::script`'s
//! `run_grpc_hook`): the request's Before Call Start, Before Message Send, After Message Receive
//! and After Call End scripts. They run only when the collection is trusted (`trust.rs`, the same
//! rule as HTTP scripts) and the request has any.
//!
//! One hook runs at a time per call, in the order things happen. Each run's variable changes are
//! kept like an HTTP send's (`CollectionState::apply_changes`) and fill in the messages sent after
//! it. Results go to the pane as `{ type: "script", hook, tests, logs, error }` events on the
//! call's channel, after the event the hook ran for. A cancelled call stops the hook running for a
//! message (After Call End still runs); a closed pane stops every hook.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use nexterm_api::grpc::{self, GrpcStatus, GrpcTarget, MethodDescriptor};
use nexterm_api::http::ClientConfig;
use nexterm_api::net::Connector;
use nexterm_api::script::{self, GrpcCallEnd, GrpcHook, GrpcScriptContext, GrpcScriptMessage, ScriptEnv, ScriptHooks, ScriptOrigin, ScriptOutcome};
use nexterm_api::vars::Scopes;
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;

use super::commands::{base_scopes, tls_setup};
use super::streams::StreamArgs;
use super::CollectionState;

/// Messages kept per direction for `request.messages` / `response.messages` (a long stream keeps
/// the first ones).
const MAX_KEPT: usize = 10_000;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct Running {
    ctx: GrpcScriptContext,
    scopes: Scopes,
}

pub struct GrpcScripts {
    state: Arc<CollectionState>,
    environment: Option<String>,
    /// Code of each hook, in `GrpcHook::ALL` order (empty: none).
    blocks: Vec<Vec<(ScriptOrigin, String)>>,
    env: ScriptEnv,
    hooks: ScriptHooks,
    running: tokio::sync::Mutex<Running>,
    /// All variables, for `{{var}}` in messages sent later.
    vars: Mutex<Value>,
    started: Mutex<Option<Instant>>,
    /// The call was cancelled (or the pane closed): stops hooks running for messages.
    call_cancel: CancellationToken,
    /// The pane closed: stops After Call End too, and requests scripts send.
    pane_cancel: CancellationToken,
    events: Channel<Value>,
}

/// `host:port` of the target (`bru.grpc.request.url`).
fn host_port(target: &GrpcTarget) -> String {
    if target.host.contains(':') {
        format!("[{}]:{}", target.host, target.port)
    } else {
        format!("{}:{}", target.host, target.port)
    }
}

impl GrpcScripts {
    /// The hooks of the request being started, or `None` when there are none or the collection is
    /// not trusted. `metadata` is the call's metadata as resolved (defaults, auth).
    pub fn prepare(
        state: &Arc<CollectionState>,
        args: &StreamArgs,
        connector: Arc<dyn Connector>,
        target: &GrpcTarget,
        method: &MethodDescriptor,
        metadata: &[(String, String)],
        events: &Channel<Value>,
    ) -> Result<Option<Arc<GrpcScripts>>, String> {
        if !super::trust::trusted(&state.key) {
            return Ok(None);
        }
        let item_ctx = nexterm_api::run::item_context(&state.collection, &args.path, args.item.clone()).map_err(|e| format!("{e:#}"))?;
        let blocks: Vec<_> = GrpcHook::ALL.iter().map(|h| script::grpc_blocks(&item_ctx.item, &args.path, *h)).collect();
        if blocks.iter().all(Vec::is_empty) {
            return Ok(None);
        }
        let environment = args.environment.clone().filter(|e| !e.is_empty());
        let (base, chain) = base_scopes(state, environment.as_deref());
        let scopes = nexterm_api::prepare::scopes(&item_ctx, &base);
        // `bru.sendRequest` goes the pane's route with the collection's certificates and cookies.
        let pane_cancel = CancellationToken::new();
        let mut client = ClientConfig::new(connector);
        client.cookies = Some(Arc::clone(&state.cookies));
        client.cancel = pane_cancel.clone();
        tls_setup(state, &chain, &scopes, &mut client).map_err(|e| format!("{e:#}"))?;
        let hooks = ScriptHooks { send_request: Some(nexterm_api::run::send_hook(&client)), ..Default::default() };
        let item = &item_ctx.item;
        let env = ScriptEnv {
            env_name: environment.clone(),
            collection_name: state.collection.snapshot().map(|s| s.name).unwrap_or_default(),
            collection_dir: Some(item_ctx.collection_dir.clone()),
            request_name: item.pointer("/info/name").and_then(Value::as_str).unwrap_or("").to_string(),
            request_tags: item.pointer("/info/tags").and_then(Value::as_array).map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default(),
            // Hooks run only for trusted collections (checked above).
            trusted: true,
            ..Default::default()
        };
        let auth = nexterm_api::prepare::effective_auth(&item_ctx, item.pointer("/grpc/auth"));
        let auth_mode = match auth.get("type").and_then(Value::as_str) {
            None | Some("none") | Some("inherit") => "none",
            Some(t) => t,
        };
        let ctx = GrpcScriptContext {
            url: host_port(target),
            method: format!("/{}/{}", method.parent_service().full_name(), method.name()),
            method_type: script::grpc_method_type(method.is_client_streaming(), method.is_server_streaming()).into(),
            auth_mode: auth_mode.into(),
            proto_path: item.pointer("/grpc/protoFilePath").and_then(Value::as_str).filter(|p| !p.trim().is_empty()).map(str::to_string),
            metadata: metadata.to_vec(),
            ..Default::default()
        };
        Ok(Some(Arc::new(GrpcScripts {
            state: Arc::clone(state),
            environment,
            blocks,
            env,
            hooks,
            vars: Mutex::new(scopes.combined()),
            running: tokio::sync::Mutex::new(Running { ctx, scopes }),
            started: Mutex::new(None),
            call_cancel: pane_cancel.child_token(),
            pane_cancel,
            events: events.clone(),
        })))
    }

    fn blocks(&self, hook: GrpcHook) -> &[(ScriptOrigin, String)] {
        let i = GrpcHook::ALL.iter().position(|h| *h == hook).unwrap_or(0);
        &self.blocks[i]
    }

    /// Runs `hook` when the request has it: variable changes kept, results sent to the pane.
    async fn run(&self, hook: GrpcHook, message: Option<&GrpcScriptMessage>, cancel: &CancellationToken, r: &mut Running) -> Option<ScriptOutcome> {
        let blocks = self.blocks(hook);
        // Messages still arriving after a cancel get no hooks.
        if blocks.is_empty() || cancel.is_cancelled() {
            return None;
        }
        let mut env = self.env.clone();
        env.scopes = r.scopes.clone();
        env.cancel = cancel.child_token();
        let out = script::run_grpc_hook(hook, blocks, &mut r.ctx, message, &env, &self.hooks).await;
        if !out.changes.is_empty() {
            out.changes.apply_to(&mut r.scopes);
            *lock(&self.vars) = r.scopes.combined();
            self.state.apply_changes(self.environment.as_deref(), &out.changes);
        }
        self.emit(hook, &out);
        Some(out)
    }

    fn emit(&self, hook: GrpcHook, out: &ScriptOutcome) {
        if out.tests.is_empty() && out.logs.is_empty() && out.error.is_none() {
            return;
        }
        let logs: Vec<Value> = out.logs.iter().map(|l| json!({ "level": l.level, "text": l.text, "phase": hook.name() })).collect();
        let _ = self.events.send(json!({
            "type": "script",
            "hook": hook.name(),
            "tests": out.tests,
            "logs": logs,
            "error": out.error.as_ref().map(|e| e.to_string()),
        }));
    }

    /// Before Call Start, on the metadata the call is about to use (it may change it). A failing
    /// script stops the call, like a failing pre-request script stops an HTTP request.
    pub async fn before_call_start(&self, metadata: &mut Vec<(String, String)>) -> Result<(), String> {
        let mut r = self.running.lock().await;
        r.ctx.metadata = metadata.clone();
        let out = self.run(GrpcHook::BeforeCallStart, None, &self.call_cancel, &mut r).await;
        metadata.clone_from(&r.ctx.metadata);
        match out.and_then(|o| o.error) {
            Some(e) => Err(format!("调用开始前脚本出错：{e}")),
            None => Ok(()),
        }
    }

    /// The call was started (its duration counts from here).
    pub fn call_started(&self) {
        *lock(&self.started) = Some(Instant::now());
    }

    /// Before Message Send for a message about to go out (`data`: its JSON). Returns the message
    /// as scripts see it, for [`Self::sent`] once it went out. A failing script does not stop it.
    pub async fn before_message_send(&self, data: Value) -> GrpcScriptMessage {
        let message = GrpcScriptMessage::now(data);
        let mut r = self.running.lock().await;
        self.run(GrpcHook::BeforeMessageSend, Some(&message), &self.call_cancel, &mut r).await;
        message
    }

    pub async fn sent(&self, message: GrpcScriptMessage) {
        let mut r = self.running.lock().await;
        if r.ctx.sent.len() < MAX_KEPT {
            r.ctx.sent.push(message);
        }
    }

    /// The server's initial metadata arrived.
    pub async fn headers(&self, metadata: Vec<(String, String)>) {
        self.running.lock().await.ctx.response_metadata = metadata;
    }

    /// After Message Receive for a message from the server (`data`: its JSON).
    pub async fn after_message_receive(&self, data: Value) {
        let message = GrpcScriptMessage::now(data);
        let mut r = self.running.lock().await;
        // Only After Call End lists the received messages.
        if !self.blocks(GrpcHook::AfterCallEnd).is_empty() && r.ctx.received.len() < MAX_KEPT {
            r.ctx.received.push(message.clone());
        }
        self.run(GrpcHook::AfterMessageReceive, Some(&message), &self.call_cancel, &mut r).await;
    }

    /// After Call End, once the call ended with a status, failed or was cancelled.
    pub async fn after_call_end(&self, status_code: i32, trailers: Vec<(String, String)>) {
        let duration_ms = lock(&self.started).map(|s| s.elapsed().as_secs_f64() * 1000.0).unwrap_or(0.0);
        let mut r = self.running.lock().await;
        r.ctx.end = Some(GrpcCallEnd { status_code, status_text: grpc::status_name(status_code).into(), trailers, duration_ms });
        if self.run(GrpcHook::AfterCallEnd, None, &self.pane_cancel, &mut r).await.is_some() {
            self.state.save_cookies();
        }
    }

    /// The variables messages are filled in with (changed by the hooks that ran so far).
    pub fn vars(&self) -> Value {
        lock(&self.vars).clone()
    }

    /// The user cancelled the call.
    pub fn cancel_call(&self) {
        self.call_cancel.cancel();
    }

    /// The pane closed.
    pub fn close(&self) {
        self.pane_cancel.cancel();
    }
}

/// Status code and trailers (`grpc-status` / `grpc-message` first, as strings) of a call that
/// ended with a status.
pub fn status_end(st: &GrpcStatus) -> (i32, Vec<(String, String)>) {
    let mut trailers = vec![("grpc-status".to_string(), st.code.to_string())];
    if !st.message.is_empty() {
        trailers.push(("grpc-message".into(), st.message.clone()));
    }
    trailers.extend(st.metadata.iter().cloned());
    (st.code, trailers)
}

/// Status code of a call that failed without a status: a reply that could not be read is
/// INTERNAL (as grpc-js reports it), anything else (connection, TLS, protocol) UNAVAILABLE.
pub fn error_code(message: &str) -> i32 {
    if message.starts_with("无法解析服务器返回的") {
        grpc::status::INTERNAL
    } else {
        grpc::status::UNAVAILABLE
    }
}
