//! MCP tools for API workbench panes: list the collection, read a request, send a saved or
//! ad-hoc request through the pane's route (streams — SSE, WebSocket, GraphQL subscriptions,
//! gRPC — until a message count or a time limit), run a folder with the collection runner, save
//! a request (open panes reload).
//!
//! The agent must hold the pane (request_control). Requests use the pane's route (proxy, jump
//! host, node, saved session) and never change it. In a protected environment, requests that
//! change data (anything but GET / HEAD / OPTIONS) need `allow_risky`. Values of secret
//! variables are filled in by the backend and masked in everything returned. OAuth 2 browser
//! logins are not started from here (cached tokens only). Pausing or taking the pane back
//! cancels what the agent started.

use std::sync::Arc;
use std::time::Duration;

use nexterm_api::collection::{ItemKind, TreeNode};
use nexterm_api::http::{ClientConfig, ResponseBody};
use nexterm_api::run::{self, AuthHooks, ItemOptions, RunInput};
use nexterm_api::stream_run::{OutMessage, StreamLimits, StreamMessage};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

use crate::api::history::{mask, secret_values};
use crate::api::{store, CollectionState};
use crate::manager::{TauriSink, TerminalSink};
use crate::term_capture::clip;

pub const TOOL_NAMES: &[&str] = &["api_list_requests", "api_get_request", "api_send", "api_run", "api_save_request"];

const BODY_HEAD: usize = 16_000;
const BODY_TAIL: usize = 48_000;
const SAFE: &[&str] = &["GET", "HEAD", "OPTIONS"];

pub fn tool_defs(pane: &Value) -> Vec<Value> {
    let environment = json!({ "type": "string", "description": "环境名，默认是会话的默认环境" });
    vec![
        json!({
            "name": "api_list_requests",
            "description": "列出 API 窗格集合里的请求（树形：文件夹、请求的方法和路径）和可用环境（标出受保护的环境）。",
            "inputSchema": { "type": "object", "properties": { "pane": pane }, "required": ["pane"] },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "api_get_request",
            "description": "读取一个请求文件的完整定义（OpenCollection 格式的 JSON：info、http / graphql / grpc / websocket、runtime、settings、docs）。秘密变量的值不在文件里。",
            "inputSchema": {
                "type": "object",
                "properties": { "pane": pane, "path": { "type": "string", "description": "请求文件路径，来自 api_list_requests，如 users/create-user.yml" } },
                "required": ["pane", "path"]
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "api_send",
            "description": "经窗格的网络路由发送一个请求：已保存的请求（path），或临时请求（request）。HTTP / GraphQL 返回状态、响应头、耗时和响应体（过长时截断）；SSE 响应、WebSocket、GraphQL 订阅和 gRPC（四种调用）连接后发送消息（默认是请求里保存的消息），收到 max_messages 条或过了 max_seconds 秒后结束，返回收到的消息。还返回断言、测试结果和脚本错误。变量、认证由 Nexterm 填入（秘密值在返回内容里被遮盖）。受保护环境下除 GET / HEAD / OPTIONS 外的请求（含 gRPC、WebSocket）需要 allow_risky。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "path": { "type": "string", "description": "已保存请求的路径" },
                    "request": {
                        "type": "object",
                        "description": "临时请求：{ method, url, headers: {名称: 值}, body: 字符串, bodyType: json|text|xml|form-urlencoded }，或一个 OpenCollection 请求对象（含 http / graphql / grpc / websocket 块）。url 里可以用 {{变量}}。",
                    },
                    "environment": environment,
                    "variables": { "type": "object", "description": "只对这次请求有效的变量（覆盖其他作用域）" },
                    "messages": {
                        "type": "array",
                        "description": "WebSocket / gRPC：要发送的消息，代替请求里保存的消息。每条是字符串（gRPC 为 JSON），或 { type: text|json|xml|binary, data }（WebSocket，binary 的 data 为 base64）。一元和服务端流 gRPC 只发送第一条。",
                        "items": { "anyOf": [{ "type": "string" }, { "type": "object" }] }
                    },
                    "max_messages": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "收到这么多条消息后结束（默认：gRPC 直到调用结束；WebSocket 与发送的条数相同；SSE 和 GraphQL 订阅 1 条）" },
                    "max_seconds": { "type": "number", "minimum": 0.1, "maximum": 120, "description": "流最多保持多少秒（默认 10）" },
                    "allow_risky": { "type": "boolean", "description": "受保护环境下发送会修改数据的请求" },
                    "max_body_chars": { "type": "integer", "minimum": 200, "maximum": 200000, "description": "返回的响应体最多字符数，默认 64000" }
                },
                "required": ["pane"]
            }
        }),
        json!({
            "name": "api_run",
            "description": "用集合运行器按顺序运行一个文件夹（或整个集合）的请求（HTTP、GraphQL、gRPC、WebSocket；流式请求收到 max_messages 条或 max_seconds 秒后结束），执行脚本、断言和测试，脚本可以改变顺序或跳过请求。返回通过 / 失败 / 跳过的数量和每个请求的结果，失败的给出原因。受保护环境下含有会修改数据的请求时需要 allow_risky。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "folder": { "type": "string", "description": "文件夹路径，留空为整个集合" },
                    "environment": environment,
                    "allow_risky": { "type": "boolean" },
                    "stop_on_failure": { "type": "boolean", "description": "第一个失败（请求出错、断言或测试失败、脚本出错）就停止" },
                    "iterations": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "迭代次数，默认 1" },
                    "data_file": { "type": "string", "description": "CSV / JSON 数据文件的本机路径，每行一次迭代" },
                    "delay_ms": { "type": "integer", "minimum": 0, "description": "请求之间的间隔（毫秒）" },
                    "include_tags": { "type": "array", "items": { "type": "string" }, "description": "只运行带这些标签的请求" },
                    "exclude_tags": { "type": "array", "items": { "type": "string" }, "description": "跳过带这些标签的请求" },
                    "max_messages": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "流式请求收到这么多条消息后结束（默认同 api_send）" },
                    "max_seconds": { "type": "number", "minimum": 0.1, "maximum": 120, "description": "流式请求最多保持多少秒（默认 10）" }
                },
                "required": ["pane"]
            }
        }),
        json!({
            "name": "api_save_request",
            "description": "在集合里新建或修改请求。request 是 OpenCollection 请求对象（info: { name, type: http }, http: { method, url, headers: [{name, value}], body: { type: json, data }, auth }）；path 已存在时合并进原文件（保留其他字段），不存在时新建（文件夹会自动创建）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "path": { "type": "string", "description": "请求文件路径，如 users/create-user.yml" },
                    "request": { "type": "object" }
                },
                "required": ["pane", "path", "request"]
            }
        }),
    ]
}

pub fn activity(name: &str, args: &Value) -> String {
    match name {
        "api_send" => format!("发送请求 {}", args.get("path").and_then(Value::as_str).unwrap_or("（临时请求）")),
        "api_run" => format!("运行 {}", args.get("folder").and_then(Value::as_str).filter(|f| !f.is_empty()).unwrap_or("整个集合")),
        "api_save_request" => format!("保存请求 {}", args.get("path").and_then(Value::as_str).unwrap_or("")),
        _ => "浏览集合".into(),
    }
}

fn state_of(ctx: &crate::AppContext, pane: &str) -> Result<(Arc<CollectionState>, crate::models::SessionConfig), String> {
    let root = ctx.apis.pane_root(pane).ok_or("API 窗格还没有打开集合，稍后用 list_panes 查看 status。")?;
    let session = ctx.apis.pane_session(pane).ok_or("API 窗格未打开")?;
    let state = ctx.apis.by_root(&root.to_string_lossy()).map_err(|e| format!("{e:#}"))?;
    Ok((state, session))
}

fn tree_text(node: &TreeNode, depth: usize, out: &mut String) {
    for c in &node.children {
        let indent = "  ".repeat(depth);
        match c.kind {
            ItemKind::Folder => {
                out.push_str(&format!("{indent}📁 {}  [{}]\n", c.name, c.path));
                tree_text(c, depth + 1, out);
            }
            k => {
                let method = c.method.clone().unwrap_or_default();
                let kind = match k {
                    ItemKind::Http => "",
                    ItemKind::Graphql => "GraphQL ",
                    ItemKind::Grpc => "gRPC ",
                    ItemKind::Websocket => "WebSocket ",
                    _ => "（暂不支持）",
                };
                out.push_str(&format!("{indent}{kind}{method} {}  [{}]{}\n", c.name, c.path, c.error.as_ref().map(|e| format!("  ⚠ {e}")).unwrap_or_default()));
            }
        }
    }
}

/// An ad-hoc request object from the agent as an OpenCollection item.
fn adhoc_item(req: &Value) -> Result<Value, String> {
    if ["http", "graphql", "grpc", "websocket"].iter().any(|k| req.get(*k).is_some()) {
        return Ok(req.clone());
    }
    let method = req.get("method").and_then(Value::as_str).unwrap_or("GET").to_uppercase();
    let url = req.get("url").and_then(Value::as_str).ok_or("request 缺少 url")?;
    let headers: Vec<Value> = match req.get("headers") {
        Some(Value::Object(m)) => m.iter().map(|(k, v)| json!({ "name": k, "value": v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()) })).collect(),
        Some(Value::Array(a)) => a.clone(),
        _ => vec![],
    };
    let mut http = json!({ "method": method, "url": url, "headers": headers });
    if let Some(body) = req.get("body") {
        let text = body.as_str().map(str::to_string).unwrap_or_else(|| body.to_string());
        let kind = req.get("bodyType").and_then(Value::as_str).unwrap_or(if body.is_object() || body.is_array() { "json" } else { "text" });
        http["body"] = if kind == "form-urlencoded" {
            let fields: Vec<Value> = url::form_urlencoded::parse(text.as_bytes()).map(|(k, v)| json!({ "name": k, "value": v })).collect();
            json!({ "type": "form-urlencoded", "data": fields })
        } else {
            json!({ "type": kind, "data": text })
        };
    }
    Ok(json!({ "info": { "name": "MCP", "type": "http" }, "http": http, "settings": { "encodeUrl": true } }))
}

/// The pane's client: its route (never changed by the agent), the collection's TLS settings and
/// cookies, cancelled with the agent's other work (`mcp-` ids) when the user pauses or takes the
/// pane back.
fn pane_client(
    app: &AppHandle,
    ctx: &crate::AppContext,
    pane: &str,
    state: &Arc<CollectionState>,
    chain: &[nexterm_api::model::Environment],
    scopes: &nexterm_api::vars::Scopes,
    request_id: &str,
) -> Result<ClientConfig, String> {
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app: app.clone() });
    let connector = tauri::async_runtime::block_on(ctx.apis.connector(pane, sink)).map_err(|e| format!("无法建立网络路由：{e:#}"))?;
    let mut client = ClientConfig::new(connector);
    client.cookies = Some(Arc::clone(&state.cookies));
    client.spill_dir = Some(crate::api::spill_dir());
    client.cancel = ctx.apis.start(pane, request_id);
    crate::api::commands::tls_setup(state, chain, scopes, &mut client).map_err(|e| format!("{e:#}"))?;
    Ok(client)
}

/// No browser logins from the agent: cached OAuth 2 tokens only.
fn agent_auth(state: &CollectionState) -> AuthHooks {
    AuthHooks { oauth2: Arc::new(crate::api::oauth::CollectionTokens { key: state.key.clone() }), interactive: None }
}

/// Stream limits from the arguments.
fn stream_limits(args: &Value) -> StreamLimits {
    StreamLimits {
        max_messages: args.get("max_messages").and_then(Value::as_u64).map(|n| n.clamp(1, 1000) as usize),
        max_duration: args
            .get("max_seconds")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(|s| Duration::from_secs_f64(s.clamp(0.1, 120.0)))
            .unwrap_or(Duration::from_millis(nexterm_api::stream_run::DEFAULT_STREAM_MS)),
    }
}

/// `messages`: strings or `{ type, data }`.
fn out_messages(args: &Value) -> Option<Vec<OutMessage>> {
    let list = args.get("messages")?.as_array()?;
    Some(
        list.iter()
            .map(|m| match m {
                Value::String(s) => OutMessage { kind: "text".into(), data: s.clone() },
                Value::Object(o) => OutMessage {
                    kind: o.get("type").or_else(|| o.get("kind")).and_then(Value::as_str).unwrap_or("text").to_string(),
                    data: match o.get("data") {
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                        None => String::new(),
                    },
                },
                other => OutMessage { kind: "json".into(), data: other.to_string() },
            })
            .collect(),
    )
}

fn masked(text: &str, secrets: &[String]) -> String {
    let mut v = Value::String(text.to_string());
    mask(&mut v, secrets);
    v.as_str().unwrap_or("").to_string()
}

/// Assertions, tests and script errors, compactly: counts, then what failed.
fn checks_text(s: &run::RunSummary, secrets: &[String]) -> String {
    let mut out = String::new();
    for (label, list) in [("断言", &s.assertions), ("测试", &s.tests)] {
        if list.is_empty() {
            continue;
        }
        let failed: Vec<&run::TestView> = list.iter().filter(|t| !t.passed).collect();
        out.push_str(&format!("{label}：{}/{} 通过\n", list.len() - failed.len(), list.len()));
        for t in failed.iter().take(30) {
            out.push_str(&format!("  ✗ {}{}\n", masked(&t.name, secrets), t.error.as_ref().map(|e| format!(" — {}", clip(&masked(e, secrets), 300, 0))).unwrap_or_default()));
        }
    }
    for e in &s.script_errors {
        out.push_str(&format!("脚本错误：{}\n", clip(&masked(e, secrets), 600, 0)));
    }
    let logs: Vec<&run::LogView> = s.logs.iter().collect();
    if !logs.is_empty() {
        out.push_str(&format!("控制台（{} 条{}）：\n", logs.len(), if logs.len() > 20 { "，只列出前 20 条" } else { "" }));
        for l in logs.iter().take(20) {
            out.push_str(&format!("  [{}] {}\n", l.level, clip(&masked(&l.text, secrets), 300, 0)));
        }
    }
    out
}

/// A received message, one line.
fn message_line(m: &StreamMessage, secrets: &[String], max: usize) -> String {
    let data = match &m.data {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    format!("[{}] {}", m.kind, clip(&masked(&data, secrets), max, 0))
}

/// What the agent gets back: the request, status, headers, the body or the messages, and the
/// checks.
fn output_text(out: &run::RunOutput, secrets: &[String], max_body: usize) -> String {
    let s = &out.summary;
    let mut text = String::new();
    if let Some(req) = &s.request {
        let mut req_v = serde_json::to_value(req).unwrap_or(Value::Null);
        mask(&mut req_v, secrets);
        text.push_str(&format!("{} {}\n", req_v["method"].as_str().unwrap_or(""), req_v["url"].as_str().unwrap_or("")));
    }
    if s.timeline.len() > 1 {
        for ex in &s.timeline[..s.timeline.len() - 1] {
            text.push_str(&format!("  → {} {} {} ({})\n", ex.status, ex.method, ex.url, ex.followed_by.as_deref().unwrap_or("")));
        }
    }
    if !s.unresolved.is_empty() {
        text.push_str(&format!("⚠ 未定义的变量：{}\n", s.unresolved.join(", ")));
    }
    if let Some(ignored) = s.timeline.iter().find_map(|e| e.tls.as_ref().filter(|t| !t.ignored.is_empty())).map(|t| t.ignored.join(", ")) {
        text.push_str(&format!("⚠ 集合未受信任，未采用这些 TLS 设置：{ignored}\n"));
    }
    if let Some(e) = &s.error {
        text.push_str(&format!("请求失败：{}\n", masked(e, secrets)));
    }
    if s.status.is_some() {
        let route = s.timeline.last().map(|e| crate::api::route::route_text(&e.route)).unwrap_or_default();
        let route = if route.is_empty() { String::new() } else { format!("，{route}") };
        text.push_str(&format!("{} {} {}（{:.0} ms，{} 字节{route}）\n", s.http_version, s.status.unwrap_or(0), masked(&s.status_text, secrets), s.total_ms, s.body_size));
        for (k, v) in &s.headers {
            text.push_str(&format!("{k}: {}\n", masked(v, secrets)));
        }
        text.push('\n');
    }
    if let Some(info) = &out.stream {
        let ended = nexterm_api::runner::ended_label(&info.ended);
        text.push_str(&format!("发送 {} 条，收到 {} 条消息（{ended}）\n", info.sent.len(), info.received.len()));
        for (i, m) in info.sent.iter().enumerate().take(20) {
            text.push_str(&format!("→ #{} {}\n", i + 1, clip(&masked(m, secrets), 500, 0)));
        }
        let per = (max_body / info.received.len().max(1)).clamp(200, 4000);
        let mut used = 0usize;
        for (i, m) in info.received.iter().enumerate() {
            let line = message_line(m, secrets, per);
            used += line.chars().count();
            if used > max_body {
                text.push_str(&format!("…（还有 {} 条消息未列出）\n", info.received.len() - i));
                break;
            }
            text.push_str(&format!("← #{} {line}\n", i + 1));
        }
    } else {
        match out.response.as_ref().map(|r| &r.body) {
            Some(ResponseBody::Memory(b)) => {
                let ct = s.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.to_ascii_lowercase()).unwrap_or_default();
                let textual = ct.contains("json") || ct.contains("text") || ct.contains("xml") || ct.contains("javascript") || ct.contains("x-www-form") || std::str::from_utf8(b).is_ok() || crate::api::live::textual(&ct, b);
                if b.is_empty() {
                    text.push_str("（空响应体）\n");
                } else if textual {
                    // In its charset (Content-Type, the document's declaration, or a guess such as GBK).
                    let raw_ct = s.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str());
                    let body = masked(&nexterm_api::charset::decode(raw_ct, b), secrets);
                    // Pretty JSON reads better.
                    let body = serde_json::from_str::<Value>(&body).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()).unwrap_or(body);
                    let head = BODY_HEAD.min(max_body / 4).max(200);
                    text.push_str(&clip(&body, head, max_body.saturating_sub(head)));
                    text.push('\n');
                } else {
                    text.push_str(&format!("（二进制响应体，{} 字节，Content-Type: {}）\n", b.len(), if ct.is_empty() { "未知" } else { &ct }));
                }
            }
            Some(ResponseBody::File { size, .. }) => text.push_str(&format!("（响应体很大：{size} 字节，未返回内容）\n")),
            None => {}
        }
    }
    let checks = checks_text(s, secrets);
    if !checks.is_empty() {
        text.push('\n');
        text.push_str(&checks);
    }
    text
}

/// The method a request would send, for the protected-environment rule (gRPC and WebSocket can
/// change data: never "safe").
fn method_of(item: &Value) -> String {
    match nexterm_api::stream_run::item_kind(item) {
        "grpc" => "GRPC".into(),
        "websocket" => "WS".into(),
        kind => item
            .pointer(&format!("/{kind}/method"))
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .unwrap_or(if kind == "graphql" { "POST" } else { "GET" })
            .to_uppercase(),
    }
}

fn protected_error(env: &str, what: &str) -> String {
    format!("环境「{env}」是受保护环境，{what}可能修改数据。确认要这样做时设置 allow_risky: true。")
}

#[allow(clippy::too_many_arguments)]
fn send_one(
    app: &AppHandle,
    ctx: &crate::AppContext,
    pane: &str,
    state: &Arc<CollectionState>,
    rel: &str,
    item: Option<Value>,
    environment: Option<&str>,
    extra_vars: &Map<String, Value>,
    allow_risky: bool,
    max_body: usize,
    opts: ItemOptions,
) -> Result<String, String> {
    let item_ctx = run::item_context(&state.collection, rel, item).map_err(|e| format!("{e:#}"))?;
    if !["http", "graphql", "grpc", "websocket"].iter().any(|k| item_ctx.item.get(*k).is_some()) {
        return Err(format!("{rel} 不是请求文件（需要 http / graphql / grpc / websocket 块）"));
    }
    let method = method_of(&item_ctx.item);
    let protected = state.collection.settings().protected_environments;
    if let Some(env) = environment {
        if protected.iter().any(|p| p == env) && !SAFE.contains(&method.as_str()) && !allow_risky {
            return Err(protected_error(env, &format!("{method} 请求")));
        }
    }
    let (mut scopes, chain) = crate::api::commands::base_scopes(state, environment);
    for (k, v) in extra_vars {
        scopes.runtime.insert(k.clone(), v.clone());
    }
    let secrets = environment.map(|e| store::secrets(&state.key, e)).unwrap_or_default();
    let secret_list = secret_values(&secrets);
    let request_id = format!("mcp-{}", uuid::Uuid::new_v4().simple());
    let client = pane_client(app, ctx, pane, state, &chain, &scopes, &request_id);
    let out = client.map(|client| {
        let setup = crate::api::commands::script_setup(state, rel, environment, nexterm_api::script::ExecutionMode::Standalone);
        let out = tauri::async_runtime::block_on(run::run_item(RunInput { ctx: item_ctx, scopes, client, auth: agent_auth(state), script: setup }, opts));
        state.apply_changes(environment, &out.changes);
        out
    });
    ctx.apis.finish(pane, &request_id);
    let out = out?;
    state.save_cookies();
    let mut text = output_text(&out, &secret_list, max_body);
    let own_proxy = matches!(nexterm_api::proxy::request_proxy(state.collection.root(), rel), nexterm_api::proxy::RequestProxy::Custom(_));
    if own_proxy && crate::api::proxy::policy(state) != nexterm_api::proxy::RequestProxyPolicy::Apply {
        text.insert_str(0, "⚠ 集合未受信任，未使用此请求自己的代理（nexterm.json requestProxies）\n");
    }
    Ok(text)
}

/// `api_run`: the collection runner with the pane's route, like the pane's runner tab.
fn run_folder(app: &AppHandle, ctx: &crate::AppContext, pane: &str, state: &Arc<CollectionState>, environment: Option<&str>, args: &Value) -> Result<String, String> {
    use nexterm_api::runner::{failure_lines, read_data_file, requests_in, run_collection, RunnerOptions};
    let tags = |k: &str| -> Vec<String> { args.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect()).unwrap_or_default() };
    let data = match args.get("data_file").and_then(Value::as_str).map(str::trim).filter(|d| !d.is_empty()) {
        Some(p) => read_data_file(std::path::Path::new(p)).map_err(|e| format!("{e:#}"))?,
        None => Vec::new(),
    };
    let opts = RunnerOptions {
        folder: args.get("folder").and_then(Value::as_str).unwrap_or("").trim_matches('/').to_string(),
        iterations: args.get("iterations").and_then(Value::as_u64).map(|n| n.clamp(1, 1000) as u32).unwrap_or(1),
        data,
        delay: Duration::from_millis(args.get("delay_ms").and_then(Value::as_u64).unwrap_or(0).min(600_000)),
        bail: args.get("stop_on_failure").and_then(Value::as_bool).unwrap_or(false),
        include_tags: tags("include_tags"),
        exclude_tags: tags("exclude_tags"),
        stream: stream_limits(args),
    };
    let snap = state.collection.snapshot().map_err(|e| format!("{e:#}"))?;
    let list = requests_in(&snap.tree, &opts.folder, &opts);
    if list.is_empty() {
        return Err("这里没有可运行的请求".into());
    }
    let allow_risky = args.get("allow_risky").and_then(Value::as_bool).unwrap_or(false);
    if let Some(env) = environment.filter(|e| state.collection.settings().protected_environments.iter().any(|p| p == e)) {
        let risky: Vec<String> = list
            .iter()
            .filter(|(p, _)| state.collection.read(p).map(|f| !SAFE.contains(&method_of(&f.node.to_json()).as_str())).unwrap_or(true))
            .map(|(_, n)| n.clone())
            .collect();
        if !risky.is_empty() && !allow_risky {
            return Err(protected_error(env, &format!("其中 {} 个请求（{}）", risky.len(), risky.iter().take(5).cloned().collect::<Vec<_>>().join("、"))));
        }
    }
    let (scopes, chain) = crate::api::commands::base_scopes(state, environment);
    let secrets = environment.map(|e| store::secrets(&state.key, e)).unwrap_or_default();
    let secret_list = secret_values(&secrets);
    let run_id = format!("mcp-run-{}", uuid::Uuid::new_v4().simple());
    let template = match pane_client(app, ctx, pane, state, &chain, &scopes, &run_id) {
        Ok(t) => Arc::new(t),
        Err(e) => {
            ctx.apis.finish(pane, &run_id);
            return Err(e);
        }
    };
    let make_client = {
        let t = Arc::clone(&template);
        move || run::client_like(&t)
    };
    let token = template.cancel.clone();
    let pane_id = pane.to_string();
    let cancelled = move || token.is_cancelled() || crate::mcp::control_error(&pane_id).is_some();
    let trusted = crate::api::trust::trusted(&state.key);
    let result = tauri::async_runtime::block_on(run_collection(&state.collection, &opts, environment, scopes, trusted, &make_client, agent_auth(state), &cancelled, &|_| {}));
    ctx.apis.finish(pane, &run_id);
    let r = result.map_err(|e| format!("{e:#}"))?;
    state.apply_changes(environment, &r.changes);
    state.save_cookies();
    let mut out = format!(
        "{} 通过，{} 失败{}{}，用时 {:.1} s{}\n",
        r.passed,
        r.failed,
        if r.skipped > 0 { format!("，{} 跳过", r.skipped) } else { String::new() },
        {
            let mut c = String::new();
            if r.assertions_passed + r.assertions_failed > 0 {
                c.push_str(&format!("；断言 {}/{}", r.assertions_passed, r.assertions_passed + r.assertions_failed));
            }
            if r.tests_passed + r.tests_failed > 0 {
                c.push_str(&format!("；测试 {}/{}", r.tests_passed, r.tests_passed + r.tests_failed));
            }
            c
        },
        r.total_ms / 1000.0,
        if r.stopped { "（提前停止：失败即停、脚本停止运行，或用户收回了控制）" } else { "" }
    );
    if !trusted {
        out.push_str("（集合未受信任：没有运行脚本，断言照常执行）\n");
    }
    let multi = r.items.iter().any(|i| i.iteration > 1);
    for (i, it) in r.items.iter().enumerate() {
        if i >= 300 {
            out.push_str(&format!("…（还有 {} 个结果未列出）\n", r.items.len() - i));
            break;
        }
        let mark = if it.skipped { "○" } else if it.passed { "✓" } else { "✗" };
        let status = match it.status {
            Some(c) if it.kind == "grpc" => format!("{c} {}", it.status_text.split(' ').next().unwrap_or("")),
            Some(c) => c.to_string(),
            None if it.skipped => "跳过".into(),
            None => "失败".into(),
        };
        let checks = [("断言", &it.assertions), ("测试", &it.tests)]
            .iter()
            .filter(|(_, l)| !l.is_empty())
            .map(|(n, l)| format!("{n} {}/{}", l.iter().filter(|t| t.passed).count(), l.len()))
            .collect::<Vec<_>>()
            .join("，");
        let stream = it.messages.map(|n| format!("  收到 {n} 条{}", it.ended.as_deref().map(|e| format!("（{}）", nexterm_api::runner::ended_label(e))).unwrap_or_default())).unwrap_or_default();
        out.push_str(&format!(
            "{mark} {}{}  {} {}  {:.0} ms{}{}  [{}]\n",
            if multi { format!("#{} ", it.iteration) } else { String::new() },
            it.name,
            it.method,
            status,
            it.ms,
            if checks.is_empty() { String::new() } else { format!("  {checks}") },
            stream,
            it.path
        ));
        if !it.passed && !it.skipped {
            for line in failure_lines(it).iter().take(8) {
                out.push_str(&format!("    {}\n", clip(&masked(line, &secret_list), 400, 0)));
            }
        }
    }
    Ok(out)
}

pub fn call(app: &AppHandle, name: &str, pane: &str, args: &Value) -> Result<String, String> {
    let ctx = app.try_state::<crate::AppContext>().ok_or("Nexterm 尚未初始化")?;
    let (state, session) = state_of(&ctx, pane)?;
    let env_arg = args.get("environment").and_then(Value::as_str).map(str::trim).filter(|e| !e.is_empty()).map(str::to_string);
    let environment = env_arg.or_else(|| session.api.as_ref().and_then(|a| a.environment.clone()).filter(|e| !e.is_empty()));
    match name {
        "api_list_requests" => {
            let snap = state.collection.snapshot().map_err(|e| format!("{e:#}"))?;
            let mut out = format!("集合「{}」（{}）\n", snap.name, snap.root);
            if snap.environments.is_empty() {
                out.push_str("环境：无\n");
            } else {
                let envs: Vec<String> = snap
                    .environments
                    .iter()
                    .map(|e| if snap.settings.protected_environments.contains(&e.name) { format!("{}（受保护）", e.name) } else { e.name.clone() })
                    .collect();
                out.push_str(&format!("环境：{}；默认：{}\n", envs.join("、"), environment.as_deref().unwrap_or("无")));
            }
            out.push('\n');
            tree_text(&snap.tree, 0, &mut out);
            Ok(out)
        }
        "api_get_request" => {
            let path = args.get("path").and_then(Value::as_str).ok_or("缺少 path")?;
            let f = state.collection.read(path).map_err(|e| format!("{e:#}"))?;
            Ok(clip(&serde_json::to_string_pretty(&f.node.to_json()).unwrap_or_default(), 20_000, 40_000))
        }
        "api_send" => {
            let max_body = args.get("max_body_chars").and_then(Value::as_u64).map(|n| n.clamp(200, 200_000) as usize).unwrap_or(BODY_HEAD + BODY_TAIL);
            let allow_risky = args.get("allow_risky").and_then(Value::as_bool).unwrap_or(false);
            let vars = args.get("variables").and_then(Value::as_object).cloned().unwrap_or_default();
            let (rel, item) = match (args.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()), args.get("request")) {
                (_, Some(req)) => (args.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()).unwrap_or("mcp-request.yml").to_string(), Some(adhoc_item(req)?)),
                (Some(p), None) => (p.to_string(), None),
                (None, None) => return Err("需要 path（已保存的请求）或 request（临时请求）".into()),
            };
            let opts = ItemOptions { limits: stream_limits(args), messages: out_messages(args), grpc_pool: None };
            send_one(app, &ctx, pane, &state, &rel, item, environment.as_deref(), &vars, allow_risky, max_body, opts)
        }
        "api_run" => run_folder(app, &ctx, pane, &state, environment.as_deref(), args),
        "api_save_request" => {
            let path = args.get("path").and_then(Value::as_str).map(str::trim).filter(|p| p.ends_with(".yml")).ok_or("path 需要以 .yml 结尾")?;
            let request = args.get("request").filter(|r| r.is_object()).ok_or("request 需要是对象")?;
            if nexterm_api::collection::file_kind(path) != nexterm_api::collection::FileKind::Request || path.ends_with(nexterm_api::collection::FOLDER_FILE) {
                return Err("只能保存请求文件".into());
            }
            let exists = state.collection.resolve(path).map_err(|e| format!("{e:#}"))?.is_file();
            let json = if exists {
                // Merge onto the file: keep its other fields.
                let mut cur = state.collection.read(path).map_err(|e| format!("{e:#}"))?.node.to_json();
                if let (Some(c), Some(r)) = (cur.as_object_mut(), request.as_object()) {
                    for (k, v) in r {
                        c.insert(k.clone(), v.clone());
                    }
                }
                cur
            } else {
                let mut base = nexterm_api::collection::new_request(
                    request.pointer("/info/name").and_then(Value::as_str).unwrap_or("request"),
                    if request.get("graphql").is_some() { ItemKind::Graphql } else { ItemKind::Http },
                    1000,
                )
                .to_json();
                if let (Some(c), Some(r)) = (base.as_object_mut(), request.as_object()) {
                    for (k, v) in r {
                        c.insert(k.clone(), v.clone());
                    }
                }
                base
            };
            state.collection.write(path, &json, None).map_err(|e| format!("{e:#}"))?;
            // Panes showing the collection reload (the watcher skips Nexterm's own writes).
            ctx.apis.touch(&state);
            if let Some(root) = ctx.apis.pane_root(pane) {
                use tauri::Emitter;
                let _ = app.emit("api-collection-changed", root.to_string_lossy().into_owned());
            }
            Ok(format!("已{}请求 {path}", if exists { "更新" } else { "新建" }))
        }
        _ => Err(format!("未知工具：{name}")),
    }
}
