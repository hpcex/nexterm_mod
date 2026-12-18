//! Requests that stay open — WebSocket, gRPC, GraphQL subscriptions and server-sent events — run
//! to an end, for the collection runner, the MCP tools and the command line: connect through the
//! client's connector, send the saved messages, receive until the stream ends, enough messages
//! arrived or the time is up, then run the assertions (and a gRPC request's hooks). The panes
//! keep such requests open instead (`src-tauri/src/api/streams.rs`).
//!
//! What assertions and scripts see as the response:
//!
//! | kind | `res.status` | `res.body` |
//! |---|---|---|
//! | WebSocket | the handshake's (101) | the messages received: parsed JSON when they are JSON, else text; binary as base64 |
//! | GraphQL subscription | 101 | the `next` payloads (`{ data, errors? }`); a protocol `error` as `{ errors }` |
//! | server-sent events | the response's | the events, `{ event, data, id? }` |
//! | gRPC | the status code (0 = OK) | unary and client streaming: the reply; server and bidi streaming: the replies |
//!
//! [`StreamLimits`]: how many messages to receive (by default gRPC until the call ends, WebSocket
//! as many as it sent but at least one, SSE and subscriptions one) and how long a stream may stay
//! open (10 s). Ending because of a limit is not an error; a gRPC call stopped early ends with
//! CANCELLED (OK when the server had already finished), like a call the user cancels in the pane.
//! WebSocket requests run no scripts (Bruno has none for them); a gRPC request's hooks run when
//! scripts are enabled (`script::run_grpc_hook`), as in the pane (`grpc_scripts.rs`).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use crate::auth::{self, AuthContext};
use crate::grpc::{self, CallEvent, CallOptions, DescriptorPool, GrpcStatus, GrpcTarget};
use crate::http::{ChallengeAuth, ClientConfig, HttpResponse, OutgoingRequest, RequestBody, ResponseBody};
use crate::net::TlsOptions;
use crate::prepare::{self, BodyView, ItemContext, NameValue, RequestView};
use crate::run::{log_views, summary_of, test_views, AuthHooks, LogView, RunInput, RunOutput, TestView};
use crate::script::{self, GrpcCallEnd, GrpcHook, GrpcScriptContext, GrpcScriptMessage, ScriptEnv, ScriptError, ScriptHooks, ScriptOrigin};
use crate::sse::{is_event_stream, SseParser};
use crate::vars::{Interpolator, Scopes};
use crate::ws::{self, WsEvent, WsOptions};

/// When a stream ends (see the module docs for the defaults).
#[derive(Debug, Clone)]
pub struct StreamLimits {
    /// Messages to receive; `None`: the kind's default.
    pub max_messages: Option<usize>,
    /// The longest a stream stays open once it is up.
    pub max_duration: Duration,
}

pub const DEFAULT_STREAM_MS: u64 = 10_000;

impl Default for StreamLimits {
    fn default() -> Self {
        Self { max_messages: None, max_duration: Duration::from_millis(DEFAULT_STREAM_MS) }
    }
}

impl StreamLimits {
    /// Messages to receive for `kind`; `sent` is how many messages went out. `None`: no count.
    pub fn count_for(&self, kind: StreamKind, sent: usize) -> Option<usize> {
        match (self.max_messages, kind) {
            (Some(n), _) => Some(n.max(1)),
            (None, StreamKind::Grpc) => None,
            (None, StreamKind::Websocket) => Some(sent.max(1)),
            (None, _) => Some(1),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StreamKind {
    Websocket,
    Grpc,
    Sse,
    Subscription,
}

/// A message to send instead of the saved ones. `kind`: WebSocket `text` / `json` / `xml` /
/// `binary` (`data` is base64); gRPC messages are JSON whatever the kind.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct OutMessage {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub data: String,
}

/// A message that arrived.
#[derive(Debug, Clone, Serialize)]
pub struct StreamMessage {
    /// Unix milliseconds.
    pub at: i64,
    /// WebSocket `text` / `binary`, an event name (SSE), `next` / `error` (subscriptions),
    /// `message` (gRPC).
    pub kind: String,
    pub data: Value,
    pub size: usize,
}

/// What happened on a stream.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInfo {
    pub kind: StreamKind,
    /// The messages sent, after `{{variable}}` substitution (binary as base64).
    pub sent: Vec<String>,
    pub received: Vec<StreamMessage>,
    /// `count` (enough messages), `time` (time limit), `closed` (the server ended it, a gRPC call
    /// ended with its status), `complete` (subscription completed), `error`, `cancelled`.
    pub ended: String,
}

/// What a request runs as: `http`, `graphql`, `grpc` or `websocket` (`info.type`, else the block
/// the file has).
pub fn item_kind(item: &Value) -> &'static str {
    match item.pointer("/info/type").and_then(Value::as_str) {
        Some("grpc") => "grpc",
        Some("websocket") => "websocket",
        Some("graphql") => "graphql",
        Some("http") => "http",
        _ if item.get("grpc").is_some() => "grpc",
        _ if item.get("websocket").is_some() => "websocket",
        _ if item.get("graphql").is_some() => "graphql",
        _ => "http",
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn ms_since(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

// ---------------------------------------------------------------- GraphQL operation

/// The kind of operation a GraphQL document runs (`query`, `mutation`, `subscription`):
/// `name`'s when given and present, else the first operation's (`{ ... }` is a query).
pub fn graphql_operation(document: &str, name: Option<&str>) -> Option<&'static str> {
    let mut ops: Vec<(&'static str, String)> = Vec::new();
    let chars: Vec<char> = document.chars().collect();
    let (mut i, mut depth, mut parens) = (0usize, 0i32, 0i32);
    // After `query` / `mutation` / `subscription` / `fragment` at the top: the next `{` is its body.
    let mut header: Option<Option<&'static str>> = None;
    let mut want_name = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '#' {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '"' {
            if chars[i..].starts_with(&['"', '"', '"']) {
                i += 3;
                while i < chars.len() && !chars[i..].starts_with(&['"', '"', '"']) {
                    i += if chars[i] == '\\' { 2 } else { 1 };
                }
                i += 3;
            } else {
                i += 1;
                while i < chars.len() && chars[i] != '"' && chars[i] != '\n' {
                    i += if chars[i] == '\\' { 2 } else { 1 };
                }
                i += 1;
            }
            want_name = false;
            continue;
        }
        if c == '(' {
            parens += 1;
        } else if c == ')' {
            parens -= 1;
        } else if c == '{' {
            if depth == 0 && parens == 0 {
                match header.take() {
                    None => ops.push(("query", String::new())),
                    Some(_) => {}
                }
                want_name = false;
            }
            depth += 1;
        } else if c == '}' {
            depth -= 1;
        } else if c.is_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            if depth == 0 && parens == 0 {
                if want_name {
                    if let Some(last) = ops.last_mut() {
                        last.1 = word;
                    }
                    want_name = false;
                } else if header.is_none() {
                    let kind = match word.as_str() {
                        "query" => Some("query"),
                        "mutation" => Some("mutation"),
                        "subscription" => Some("subscription"),
                        _ => None,
                    };
                    if let Some(k) = kind {
                        ops.push((k, String::new()));
                        header = Some(Some(k));
                        want_name = true;
                    } else if word == "fragment" {
                        header = Some(None);
                    }
                }
            }
            continue;
        } else if !c.is_whitespace() && c != ',' {
            want_name = false;
        }
        i += 1;
    }
    if let Some(n) = name.filter(|n| !n.is_empty()) {
        if let Some((k, _)) = ops.iter().find(|(_, op)| op == n) {
            return Some(k);
        }
    }
    ops.first().map(|(k, _)| *k)
}

// ---------------------------------------------------------------- shared

/// The request block (`grpc` / `websocket`) interpolated (messages left as written), with the
/// headers / metadata of the collection, folders and request, and what its auth adds.
struct Resolved {
    block: Value,
    headers: Vec<(String, String)>,
    settings: Value,
    unresolved: Vec<String>,
}

fn push_headers(list: Option<&Value>, interp: &mut Interpolator, headers: &mut Vec<(String, String)>) {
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
}

async fn resolve(ctx: &ItemContext, scopes: &Scopes, kind: &str, client: &ClientConfig, auth_hooks: &AuthHooks) -> Result<Resolved> {
    let mut interp = Interpolator::new(scopes);
    let raw = ctx.item.get(kind).cloned().unwrap_or(Value::Object(Map::new()));
    let mut bare = raw.clone();
    if let Some(o) = bare.as_object_mut() {
        o.remove("message");
        o.remove("auth");
    }
    let mut block = prepare::interpolate_value(&bare, &mut interp);
    if let (Some(o), Some(m)) = (block.as_object_mut(), raw.get("message")) {
        o.insert("message".into(), m.clone());
    }
    let list_key = if kind == "grpc" { "metadata" } else { "headers" };
    let mut headers = Vec::new();
    push_headers(ctx.root.pointer(&format!("/request/{list_key}")), &mut interp, &mut headers);
    for f in ctx.folders.iter().flatten() {
        push_headers(f.pointer(&format!("/request/{list_key}")), &mut interp, &mut headers);
    }
    push_headers(raw.get(list_key), &mut interp, &mut headers);
    let auth_v = prepare::effective_auth(ctx, raw.get("auth"));
    if !auth_v.is_null() {
        let auth_v = prepare::interpolate_value(&auth_v, &mut interp);
        let url = block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        let http_url = url.replacen("wss://", "https://", 1).replacen("ws://", "http://", 1).replacen("grpcs://", "https://", 1).replacen("grpc://", "http://", 1);
        let http_url = if http_url.contains("://") { http_url } else { format!("http://{http_url}") };
        let mut req = OutgoingRequest { method: "GET".into(), url: http_url, headers: headers.clone(), body: RequestBody::Empty };
        let cx = AuthContext { client, oauth2: auth_hooks.oauth2.as_ref(), interactive: auth_hooks.interactive.as_deref(), collection_dir: Some(&ctx.collection_dir) };
        auth::apply_detailed(&auth_v, &mut req, &cx).await.map_err(|e| anyhow!("认证失败：{e:#}"))?;
        headers = req.headers;
    }
    Ok(Resolved { block, headers, settings: ctx.item.get("settings").cloned().unwrap_or(Value::Null), unresolved: interp.take_unresolved() })
}

/// TLS for `host` from the client's settings.
fn tls_for(client: &ClientConfig, host: &str) -> TlsOptions {
    let identity = client
        .identities
        .iter()
        .find(|d| d.domain == "*" || d.domain.eq_ignore_ascii_case(host) || d.domain.split(':').next().is_some_and(|h| h.eq_ignore_ascii_case(host)))
        .map(|d| d.identity.clone());
    TlsOptions { insecure: client.insecure, alpn: vec![], identity, roots: client.roots.clone() }
}

fn view(method: &str, url: &str, headers: &[(String, String)], sent: &[String]) -> RequestView {
    RequestView {
        method: method.into(),
        url: url.into(),
        headers: headers.iter().map(|(k, v)| NameValue { name: k.clone(), value: v.clone() }).collect(),
        body: if sent.is_empty() { BodyView::None } else { BodyView::Text { text: sent.join("\n") } },
    }
}

/// A response for the views, the assertions and the MCP tools: `body` as JSON.
fn response(url: &str, status: u16, status_text: &str, http_version: &str, headers: Vec<(String, String)>, body: &Value, started: Instant) -> HttpResponse {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let size = bytes.len() as u64;
    HttpResponse {
        url: url.into(),
        status,
        status_text: status_text.into(),
        http_version: http_version.into(),
        headers,
        body: ResponseBody::Memory(bytes),
        body_size: size,
        wire_size: size,
        exchanges: Vec::new(),
        total_ms: ms_since(started),
        started_at: now_ms() - started.elapsed().as_millis() as i64,
        aborted: false,
    }
}

fn script_env(ctx: &ItemContext, scopes: &Scopes, input_setup: &crate::run::ScriptSetup, cancel: &CancellationToken) -> ScriptEnv {
    ScriptEnv {
        scopes: scopes.clone(),
        env_name: input_setup.env_name.clone(),
        collection_name: input_setup.collection_name.clone(),
        collection_dir: Some(ctx.collection_dir.clone()),
        request_name: ctx.item.pointer("/info/name").and_then(Value::as_str).unwrap_or("").to_string(),
        request_tags: ctx.item.pointer("/info/tags").and_then(Value::as_array).map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        execution_mode: input_setup.mode,
        cancel: cancel.clone(),
        // Scripts run only for trusted collections; untrusted ones get a read-only `bru` in
        // assertion expressions.
        trusted: input_setup.enabled,
        ..Default::default()
    }
}

/// What a stream run collected besides the response.
#[derive(Default)]
struct Extra {
    tests: Vec<TestView>,
    logs: Vec<LogView>,
    script_errors: Vec<String>,
    changes: script::VarChanges,
}

/// The assertions of the request on `resp`, then the summary.
#[allow(clippy::too_many_arguments)]
async fn finish(
    ctx: &ItemContext,
    scopes: &Scopes,
    env: &ScriptEnv,
    request: RequestView,
    unresolved: Vec<String>,
    resp: HttpResponse,
    error: Option<String>,
    extra: Extra,
    info: StreamInfo,
) -> RunOutput {
    let mut summary = summary_of(Some(request.clone()), unresolved, Some(&resp), error);
    let runtime = crate::model::runtime_of(&ctx.item);
    if !runtime.assertions.iter().all(|a| a.disabled) {
        let rinfo = script::RequestInfo {
            method: request.method.clone(),
            url: request.url.clone(),
            headers: request.headers.iter().map(|h| (h.name.clone(), h.value.clone())).collect(),
            body: match &request.body {
                BodyView::Text { text } => Some(Value::String(text.clone())),
                _ => None,
            },
            ..Default::default()
        };
        match script::ResponseView::from_http(&resp, env.limits.max_body) {
            Ok(rview) => {
                let mut env = env.clone();
                env.scopes = scopes.clone();
                let results = script::run_assertions(&runtime.assertions, &rinfo, &rview, &env).await;
                summary.assertions = results.iter().map(|a| TestView { name: format!("{} {}", a.lhs_expr, a.rhs_expr), passed: a.passed, error: a.error.clone() }).collect();
            }
            Err(e) => summary.script_errors.push(format!("无法读取响应体：{e}")),
        }
    }
    summary.tests = extra.tests;
    summary.logs = extra.logs;
    summary.script_errors.extend(extra.script_errors);
    summary.runtime_after = Some(scopes.runtime.clone());
    RunOutput { summary, response: Some(resp), changes: extra.changes, stream: Some(info) }
}

fn failed(request: Option<RequestView>, unresolved: Vec<String>, error: String, scopes: &Scopes, extra: Extra, kind: StreamKind) -> RunOutput {
    let mut summary = summary_of(request, unresolved, None, Some(error));
    summary.tests = extra.tests;
    summary.logs = extra.logs;
    summary.script_errors = extra.script_errors;
    summary.runtime_after = Some(scopes.runtime.clone());
    RunOutput { summary, response: None, changes: extra.changes, stream: Some(StreamInfo { kind, sent: vec![], received: vec![], ended: "error".into() }) }
}

// ---------------------------------------------------------------- WebSocket

/// The saved messages of `websocket.message`: one `{type, data}`, a string, or a list of
/// `{title, selected, message: {type, data}}`.
pub fn ws_saved_messages(message: Option<&Value>) -> Vec<OutMessage> {
    let one = |m: &Value| -> Option<OutMessage> {
        match m {
            Value::String(s) => Some(OutMessage { kind: "text".into(), data: s.clone() }),
            Value::Object(o) => {
                let body = o.get("message").filter(|b| b.is_object()).unwrap_or(m);
                let data = match o.get("message") {
                    Some(Value::String(s)) => s.clone(),
                    _ => crate::model::str_of(body.get("data")),
                };
                let kind = body.get("type").or_else(|| o.get("type")).and_then(Value::as_str).unwrap_or("text").to_string();
                Some(OutMessage { kind, data })
            }
            _ => None,
        }
    };
    match message {
        Some(Value::Array(list)) => list.iter().filter_map(one).collect(),
        Some(m @ (Value::String(_) | Value::Object(_))) => {
            let msg = one(m);
            // An empty untitled text message is "no message" (as the editor writes it).
            msg.filter(|x| !(x.data.is_empty() && x.kind == "text")).into_iter().collect()
        }
        _ => Vec::new(),
    }
}

/// A received WebSocket payload as `res.body` holds it.
fn ws_payload(kind: &str, data: &str) -> Value {
    if kind == "binary" {
        return Value::String(data.to_string());
    }
    serde_json::from_str::<Value>(data.trim()).ok().filter(|v| v.is_object() || v.is_array()).unwrap_or_else(|| Value::String(data.to_string()))
}

/// Sends a message; returns what went out (base64 for binary).
fn ws_send(sender: &ws::WsSender, m: &OutMessage, interp: &mut Interpolator) -> Result<String> {
    match m.kind.as_str() {
        "binary" => {
            let text = m.data.trim().to_string();
            let bytes = base64::engine::general_purpose::STANDARD.decode(&text).map_err(|_| anyhow!("二进制消息不是合法的 base64"))?;
            sender.send_binary(bytes)?;
            Ok(text)
        }
        "json" => {
            let text = interp.interpolate_json(&m.data);
            sender.send_text(&text)?;
            Ok(text)
        }
        _ => {
            let text = interp.interpolate(&m.data);
            sender.send_text(&text)?;
            Ok(text)
        }
    }
}

pub(crate) async fn run_websocket(input: RunInput, limits: &StreamLimits, messages: Option<Vec<OutMessage>>) -> RunOutput {
    let RunInput { ctx, scopes: base, mut client, auth, script: setup } = input;
    let started = Instant::now();
    let scopes = prepare::scopes(&ctx, &base);
    let kind = StreamKind::Websocket;
    let route = Arc::clone(&client.connector);
    if let Err(e) = crate::proxy::apply_request_proxy(&mut client, &route, &setup.own_settings(&ctx.collection_dir).proxy(), &scopes) {
        return failed(None, vec![], format!("{e:#}"), &scopes, Extra::default(), kind);
    }
    let r = match resolve(&ctx, &scopes, "websocket", &client, &auth).await {
        Ok(r) => r,
        Err(e) => return failed(None, vec![], format!("{e:#}"), &scopes, Extra::default(), kind),
    };
    let url = r.block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let rview = view("WS", &url, &r.headers, &[]);
    let parsed = match ws::normalize_url(&url) {
        Ok(u) => u,
        Err(e) => return failed(Some(rview), r.unresolved, format!("{e:#}"), &scopes, Extra::default(), kind),
    };
    let ms = |k: &str| r.settings.get(k).and_then(Value::as_u64).filter(|t| *t > 0).map(Duration::from_millis);
    let mut headers = r.headers.clone();
    let mut subprotocols = Vec::new();
    headers.retain(|(k, v)| {
        if k.eq_ignore_ascii_case("sec-websocket-protocol") {
            subprotocols.extend(v.split(',').map(|p| p.trim().to_string()).filter(|p| !p.is_empty()));
            false
        } else {
            true
        }
    });
    let opts = WsOptions {
        headers,
        subprotocols,
        insecure: client.insecure,
        roots: client.roots.clone(),
        identities: client.identities.clone(),
        timeout: ms("timeout").or(Some(Duration::from_secs(30))),
        keepalive: None,
    };
    let conn = tokio::select! {
        c = ws::connect(std::sync::Arc::clone(&client.connector), parsed.as_str(), opts) => c,
        _ = client.cancel.cancelled() => Err(anyhow!("cancelled: 已取消")),
    };
    let conn = match conn {
        Ok(c) => c,
        Err(e) => return failed(Some(rview), r.unresolved, format!("{e:#}"), &scopes, Extra::default(), kind),
    };
    let ws::WsConnection { info, sender, events: mut incoming } = conn;
    let to_send = messages.unwrap_or_else(|| ws_saved_messages(r.block.get("message")));
    let mut interp = Interpolator::new(&scopes);
    let mut sent = Vec::new();
    let mut error = None;
    for m in &to_send {
        match ws_send(&sender, m, &mut interp) {
            Ok(t) => sent.push(t),
            Err(e) => {
                error = Some(format!("发送消息失败：{e:#}"));
                break;
            }
        }
    }
    let count = limits.count_for(kind, sent.len());
    let deadline = tokio::time::Instant::now() + limits.max_duration;
    let mut received = Vec::new();
    let mut ended = "closed";
    let mut closed = None;
    if error.is_none() {
        loop {
            let ev = tokio::select! {
                e = incoming.recv() => e,
                _ = tokio::time::sleep_until(deadline) => { ended = "time"; break; }
                _ = client.cancel.cancelled() => { ended = "cancelled"; break; }
            };
            match ev {
                None => break,
                Some(WsEvent::Message { kind: k, data, size, at }) => {
                    received.push(StreamMessage { at, kind: k.into(), data: ws_payload(k, &data), size });
                    if count.is_some_and(|c| received.len() >= c) {
                        ended = "count";
                        break;
                    }
                }
                Some(WsEvent::Closed { code, reason, .. }) => {
                    closed = Some((code, reason));
                    break;
                }
                Some(WsEvent::Error { message, .. }) => {
                    error = Some(message);
                    ended = "error";
                    break;
                }
                Some(WsEvent::Ping { .. } | WsEvent::Pong { .. }) => {}
            }
        }
    }
    if closed.is_none() {
        sender.close(1000, "");
        // The close handshake, briefly.
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            while let Some(e) = incoming.recv().await {
                if matches!(e, WsEvent::Closed { .. }) {
                    break;
                }
            }
        })
        .await;
    }
    let mut resp_headers = info.response_headers.clone();
    if let Some((code, reason)) = &closed {
        // How the server closed, for the views (not a real header).
        resp_headers.push(("x-nexterm-close".into(), format!("{code}{}", if reason.is_empty() { String::new() } else { format!(" {reason}") })));
    }
    let body = Value::Array(received.iter().map(|m| m.data.clone()).collect());
    let resp = response(&info.url, info.status, "Switching Protocols", "HTTP/1.1", resp_headers, &body, started);
    let env = script_env(&ctx, &scopes, &setup, &client.cancel);
    let request = view("WS", &info.url, &info.request_headers, &sent);
    let stream = StreamInfo { kind, sent, received, ended: ended.into() };
    finish(&ctx, &scopes, &env, request, r.unresolved, resp, error, Extra::default(), stream).await
}

// ---------------------------------------------------------------- GraphQL subscriptions

/// Runs a GraphQL subscription over WebSocket (`graphql-transport-ws`, or the older
/// `subscriptions-transport-ws` when the server picks `graphql-ws`): `request` is the prepared
/// GraphQL request (its URL, headers and `{ query, variables }` body).
pub(crate) async fn subscribe(client: &ClientConfig, request: &OutgoingRequest, limits: &StreamLimits, timeout: Option<Duration>) -> (Result<HttpResponse>, StreamInfo) {
    let mut info = StreamInfo { kind: StreamKind::Subscription, sent: vec![], received: vec![], ended: "error".into() };
    let r = subscribe_inner(client, request, limits, timeout, &mut info).await;
    (r, info)
}

async fn subscribe_inner(client: &ClientConfig, request: &OutgoingRequest, limits: &StreamLimits, timeout: Option<Duration>, info: &mut StreamInfo) -> Result<HttpResponse> {
    let started = Instant::now();
    let url = ws::normalize_url(&request.url)?;
    let mut headers: Vec<(String, String)> = request
        .headers
        .iter()
        .filter(|(k, _)| !matches!(k.to_ascii_lowercase().as_str(), "content-type" | "content-length" | "accept-encoding" | "host" | "sec-websocket-protocol"))
        .cloned()
        .collect();
    headers.dedup();
    let payload: Value = match &request.body {
        RequestBody::Bytes(b) => serde_json::from_slice(b).unwrap_or_else(|_| json!({ "query": String::from_utf8_lossy(b) })),
        _ => json!({}),
    };
    let opts = WsOptions {
        headers,
        subprotocols: vec!["graphql-transport-ws".into(), "graphql-ws".into()],
        insecure: client.insecure,
        roots: client.roots.clone(),
        identities: client.identities.clone(),
        timeout: timeout.or(Some(Duration::from_secs(30))),
        keepalive: None,
    };
    let conn = tokio::select! {
        c = ws::connect(std::sync::Arc::clone(&client.connector), url.as_str(), opts) => c?,
        _ = client.cancel.cancelled() => bail!("cancelled: 已取消"),
    };
    let ws::WsConnection { info: conn_info, sender, events: mut incoming } = conn;
    let legacy = conn_info.subprotocol.as_deref() == Some("graphql-ws");
    let send = |text: String, info: &mut StreamInfo| -> Result<()> {
        sender.send_text(&text)?;
        info.sent.push(text);
        Ok(())
    };
    send(json!({ "type": "connection_init" }).to_string(), info)?;
    let count = limits.count_for(StreamKind::Subscription, 1);
    let deadline = tokio::time::Instant::now() + limits.max_duration;
    let mut acked = false;
    let mut ended = "closed";
    let mut closed = None;
    let mut failure: Option<String> = None;
    loop {
        let ev = tokio::select! {
            e = incoming.recv() => e,
            _ = tokio::time::sleep_until(deadline) => { ended = "time"; break; }
            _ = client.cancel.cancelled() => { ended = "cancelled"; break; }
        };
        let (text, at, size) = match ev {
            None => break,
            Some(WsEvent::Message { kind: "text", data, at, size }) => (data, at, size),
            Some(WsEvent::Message { data, at, size, .. }) => {
                info.received.push(StreamMessage { at, kind: "binary".into(), data: Value::String(data), size });
                continue;
            }
            Some(WsEvent::Closed { code, reason, .. }) => {
                closed = Some((code, reason));
                break;
            }
            Some(WsEvent::Error { message, .. }) => {
                failure = Some(message);
                ended = "error";
                break;
            }
            Some(_) => continue,
        };
        let m: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let t = m.get("type").and_then(Value::as_str).unwrap_or("");
        match t {
            "connection_ack" if !acked => {
                acked = true;
                let start = if legacy { "start" } else { "subscribe" };
                send(json!({ "id": "1", "type": start, "payload": payload }).to_string(), info)?;
            }
            "ping" => {
                send(json!({ "type": "pong" }).to_string(), info)?;
            }
            "next" | "data" => {
                info.received.push(StreamMessage { at, kind: "next".into(), data: m.get("payload").cloned().unwrap_or(Value::Null), size });
                if count.is_some_and(|c| info.received.iter().filter(|x| x.kind == "next").count() >= c) {
                    ended = "count";
                    break;
                }
            }
            "error" => {
                let payload = m.get("payload").cloned().unwrap_or(Value::Null);
                let errors = if payload.is_array() { payload } else { Value::Array(vec![payload]) };
                info.received.push(StreamMessage { at, kind: "error".into(), data: json!({ "errors": errors }), size });
                ended = "error";
                break;
            }
            "complete" => {
                ended = "complete";
                break;
            }
            "connection_error" => {
                failure = Some(format!("服务器拒绝了订阅连接：{}", m.get("payload").cloned().unwrap_or(Value::Null)));
                ended = "error";
                break;
            }
            // `ka` (keep alive, the old protocol), `pong`, anything else.
            _ => {}
        }
    }
    if closed.is_none() {
        if acked {
            let stop = if legacy { "stop" } else { "complete" };
            let _ = sender.send_text(&json!({ "id": "1", "type": stop }).to_string());
        }
        sender.close(1000, "");
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            while let Some(e) = incoming.recv().await {
                if matches!(e, WsEvent::Closed { .. }) {
                    break;
                }
            }
        })
        .await;
    }
    info.ended = ended.into();
    if let Some(f) = failure {
        bail!(f);
    }
    if !acked {
        match (&closed, ended) {
            (Some((code, reason)), _) => bail!("订阅连接在确认前关闭（{code}{}）", if reason.is_empty() { String::new() } else { format!(" {reason}") }),
            (None, "time") => bail!("服务器没有确认订阅连接（connection_ack）"),
            _ => {}
        }
    }
    let body = Value::Array(info.received.iter().filter(|m| m.kind != "binary").map(|m| m.data.clone()).collect());
    let mut headers = conn_info.response_headers.clone();
    if let Some((code, reason)) = &closed {
        headers.push(("x-nexterm-close".into(), format!("{code}{}", if reason.is_empty() { String::new() } else { format!(" {reason}") })));
    }
    Ok(response(&conn_info.url, conn_info.status, "Switching Protocols", "HTTP/1.1", headers, &body, started))
}

// ---------------------------------------------------------------- server-sent events

#[derive(Default)]
struct SseState {
    parser: Option<SseParser>,
    events: Vec<StreamMessage>,
    timer: Option<tokio::task::JoinHandle<()>>,
    by_count: bool,
}

/// Sends an HTTP request; when the response is an event stream, reads it until enough events
/// arrived or the time is up (counted from the response headers) and gives the events as the body
/// (JSON). `None` info: not an event stream.
pub(crate) async fn execute_limited(
    client: &mut ClientConfig,
    request: OutgoingRequest,
    challenge: Option<Box<dyn ChallengeAuth>>,
    limits: &StreamLimits,
) -> (Result<HttpResponse>, Option<StreamInfo>) {
    let original = client.cancel.clone();
    // Stopping the stream ends the body like a cancel does (`aborted`), without failing the
    // request or cancelling what comes after it.
    let stop = original.child_token();
    client.cancel = stop.clone();
    let state: Arc<Mutex<SseState>> = Arc::new(Mutex::new(SseState::default()));
    let count = limits.count_for(StreamKind::Sse, 0);
    let max = limits.max_duration;
    let prev_start = client.on_response_start.clone();
    let prev_chunk = client.on_chunk.clone();
    {
        let state = Arc::clone(&state);
        let stop = stop.clone();
        let prev = prev_start.clone();
        client.on_response_start = Some(Arc::new(move |status, headers: &[(String, String)]| {
            if let Some(p) = &prev {
                p(status, headers);
            }
            let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str()).unwrap_or("");
            if is_event_stream(ct) {
                let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
                s.parser = Some(SseParser::new());
                let stop = stop.clone();
                s.timer = Some(tokio::spawn(async move {
                    tokio::time::sleep(max).await;
                    stop.cancel();
                }));
            }
        }));
    }
    {
        let state = Arc::clone(&state);
        let stop = stop.clone();
        let prev = prev_chunk.clone();
        client.on_chunk = Some(Arc::new(move |chunk: &[u8]| {
            if let Some(p) = &prev {
                p(chunk);
            }
            let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(parser) = s.parser.as_mut() else { return };
            let events = parser.push(chunk);
            for ev in events {
                if count.is_some_and(|c| s.events.len() >= c) {
                    break;
                }
                let size = ev.data.len();
                s.events.push(StreamMessage { at: now_ms(), kind: ev.event.clone(), data: serde_json::to_value(&ev).unwrap_or(Value::Null), size });
            }
            if count.is_some_and(|c| s.events.len() >= c) && !s.by_count {
                s.by_count = true;
                stop.cancel();
            }
        }));
    }
    let result = crate::http::execute(client, request, challenge).await;
    client.cancel = original.clone();
    client.on_response_start = prev_start;
    client.on_chunk = prev_chunk;
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = s.timer.take() {
        t.abort();
    }
    if s.parser.is_none() {
        return (result, None);
    }
    let ended = if s.by_count {
        "count"
    } else if original.is_cancelled() {
        "cancelled"
    } else if stop.is_cancelled() {
        "time"
    } else {
        "closed"
    };
    let events = std::mem::take(&mut s.events);
    let result = result.map(|mut resp| {
        if ended != "cancelled" {
            resp.aborted = false;
        }
        let body = Value::Array(events.iter().map(|e| e.data.clone()).collect());
        let bytes = serde_json::to_vec(&body).unwrap_or_default();
        resp.body_size = bytes.len() as u64;
        resp.body = ResponseBody::Memory(bytes);
        resp
    });
    (result, Some(StreamInfo { kind: StreamKind::Sse, sent: vec![], received: events, ended: ended.into() }))
}

// ---------------------------------------------------------------- gRPC

/// The descriptors of a gRPC request: its own `.proto` file (with the collection's import paths),
/// else server reflection, else the collection's `.proto` files.
async fn grpc_pool(ctx: &ItemContext, block: &Value, client: &ClientConfig, target: &GrpcTarget, metadata: &[(String, String)]) -> Result<DescriptorPool> {
    let root = &ctx.collection_dir;
    let pb = ctx.root.pointer("/config/protobuf").and_then(|p| grpc::spec::ProtobufConfig::from_json(p).ok()).unwrap_or_default();
    let imports = pb.import_paths(root);
    if let Some(own) = block.get("protoFilePath").and_then(Value::as_str).filter(|p| !p.trim().is_empty()) {
        return grpc::compile_protos(&[grpc::spec::resolve(root, own)], &imports);
    }
    let opts = CallOptions { tls: tls_for(client, &target.host), deadline: Some(Duration::from_secs(30)), ..Default::default() };
    match grpc::reflect(Arc::clone(&client.connector), target, metadata.to_vec(), opts).await {
        Ok(r) => Ok(r.pool),
        Err(e) => {
            let files = pb.proto_files(root);
            if files.is_empty() {
                Err(e.context("无法通过服务器反射获取服务描述（也没有配置 .proto 文件）"))
            } else {
                grpc::compile_protos(&files, &imports)
            }
        }
    }
}

/// The messages a gRPC request sends: the selected one (else the first, else `{}`) for unary and
/// server streaming, all of them for client and bidi streaming.
pub fn grpc_saved_messages(message: Option<&Value>, streaming_client: bool) -> Vec<String> {
    let variants: Vec<(bool, String)> = match message {
        Some(Value::String(s)) => vec![(true, s.clone())],
        Some(Value::Array(list)) => list
            .iter()
            .filter_map(|m| match m {
                Value::String(s) => Some((false, s.clone())),
                Value::Object(o) => {
                    let text = match o.get("message") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Object(b)) => crate::model::str_of(b.get("data")),
                        _ => crate::model::str_of(o.get("data")),
                    };
                    Some((o.get("selected").and_then(Value::as_bool) == Some(true), text))
                }
                _ => None,
            })
            .collect(),
        Some(Value::Object(o)) => vec![(true, crate::model::str_of(o.get("data")))],
        _ => Vec::new(),
    };
    if streaming_client {
        return variants.into_iter().map(|(_, t)| t).collect();
    }
    let chosen = variants.iter().find(|(s, _)| *s).or_else(|| variants.first()).map(|(_, t)| t.clone());
    vec![chosen.unwrap_or_else(|| "{}".into())]
}

/// The hooks of a gRPC call, run one at a time.
struct Hooks {
    blocks: Vec<Vec<(ScriptOrigin, String)>>,
    env: ScriptEnv,
    hooks: ScriptHooks,
    ctx: GrpcScriptContext,
    scopes: Scopes,
    extra: Extra,
}

impl Hooks {
    fn has(&self, hook: GrpcHook) -> bool {
        let i = GrpcHook::ALL.iter().position(|h| *h == hook).unwrap_or(0);
        !self.blocks[i].is_empty()
    }

    async fn run(&mut self, hook: GrpcHook, message: Option<&GrpcScriptMessage>) -> Option<ScriptError> {
        let i = GrpcHook::ALL.iter().position(|h| *h == hook).unwrap_or(0);
        if self.blocks[i].is_empty() {
            return None;
        }
        let mut env = self.env.clone();
        env.scopes = self.scopes.clone();
        env.cancel = self.env.cancel.child_token();
        let out = script::run_grpc_hook(hook, &self.blocks[i], &mut self.ctx, message, &env, &self.hooks).await;
        out.changes.apply_to(&mut self.scopes);
        self.extra.changes.merge(&out.changes);
        self.extra.logs.extend(log_views(&out.logs, hook.name()));
        self.extra.tests.extend(test_views(&out.tests));
        if let Some(e) = &out.error {
            self.extra.script_errors.push(format!("{}：{e}", hook.name()));
        }
        out.error
    }
}

fn host_port(target: &GrpcTarget) -> String {
    if target.host.contains(':') {
        format!("[{}]:{}", target.host, target.port)
    } else {
        format!("{}:{}", target.host, target.port)
    }
}

/// Status code and trailers of a call that ended with a status (`grpc-status` / `grpc-message`
/// first).
fn status_trailers(st: &GrpcStatus) -> Vec<(String, String)> {
    let mut trailers = vec![("grpc-status".to_string(), st.code.to_string())];
    if !st.message.is_empty() {
        trailers.push(("grpc-message".into(), st.message.clone()));
    }
    trailers.extend(st.metadata.iter().cloned());
    trailers
}

/// A call that failed without a status: a reply that could not be read is INTERNAL (as grpc-js
/// reports it), anything else UNAVAILABLE.
fn error_code(message: &str) -> i32 {
    if message.starts_with("无法解析服务器返回的") {
        grpc::status::INTERNAL
    } else {
        grpc::status::UNAVAILABLE
    }
}

pub(crate) async fn run_grpc(input: RunInput, limits: &StreamLimits, messages: Option<Vec<OutMessage>>, pool: Option<DescriptorPool>) -> RunOutput {
    let RunInput { ctx, scopes: base, mut client, auth, script: setup } = input;
    let started = Instant::now();
    let kind = StreamKind::Grpc;
    let scopes = prepare::scopes(&ctx, &base);
    let route = Arc::clone(&client.connector);
    if let Err(e) = crate::proxy::apply_request_proxy(&mut client, &route, &setup.own_settings(&ctx.collection_dir).proxy(), &scopes) {
        return failed(None, vec![], format!("{e:#}"), &scopes, Extra::default(), kind);
    }
    let r = match resolve(&ctx, &scopes, "grpc", &client, &auth).await {
        Ok(r) => r,
        Err(e) => return failed(None, vec![], format!("{e:#}"), &scopes, Extra::default(), kind),
    };
    let url = r.block.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let method = r.block.get("method").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let fail = |e: String, scopes: &Scopes, extra: Extra| failed(Some(view("GRPC", &format!("{url}{method}"), &r.headers, &[])), r.unresolved.clone(), e, scopes, extra, kind);
    if method.is_empty() {
        return fail("gRPC 请求没有选择方法".into(), &scopes, Extra::default());
    }
    let target = match GrpcTarget::parse(&url) {
        Ok(t) => t,
        Err(e) => return fail(format!("{e:#}"), &scopes, Extra::default()),
    };
    let pool = match pool {
        Some(p) => p,
        None => match grpc_pool(&ctx, &r.block, &client, &target, &r.headers).await {
            Ok(p) => p,
            Err(e) => return fail(format!("{e:#}"), &scopes, Extra::default()),
        },
    };
    let descriptor = match grpc::find_method(&pool, &method) {
        Ok(d) => d,
        Err(e) => return fail(format!("{e:#}"), &scopes, Extra::default()),
    };
    let display = format!("{}/{}/{}", target.display_url(), descriptor.parent_service().full_name(), descriptor.name());
    let env = script_env(&ctx, &scopes, &setup, &client.cancel);
    let blocks: Vec<Vec<(ScriptOrigin, String)>> =
        GrpcHook::ALL.iter().map(|h| if setup.enabled { script::grpc_blocks(&ctx.item, &setup.path, *h) } else { Vec::new() }).collect();
    let auth_v = prepare::effective_auth(&ctx, ctx.item.pointer("/grpc/auth"));
    let auth_mode = match auth_v.get("type").and_then(Value::as_str) {
        None | Some("none") | Some("inherit") => "none",
        Some(t) => t,
    };
    let hooks = tokio::sync::Mutex::new(Hooks {
        blocks,
        env: env.clone(),
        hooks: ScriptHooks { send_request: Some(crate::run::send_hook(&client)), ..Default::default() },
        ctx: GrpcScriptContext {
            url: host_port(&target),
            method: format!("/{}/{}", descriptor.parent_service().full_name(), descriptor.name()),
            method_type: script::grpc_method_type(descriptor.is_client_streaming(), descriptor.is_server_streaming()).into(),
            auth_mode: auth_mode.into(),
            proto_path: ctx.item.pointer("/grpc/protoFilePath").and_then(Value::as_str).filter(|p| !p.trim().is_empty()).map(str::to_string),
            metadata: r.headers.clone(),
            ..Default::default()
        },
        scopes: scopes.clone(),
        extra: Extra::default(),
    });
    // Before Call Start: a failing script stops the call.
    {
        let mut h = hooks.lock().await;
        if let Some(e) = h.run(GrpcHook::BeforeCallStart, None).await {
            let scopes = h.scopes.clone();
            let mut extra = std::mem::take(&mut h.extra);
            extra.script_errors.retain(|s| !s.starts_with(GrpcHook::BeforeCallStart.name()));
            return fail(format!("调用开始前脚本出错：{e}"), &scopes, extra);
        }
    }
    let metadata = hooks.lock().await.ctx.metadata.clone();
    let to_send: Vec<String> = match messages {
        Some(list) if descriptor.is_client_streaming() => list.into_iter().map(|m| m.data).collect(),
        Some(list) => vec![list.into_iter().next().map(|m| m.data).unwrap_or_else(|| "{}".into())],
        None => grpc_saved_messages(r.block.get("message"), descriptor.is_client_streaming()),
    };
    let timeout = r.settings.get("timeout").and_then(Value::as_u64).filter(|t| *t > 0).map(Duration::from_millis);
    let opts = CallOptions { tls: tls_for(&client, &target.host), deadline: timeout, ..Default::default() };
    let call = match grpc::start_call(Arc::clone(&client.connector), &target, &pool, &method, metadata.clone(), opts).await {
        Ok(c) => c,
        Err(e) => {
            let h = hooks.into_inner();
            return fail(format!("{e:#}"), &h.scopes, h.extra);
        }
    };
    let call_started = Instant::now();
    let (sender, mut events) = call.split();
    let count = limits.count_for(kind, to_send.len());
    let cancel = client.cancel.clone();
    let send = async {
        let mut sent = Vec::new();
        let mut error = None;
        for raw in &to_send {
            let (text, seen) = {
                let mut h = hooks.lock().await;
                let text = Interpolator::from_value(h.scopes.combined()).interpolate_json(raw);
                let data = serde_json::from_str(if text.trim().is_empty() { "{}" } else { &text }).unwrap_or_else(|_| Value::String(text.clone()));
                let seen = GrpcScriptMessage::now(data);
                h.run(GrpcHook::BeforeMessageSend, Some(&seen)).await;
                (text, seen)
            };
            let parsed = match grpc::message_from_json(sender.method().input(), &text) {
                Ok(m) => m,
                Err(e) => {
                    error = Some(format!("{e:#}"));
                    sender.cancel();
                    break;
                }
            };
            if sender.send_message(&parsed).await.is_err() {
                break;
            }
            hooks.lock().await.ctx.sent.push(seen);
            sent.push(text);
        }
        sender.close_send();
        (sent, error)
    };
    let receive = async {
        let deadline = tokio::time::Instant::now() + limits.max_duration;
        let mut received: Vec<StreamMessage> = Vec::new();
        let mut headers: Vec<(String, String)> = Vec::new();
        let mut status: Option<GrpcStatus> = None;
        let mut error: Option<String> = None;
        let mut ended = "closed";
        let mut stopping = false;
        loop {
            let ev = if stopping {
                // After stopping: only the call's own end (CANCELLED), briefly.
                tokio::time::timeout(Duration::from_secs(2), events.next()).await.ok().flatten()
            } else {
                tokio::select! {
                    e = events.next() => e,
                    _ = tokio::time::sleep_until(deadline) => { ended = "time"; stopping = true; events.cancel(); continue; }
                    _ = cancel.cancelled() => { ended = "cancelled"; stopping = true; events.cancel(); continue; }
                }
            };
            let Some(ev) = ev else { break };
            match ev {
                CallEvent::Connected(_) => {}
                CallEvent::Headers { metadata } => {
                    headers = metadata.clone();
                    hooks.lock().await.ctx.response_metadata = metadata;
                }
                CallEvent::Message { json, size } => {
                    if stopping {
                        continue;
                    }
                    received.push(StreamMessage { at: now_ms(), kind: "message".into(), data: json.clone(), size });
                    let message = GrpcScriptMessage::now(json);
                    {
                        let mut h = hooks.lock().await;
                        if h.has(GrpcHook::AfterCallEnd) {
                            h.ctx.received.push(message.clone());
                        }
                        h.run(GrpcHook::AfterMessageReceive, Some(&message)).await;
                    }
                    if count.is_some_and(|c| received.len() >= c) {
                        ended = "count";
                        stopping = true;
                        events.cancel();
                    }
                }
                CallEvent::Trailers(st) => {
                    status = Some(st);
                    break;
                }
                CallEvent::Error { message } => {
                    if !stopping {
                        ended = "error";
                        error = Some(message);
                    }
                    break;
                }
            }
        }
        (received, headers, status, error, ended)
    };
    let ((sent, send_error), (received, headers, status, error, ended)) = tokio::join!(send, receive);
    let (code, trailers) = match (&status, &error) {
        (Some(st), _) => (st.code, status_trailers(st)),
        (None, Some(e)) => (error_code(e), Vec::new()),
        (None, None) => (grpc::status::CANCELLED, Vec::new()),
    };
    let mut h = hooks.into_inner();
    h.ctx.end = Some(GrpcCallEnd { status_code: code, status_text: grpc::status_name(code).into(), trailers: trailers.clone(), duration_ms: ms_since(call_started) });
    // After Call End runs also when the run was cancelled (like the pane), unless nothing started.
    h.run(GrpcHook::AfterCallEnd, None).await;
    let single = !descriptor.is_server_streaming();
    let body = if single { received.first().map(|m| m.data.clone()).unwrap_or(Value::Null) } else { Value::Array(received.iter().map(|m| m.data.clone()).collect()) };
    let mut resp_headers = headers;
    resp_headers.extend(trailers);
    let status_text = match &status {
        Some(st) if !st.message.is_empty() => format!("{} {}", grpc::status_name(code), st.message),
        _ => grpc::status_name(code).to_string(),
    };
    let resp = response(&display, code.max(0) as u16, &status_text, "HTTP/2", resp_headers, &body, started);
    let request = view("GRPC", &display, &metadata, &sent);
    let error = send_error.map(|e| format!("消息无效：{e}")).or(error);
    let scopes = h.scopes.clone();
    let stream = StreamInfo { kind, sent, received, ended: if error.is_some() { "error".into() } else { ended.into() } };
    finish(&ctx, &scopes, &env, request, r.unresolved.clone(), resp, error, h.extra, stream).await
}

#[cfg(test)]
mod tests;
