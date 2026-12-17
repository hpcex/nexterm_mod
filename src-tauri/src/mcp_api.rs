//! MCP tools for API workbench panes: list the collection, read a request, send a saved or
//! ad-hoc request through the pane's route, run a folder, save a request.
//!
//! The agent must hold the pane (request_control). Requests use the pane's route (proxy, jump
//! host, node, saved session) and never change it. In a protected environment, requests that
//! change data (anything but GET / HEAD / OPTIONS) need `allow_risky`. Values of secret
//! variables are filled in by the backend and masked in everything returned. OAuth 2 browser
//! logins are not started from here (cached tokens only). Pausing or taking the pane back
//! cancels what the agent started.

use std::sync::Arc;

use nexterm_api::collection::{ItemKind, TreeNode};
use nexterm_api::http::{ClientConfig, ResponseBody};
use nexterm_api::run::{self, AuthHooks, RunInput};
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
            "description": "经窗格的网络路由发送 HTTP / GraphQL 请求：已保存的请求（path），或临时请求（request）。变量、认证由 Nexterm 填入（秘密值在返回内容里被遮盖）。返回状态、响应头、耗时和响应体（过长时截断）。受保护环境下除 GET / HEAD / OPTIONS 外的请求需要 allow_risky。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "path": { "type": "string", "description": "已保存请求的路径" },
                    "request": {
                        "type": "object",
                        "description": "临时请求：{ method, url, headers: {名称: 值}, body: 字符串, bodyType: json|text|xml|form-urlencoded }，或一个 OpenCollection 请求对象（含 http / graphql 块）。url 里可以用 {{变量}}。",
                    },
                    "environment": environment,
                    "variables": { "type": "object", "description": "只对这次请求有效的变量（覆盖其他作用域）" },
                    "allow_risky": { "type": "boolean", "description": "受保护环境下发送会修改数据的请求" },
                    "max_body_chars": { "type": "integer", "minimum": 200, "maximum": 200000, "description": "返回的响应体最多字符数，默认 64000" }
                },
                "required": ["pane"]
            }
        }),
        json!({
            "name": "api_run",
            "description": "按顺序运行一个文件夹（或整个集合）里的 HTTP / GraphQL 请求，返回每个请求的状态和耗时。受保护环境下需要 allow_risky。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": pane,
                    "folder": { "type": "string", "description": "文件夹路径，留空为整个集合" },
                    "environment": environment,
                    "allow_risky": { "type": "boolean" },
                    "stop_on_failure": { "type": "boolean", "description": "遇到失败（网络错误或 4xx / 5xx）就停止" }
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
    if req.get("http").is_some() || req.get("graphql").is_some() {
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

struct Sent {
    text: String,
    ok: bool,
    status: Option<u16>,
    ms: f64,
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
) -> Result<Sent, String> {
    let item_ctx = run::item_context(&state.collection, rel, item).map_err(|e| format!("{e:#}"))?;
    let method = item_ctx
        .item
        .pointer("/http/method")
        .or_else(|| item_ctx.item.pointer("/graphql/method"))
        .and_then(Value::as_str)
        .unwrap_or(if item_ctx.item.get("graphql").is_some() { "POST" } else { "GET" })
        .to_uppercase();
    if item_ctx.item.get("http").is_none() && item_ctx.item.get("graphql").is_none() {
        return Err(format!("{rel} 不是 HTTP / GraphQL 请求（gRPC / WebSocket 请求请在界面里运行）"));
    }
    let protected = state.collection.settings().protected_environments;
    if let Some(env) = environment {
        if protected.iter().any(|p| p == env) && !SAFE.contains(&method.as_str()) && !allow_risky {
            return Err(format!("环境「{env}」是受保护环境，{method} 请求可能修改数据。确认要这样做时设置 allow_risky: true。"));
        }
    }
    let (mut scopes, chain) = crate::api::commands::base_scopes(state, environment);
    for (k, v) in extra_vars {
        scopes.runtime.insert(k.clone(), v.clone());
    }
    let secrets = environment.map(|e| store::secrets(&state.key, e)).unwrap_or_default();
    let secret_list = secret_values(&secrets);
    let request_id = format!("mcp-{}", uuid::Uuid::new_v4().simple());
    let out = tauri::async_runtime::block_on(async {
        let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app: app.clone() });
        let connector = ctx.apis.connector(pane, sink).await.map_err(|e| format!("无法建立网络路由：{e:#}"))?;
        let mut client = ClientConfig::new(connector);
        client.cookies = Some(Arc::clone(&state.cookies));
        client.spill_dir = Some(crate::api::spill_dir());
        client.cancel = ctx.apis.start(pane, &request_id);
        crate::api::commands::tls_setup(state, &chain, &scopes, &mut client).map_err(|e| format!("{e:#}"))?;
        // No browser logins from the agent: cached OAuth 2 tokens only.
        let hooks = AuthHooks { oauth2: Arc::new(crate::api::oauth::CollectionTokens { key: state.key.clone() }), interactive: None };
        let setup = crate::api::commands::script_setup(state, rel, environment, nexterm_api::script::ExecutionMode::Standalone);
        let out = run::run_http(RunInput { ctx: item_ctx, scopes, client, auth: hooks, script: setup }).await;
        state.apply_changes(environment, &out.changes);
        Ok::<_, String>(out)
    });
    ctx.apis.finish(pane, &request_id);
    let out = out?;
    state.save_cookies();
    let s = &out.summary;
    let mut text = String::new();
    if let Some(req) = &s.request {
        let mut req_v = serde_json::to_value(req).unwrap_or(Value::Null);
        mask(&mut req_v, &secret_list);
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
    if let Some(e) = &s.error {
        let mut ev = Value::String(e.clone());
        mask(&mut ev, &secret_list);
        text.push_str(&format!("请求失败：{}\n", ev.as_str().unwrap_or("")));
        return Ok(Sent { text, ok: false, status: None, ms: s.total_ms });
    }
    let route = s.timeline.last().map(|e| e.route.clone()).unwrap_or_default();
    text.push_str(&format!("{} {} {}（{:.0} ms，{} 字节，{}）\n", s.http_version, s.status.unwrap_or(0), s.status_text, s.total_ms, s.body_size, route));
    for (k, v) in &s.headers {
        let mut vv = Value::String(v.clone());
        mask(&mut vv, &secret_list);
        text.push_str(&format!("{k}: {}\n", vv.as_str().unwrap_or("")));
    }
    text.push('\n');
    match out.response.as_ref().map(|r| &r.body) {
        Some(ResponseBody::Memory(b)) => {
            let ct = s.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.to_ascii_lowercase()).unwrap_or_default();
            let textual = ct.contains("json") || ct.contains("text") || ct.contains("xml") || ct.contains("javascript") || ct.contains("x-www-form") || std::str::from_utf8(b).is_ok() || crate::api::live::textual(&ct, b);
            if b.is_empty() {
                text.push_str("（空响应体）");
            } else if textual {
                // In its charset (Content-Type, the document's declaration, or a guess such as GBK).
                let raw_ct = s.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str());
                let mut body = Value::String(nexterm_api::charset::decode(raw_ct, b));
                mask(&mut body, &secret_list);
                let body = body.as_str().unwrap_or("").to_string();
                // Pretty JSON reads better.
                let body = serde_json::from_str::<Value>(&body).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()).unwrap_or(body);
                let head = BODY_HEAD.min(max_body / 4).max(200);
                text.push_str(&clip(&body, head, max_body.saturating_sub(head)));
            } else {
                text.push_str(&format!("（二进制响应体，{} 字节，Content-Type: {}）", b.len(), if ct.is_empty() { "未知" } else { &ct }));
            }
        }
        Some(ResponseBody::File { size, .. }) => text.push_str(&format!("（响应体很大：{size} 字节，未返回内容）")),
        None => {}
    }
    let ok = s.status.is_some_and(|c| c < 400);
    Ok(Sent { text, ok, status: s.status, ms: s.total_ms })
}

fn requests_under(node: &TreeNode, folder: &str, out: &mut Vec<(String, String)>) {
    for c in &node.children {
        if c.kind == ItemKind::Folder {
            requests_under(c, folder, out);
        } else if matches!(c.kind, ItemKind::Http | ItemKind::Graphql) && (folder.is_empty() || c.path.starts_with(&format!("{folder}/"))) {
            out.push((c.path.clone(), c.name.clone()));
        }
    }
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
            let sent = send_one(app, &ctx, pane, &state, &rel, item, environment.as_deref(), &vars, allow_risky, max_body)?;
            Ok(sent.text)
        }
        "api_run" => {
            let folder = args.get("folder").and_then(Value::as_str).unwrap_or("").trim_matches('/').to_string();
            let allow_risky = args.get("allow_risky").and_then(Value::as_bool).unwrap_or(false);
            let stop = args.get("stop_on_failure").and_then(Value::as_bool).unwrap_or(false);
            let snap = state.collection.snapshot().map_err(|e| format!("{e:#}"))?;
            let mut list = Vec::new();
            requests_under(&snap.tree, &folder, &mut list);
            if list.is_empty() {
                return Err("这里没有 HTTP / GraphQL 请求".into());
            }
            let mut out = String::new();
            let (mut passed, mut failed) = (0, 0);
            for (path, name) in list {
                if crate::mcp::control_error(pane).is_some() {
                    out.push_str("（用户收回了控制，已停止）\n");
                    break;
                }
                match send_one(app, &ctx, pane, &state, &path, None, environment.as_deref(), &Map::new(), allow_risky, 2_000) {
                    Ok(s) => {
                        if s.ok {
                            passed += 1;
                        } else {
                            failed += 1;
                        }
                        out.push_str(&format!("{} {}  {}  {:.0} ms\n", if s.ok { "✓" } else { "✗" }, name, s.status.map(|c| c.to_string()).unwrap_or_else(|| "失败".into()), s.ms));
                        if !s.ok {
                            out.push_str(&format!("    {}\n", s.text.lines().take(3).collect::<Vec<_>>().join(" | ")));
                        }
                        if !s.ok && stop {
                            break;
                        }
                    }
                    Err(e) => {
                        failed += 1;
                        out.push_str(&format!("✗ {name}  {e}\n"));
                        if stop {
                            break;
                        }
                    }
                }
            }
            Ok(format!("通过 {passed}，失败 {failed}\n{out}"))
        }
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
            ctx.apis.touch(&state);
            Ok(format!("已{}请求 {path}", if exists { "更新" } else { "新建" }))
        }
        _ => Err(format!("未知工具：{name}")),
    }
}
