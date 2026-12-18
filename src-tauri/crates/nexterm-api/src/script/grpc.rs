//! gRPC hooks, Bruno's gRPC scripting (beta): four request-level hooks stored in the request's
//! `runtime.scripts` as `grpc:before-call-start`, `grpc:before-message-send`,
//! `grpc:after-message-receive` and `grpc:after-call-end` (`script:grpc:*` in `.bru`). Scripts
//! use `bru.grpc.request` / `bru.grpc.response` instead of `req` / `res`; variables,
//! `bru.sendRequest`, `bru.sleep`, `bru.interpolate`, the OAuth 2 helpers and `console` work as
//! in HTTP scripts, `bru.cookies` and `bru.runner` are not there, and `test()` only works after a
//! message arrived and after the call ended. No collection / folder hooks, not in the runner.
//!
//! | hook | runs | sees |
//! |---|---|---|
//! | Before Call Start | once, before the call is started | request info and metadata (writable: the call uses what it holds afterwards) |
//! | Before Message Send | before each message sent | the outgoing `request.message` |
//! | After Message Receive | after each message received | `response.message`, the server's initial metadata; tests |
//! | After Call End | once, when the call ended, failed or was cancelled | received messages, metadata, trailers, status, duration; tests |
//!
//! `request.messages` are the messages sent so far (after interpolation); every message is
//! `{ data, timestamp }` with the parsed payload and Unix milliseconds.

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{convert, engine, has_code, job, ScriptEnv, ScriptHooks, ScriptOrigin, ScriptOutcome};
use crate::model::runtime_of;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GrpcHook {
    BeforeCallStart,
    BeforeMessageSend,
    AfterMessageReceive,
    AfterCallEnd,
}

impl GrpcHook {
    pub const ALL: [GrpcHook; 4] = [GrpcHook::BeforeCallStart, GrpcHook::BeforeMessageSend, GrpcHook::AfterMessageReceive, GrpcHook::AfterCallEnd];

    /// The OpenCollection script `type`.
    pub fn kind(self) -> &'static str {
        match self {
            GrpcHook::BeforeCallStart => "grpc:before-call-start",
            GrpcHook::BeforeMessageSend => "grpc:before-message-send",
            GrpcHook::AfterMessageReceive => "grpc:after-message-receive",
            GrpcHook::AfterCallEnd => "grpc:after-call-end",
        }
    }

    /// The `type` without `grpc:` (what events and logs are labelled with).
    pub fn name(self) -> &'static str {
        &self.kind()[5..]
    }

    pub fn from_kind(kind: &str) -> Option<GrpcHook> {
        GrpcHook::ALL.into_iter().find(|h| h.kind() == kind)
    }

    /// `test()` works in this hook.
    pub fn allows_tests(self) -> bool {
        matches!(self, GrpcHook::AfterMessageReceive | GrpcHook::AfterCallEnd)
    }
}

/// `bru.grpc.request.methodType`, in Bruno's words.
pub fn grpc_method_type(client_streaming: bool, server_streaming: bool) -> &'static str {
    match (client_streaming, server_streaming) {
        (false, false) => "unary",
        (true, false) => "client-streaming",
        (false, true) => "server-streaming",
        (true, true) => "bidi",
    }
}

/// A message as scripts see it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GrpcScriptMessage {
    /// The payload as JSON.
    pub data: Value,
    /// Unix milliseconds: when it arrived, or when Before Message Send ran for it.
    pub timestamp: i64,
}

impl GrpcScriptMessage {
    pub fn now(data: Value) -> Self {
        GrpcScriptMessage { data, timestamp: chrono::Utc::now().timestamp_millis() }
    }
}

/// How the call ended, for After Call End.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GrpcCallEnd {
    /// `0` is OK.
    pub status_code: i32,
    /// The status name: `OK`, `UNAVAILABLE` ...
    pub status_text: String,
    /// Trailing metadata, `grpc-status` and `grpc-message` included.
    pub trailers: Vec<(String, String)>,
    pub duration_ms: f64,
}

/// What the hooks of one call see. The caller keeps it up to date as the call goes on.
#[derive(Debug, Clone, Default)]
pub struct GrpcScriptContext {
    /// `host:port`.
    pub url: String,
    /// `/package.Service/Method`.
    pub method: String,
    /// See [`grpc_method_type`].
    pub method_type: String,
    /// `none` when the request has no auth.
    pub auth_mode: String,
    pub proto_path: Option<String>,
    /// Request metadata (`-bin` values base64). Before Call Start may change it: the run writes
    /// back what the script left.
    pub metadata: Vec<(String, String)>,
    /// Messages sent so far.
    pub sent: Vec<GrpcScriptMessage>,
    /// The server's initial metadata (empty until it arrived).
    pub response_metadata: Vec<(String, String)>,
    /// Messages received so far.
    pub received: Vec<GrpcScriptMessage>,
    /// Set for After Call End.
    pub end: Option<GrpcCallEnd>,
}

/// The code of a hook in a request file: the last script of its type, as one block (blank code:
/// none).
pub fn grpc_blocks(item: &Value, request_path: &str, hook: GrpcHook) -> Vec<(ScriptOrigin, String)> {
    let scripts = runtime_of(item).scripts;
    match scripts.iter().rev().find(|s| s.kind == hook.kind()) {
        Some(s) if !s.code.trim().is_empty() => vec![(ScriptOrigin::request(request_path.replace('\\', "/")), s.code.clone())],
        _ => Vec::new(),
    }
}

fn pairs(list: &[(String, String)]) -> Value {
    Value::Array(list.iter().map(|(k, v)| json!([k, v])).collect())
}

fn init_json(hook: GrpcHook, ctx: &GrpcScriptContext, message: Option<&GrpcScriptMessage>, env: &ScriptEnv) -> Value {
    let mut init = convert::init_json(hook.kind(), env, None, None, &[]);
    let mut request = json!({
        "url": ctx.url,
        "method": ctx.method,
        "methodType": ctx.method_type,
        "authMode": if ctx.auth_mode.is_empty() { "none" } else { ctx.auth_mode.as_str() },
        "protoPath": ctx.proto_path,
        "name": env.request_name,
        "metadata": pairs(&ctx.metadata),
        "messages": ctx.sent,
    });
    if hook == GrpcHook::BeforeMessageSend {
        request["message"] = json!(message);
    }
    let response = match hook {
        GrpcHook::AfterMessageReceive => Some(json!({ "message": message, "metadata": pairs(&ctx.response_metadata) })),
        GrpcHook::AfterCallEnd => {
            let end = ctx.end.as_ref();
            Some(json!({
                "messages": ctx.received,
                "metadata": pairs(&ctx.response_metadata),
                "trailers": pairs(end.map(|e| e.trailers.as_slice()).unwrap_or(&[])),
                "statusCode": end.map(|e| e.status_code),
                "statusText": end.map(|e| e.status_text.as_str()),
                "duration": end.map(|e| e.duration_ms),
            }))
        }
        _ => None,
    };
    init["grpc"] = json!({ "request": request, "response": response });
    init
}

/// Runs one hook of a call. `message` is the outgoing message for Before Message Send and the
/// received one for After Message Receive (the caller adds them to `ctx.sent` / `ctx.received`
/// itself). After Before Call Start `ctx.metadata` holds the metadata the script left, also when
/// it failed part way (the caller should not start the call then, like a failing pre-request
/// script stops an HTTP request).
pub async fn run_grpc_hook(
    hook: GrpcHook,
    blocks: &[(ScriptOrigin, String)],
    ctx: &mut GrpcScriptContext,
    message: Option<&GrpcScriptMessage>,
    env: &ScriptEnv,
    hooks: &ScriptHooks,
) -> ScriptOutcome {
    if !has_code(blocks) {
        return ScriptOutcome::default();
    }
    let started = Instant::now();
    let init = init_json(hook, ctx, message, env);
    let mut job = job(engine::Phase::Script, init, env, hooks);
    job.script = engine::combine(blocks, env.collection_dir.as_deref());
    let out = engine::run(job).await;
    let (outcome, state) = convert::outcome(out, env, started);
    if hook == GrpcHook::BeforeCallStart {
        if let Some(list) = state.as_ref().and_then(|s| s.get("grpcMetadata")).and_then(Value::as_array) {
            ctx.metadata = list
                .iter()
                .filter_map(|p| Some((p.get(0)?.as_str()?.to_string(), p.get(1)?.as_str()?.to_string())))
                .collect();
        }
    }
    outcome
}
