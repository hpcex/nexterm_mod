//! Between the crate's types and what the prelude (`js/prelude.js`) works with: the request and
//! response as Bruno's scripts see them, the run's result back into a [`ScriptOutcome`], and the
//! changes a pre-request script made into the [`Draft`].

use std::time::Instant;

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::engine::JobOutput;
use super::{
    ActionError, ActionsOutcome, AssertionResult, ConsoleEntry, FlowControl, LogLevel, NextRequest, RequestInfo, ResponseView, ScopeChanges,
    ScriptEnv, ScriptError, ScriptOutcome, TestResult, VarChanges,
};
use crate::http::{HttpResponse, ResponseBody};
use crate::model::{str_of, Body, KeyValue, MultipartEntry};
use crate::prepare::{decomment_json, form_urlencode, BodyView, Draft, PartView, Prepared};
use crate::vars::Scopes;

// ---------------------------------------------------------------- request

/// `req.getAuthMode()` for an effective auth (Bruno's names).
pub(crate) fn auth_mode(auth: &Value) -> String {
    match auth.get("type").and_then(Value::as_str) {
        None | Some("none") | Some("inherit") => "none".into(),
        Some(t) => t.to_string(),
    }
}

/// What Bruno's `prepareRequest` puts on the request before the pre-request script runs, so the
/// script sees it and can change it: the default `content-type` of the body, the bearer token and
/// an API key header. The same values `prepare::finalize` would add.
pub(crate) fn apply_prepare_defaults(draft: &mut Draft) {
    let default_ct = match &draft.body {
        Body::Raw { kind, .. } => Some(match kind.as_str() {
            "json" => "application/json",
            "xml" => "application/xml",
            "sparql" => "application/sparql-query",
            _ => "text/plain",
        }),
        Body::FormUrlEncoded(_) => Some("application/x-www-form-urlencoded"),
        Body::Multipart(_) => Some("multipart/form-data"),
        Body::Graphql { .. } => Some("application/json"),
        Body::File { .. } | Body::None => None,
    };
    if let Some(ct) = default_ct {
        if draft.header("content-type").is_none() {
            draft.headers.push(KeyValue { name: "content-type".into(), value: ct.into(), disabled: false });
        }
    }
    // A file body's own type replaces the header (prepare-request.js, like `finalize`).
    if let Body::File { content_type, .. } = &draft.body {
        if !content_type.is_empty() {
            let ct = content_type.clone();
            draft.set_header("content-type", &ct);
        }
    }
    let field = |k: &str| str_of(draft.auth.get(k));
    match draft.auth.get("type").and_then(Value::as_str) {
        Some("bearer") => {
            let value = format!("Bearer {}", field("token"));
            draft.set_header("Authorization", &value);
            draft.auth = Value::Null;
        }
        Some("apikey") => {
            let key = field("key");
            let query = matches!(draft.auth.get("placement").and_then(Value::as_str), Some("query" | "queryparams"));
            if !key.is_empty() && !query {
                let value = field("value");
                draft.set_header(&key, &value);
                draft.auth = Value::Null;
            }
        }
        _ => {}
    }
}

/// The body as `req.getBody({ raw: true })` returns it before the request is sent.
fn draft_body(body: &Body) -> Option<Value> {
    match body {
        Body::None | Body::File { .. } => None,
        Body::Raw { kind, data } => Some(Value::String(if kind == "json" { decomment_json(data) } else { data.clone() })),
        Body::FormUrlEncoded(fields) => {
            Some(Value::Array(fields.iter().filter(|f| !f.disabled).map(|f| json!({ "name": f.name, "value": f.value, "enabled": true })).collect()))
        }
        Body::Multipart(parts) => Some(Value::Array(
            parts
                .iter()
                .map(|p| {
                    let value = if p.kind == "file" { json!(p.values) } else { json!(p.values.first().cloned().unwrap_or_default()) };
                    let mut o = json!({ "name": p.name, "type": p.kind, "value": value, "enabled": true });
                    if let Some(ct) = &p.content_type {
                        o["contentType"] = json!(ct);
                    }
                    o
                })
                .collect(),
        )),
        Body::Graphql { query, variables } => {
            let vars = if variables.trim().is_empty() { "{}".to_string() } else { decomment_json(variables) };
            Some(json!({ "query": query, "variables": vars }))
        }
    }
}

pub(crate) fn info_from_draft(d: &Draft) -> RequestInfo {
    RequestInfo {
        method: d.method.clone(),
        url: d.url.clone(),
        headers: d.headers.iter().filter(|h| !h.disabled).map(|h| (h.name.clone(), h.value.clone())).collect(),
        body: draft_body(&d.body),
        timeout_ms: d.settings.timeout_ms,
        max_redirects: d.settings.max_redirects,
        path_params: d.path_params.clone(),
        auth_mode: auth_mode(&d.auth),
    }
}

pub(crate) fn info_from_prepared(p: &Prepared, d: &Draft) -> RequestInfo {
    let body = match &p.view.body {
        BodyView::None | BodyView::File { .. } => None,
        BodyView::Text { text } => Some(Value::String(text.clone())),
        BodyView::Base64 { data } => Some(Value::String(data.clone())),
        BodyView::Form { fields } => {
            Some(Value::String(fields.iter().map(|f| format!("{}={}", form_urlencode(&f.name), form_urlencode(&f.value))).collect::<Vec<_>>().join("&")))
        }
        BodyView::Multipart { parts } => Some(Value::Array(
            parts
                .iter()
                .map(|part| match part {
                    PartView::Text { name, value, .. } => json!({ "name": name, "type": "text", "value": value, "enabled": true }),
                    PartView::File { name, file_path, .. } => json!({ "name": name, "type": "file", "value": [file_path], "enabled": true }),
                })
                .collect(),
        )),
    };
    RequestInfo {
        method: p.view.method.clone(),
        url: p.view.url.clone(),
        headers: p.request.headers.clone(),
        body,
        timeout_ms: p.settings.timeout_ms,
        max_redirects: p.settings.max_redirects,
        path_params: d.path_params.clone(),
        auth_mode: auth_mode(&d.auth),
    }
}

fn request_json(info: &RequestInfo, env: &ScriptEnv) -> Value {
    let mut o = json!({
        "url": info.url,
        "method": info.method,
        "headers": info.headers,
        "timeout": info.timeout_ms,
        "maxRedirects": info.max_redirects,
        "name": env.request_name,
        "pathParams": info.path_params.iter().map(|p| json!({ "name": p.name, "value": p.value, "type": "path", "enabled": !p.disabled })).collect::<Vec<_>>(),
        "tags": env.request_tags,
        "authMode": info.auth_mode,
    });
    if let Some(b) = &info.body {
        o["body"] = b.clone();
    }
    o
}

// ---------------------------------------------------------------- response

/// The `charset` of a `Content-Type` (Bruno's pattern).
fn charset_of(content_type: &str) -> Option<&str> {
    let lower = content_type.to_ascii_lowercase();
    let i = lower.find("charset=")? + "charset=".len();
    let rest = &content_type[i..];
    let end = rest.find(|c: char| "()<>@,;:\"/[]?.=".contains(c) || c.is_whitespace()).unwrap_or(rest.len());
    // Bruno's class stops at `.` and `/` too, which no charset label needs.
    let label = &rest[..end];
    (!label.is_empty()).then_some(label)
}

pub(crate) fn decode_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let encoding = content_type.and_then(charset_of).and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes())).unwrap_or(encoding_rs::UTF_8);
    encoding.decode(bytes).0.into_owned()
}

pub(crate) fn view_from_http(resp: &HttpResponse, max_body: usize) -> std::io::Result<ResponseView> {
    let body = match &resp.body {
        ResponseBody::Memory(b) => b[..b.len().min(max_body)].to_vec(),
        ResponseBody::File { path, .. } => {
            use std::io::Read;
            let mut buf = Vec::new();
            std::fs::File::open(path)?.take(max_body as u64).read_to_end(&mut buf)?;
            buf
        }
    };
    Ok(ResponseView {
        status: resp.status,
        status_text: resp.status_text.clone(),
        headers: resp.headers.clone(),
        truncated: resp.body_size > body.len() as u64,
        body,
        body_size: resp.body_size,
        response_time_ms: resp.total_ms,
        url: resp.url.clone(),
        parse_json: true,
    })
}

/// Response headers keyed by lower-case name, as axios gives them: `set-cookie` a list, other
/// repeated headers joined with `, `.
fn header_object(headers: &[(String, String)]) -> Value {
    let mut out = Map::new();
    for (k, v) in headers {
        let key = k.to_ascii_lowercase();
        if key == "set-cookie" {
            match out.entry(key).or_insert_with(|| Value::Array(Vec::new())) {
                Value::Array(a) => a.push(Value::String(v.clone())),
                _ => unreachable!(),
            }
        } else {
            let joined = match out.get(&key) {
                Some(Value::String(prev)) => format!("{prev}, {v}"),
                _ => v.clone(),
            };
            out.insert(key, Value::String(joined));
        }
    }
    Value::Object(out)
}

pub(crate) fn response_to_json(view: &ResponseView) -> Value {
    let text = view.text();
    let data = if view.parse_json {
        serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or(Value::String(text))
    } else {
        Value::String(text)
    };
    json!({
        "status": view.status,
        "statusText": view.status_text,
        "headers": header_object(&view.headers),
        "data": data,
        "duration": view.response_time_ms,
        "size": view.body_size,
    })
}

fn response_json(view: &ResponseView) -> Value {
    json!({
        "status": view.status,
        "statusText": view.status_text,
        "headers": view.headers,
        "body": view.text(),
        "bodySize": view.body_size,
        "responseTime": view.response_time_ms,
        "url": view.url,
        "disableParsingJson": !view.parse_json,
    })
}

// ---------------------------------------------------------------- init

fn scopes_json(s: &Scopes) -> Value {
    json!({
        "global": s.global,
        "collection": s.collection,
        "environment": s.environment,
        "folder": s.folder,
        "request": s.request,
        "oauth2": s.oauth2,
        "runtime": s.runtime,
        "processEnv": s.process_env,
    })
}

pub(crate) fn init_json(phase: &str, env: &ScriptEnv, request: Option<&RequestInfo>, response: Option<&ResponseView>, assertions: &[AssertionResult]) -> Value {
    json!({
        "phase": phase,
        "vars": scopes_json(&env.scopes),
        "envName": env.env_name,
        "globalEnvName": env.global_env_name,
        "collectionName": env.collection_name,
        "collectionPath": env.collection_dir.as_ref().map(|d| d.to_string_lossy().into_owned()),
        "executionMode": env.execution_mode.as_str(),
        "trusted": env.trusted,
        "request": request.map(|r| request_json(r, env)),
        "response": response.map(response_json),
        "assertionResults": assertions.iter().map(|a| json!({
            "status": if a.passed { "pass" } else { "fail" },
            "lhsExpr": a.lhs_expr,
            "rhsExpr": a.rhs_expr,
            "operator": a.operator,
            "rhsOperand": a.rhs_operand,
            "error": a.error,
        })).collect::<Vec<_>>(),
    })
}

// ---------------------------------------------------------------- results

/// Equal as JavaScript sees them (numbers by value, so `1` and `1.0` match).
fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| json_eq(p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| json_eq(v, w))),
        _ => a == b,
    }
}

fn diff(before: &Map<String, Value>, after: Option<&Value>) -> ScopeChanges {
    let Some(Value::Object(after)) = after else { return ScopeChanges::default() };
    let mut c = ScopeChanges::default();
    for (k, v) in after {
        if !before.get(k).is_some_and(|b| json_eq(b, v)) {
            c.set.insert(k.clone(), v.clone());
        }
    }
    for k in before.keys() {
        if !after.contains_key(k) {
            c.deleted.push(k.clone());
        }
    }
    c
}

fn var_changes(before: &Scopes, state: &Value) -> VarChanges {
    let vars = state.get("vars");
    let scope = |name: &str| vars.and_then(|v| v.get(name));
    VarChanges {
        runtime: diff(&before.runtime, scope("runtime")),
        environment: diff(&before.environment, scope("environment")),
        collection: diff(&before.collection, scope("collection")),
        global: diff(&before.global, scope("global")),
        request: diff(&before.request, scope("request")),
        folder: diff(&before.folder, scope("folder")),
        persist: state.get("persist").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
    }
}

fn dropped_note(out: &mut Vec<ConsoleEntry>, dropped: usize) {
    if dropped > 0 {
        out.push(ConsoleEntry {
            level: LogLevel::Warn,
            text: format!("还有 {dropped} 条控制台输出超出上限，未保留"),
            args: None,
            time: chrono::Utc::now().timestamp_millis(),
        });
    }
}

/// The outcome of a script run, and the prelude's whole `result()` (the request a pre-request
/// script left is its `request`, prelude `exportRequest`; a gRPC Before Call Start hook's metadata
/// its `grpcMetadata`).
pub(crate) fn outcome(out: JobOutput, env: &ScriptEnv, started: Instant) -> (ScriptOutcome, Option<Value>) {
    let mut o = ScriptOutcome { logs: out.logs, unresolved: out.unresolved, error: out.error, ..Default::default() };
    dropped_note(&mut o.logs, out.dropped_logs);
    let state = out.state;
    if let Some(state) = &state {
        o.tests = state
            .get("tests")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|t| TestResult {
                        name: str_of(t.get("description")),
                        passed: t.get("status").and_then(Value::as_str) == Some("pass"),
                        error: t.get("error").and_then(Value::as_str).map(str::to_string),
                        actual: t.get("actual").cloned(),
                        expected: t.get("expected").cloned(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        o.changes = var_changes(&env.scopes, state);
        o.flow = FlowControl {
            next_request: state.get("next").and_then(|n| match n.get("value") {
                None => None,
                Some(Value::Null) => Some(NextRequest::Stop),
                Some(Value::String(s)) => Some(NextRequest::Name(s.clone())),
                Some(other) => Some(NextRequest::Name(other.to_string())),
            }),
            skip_request: state.get("skip").and_then(Value::as_bool).unwrap_or(false),
            stop_execution: state.get("stop").and_then(Value::as_bool).unwrap_or(false),
        };
        o.oauth2_reset = state.get("oauth2Reset").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        o.visualize = state.get("visualize").cloned();
        o.response_body = state.get("responseBody").map(|b| b.get("value").cloned().unwrap_or(Value::Null));
    }
    o.duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    (o, state)
}

fn warn(outcome: &mut ScriptOutcome, text: String) {
    outcome.logs.push(ConsoleEntry { level: LogLevel::Warn, text, args: None, time: chrono::Utc::now().timestamp_millis() });
}

fn form_fields(value: &Value) -> Vec<KeyValue> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter(|i| i.get("enabled").and_then(Value::as_bool) != Some(false))
            .map(|i| KeyValue { name: str_of(i.get("name")), value: str_of(i.get("value")), disabled: false })
            .collect(),
        Value::Object(o) => {
            let mut out = Vec::new();
            for (k, v) in o {
                match v {
                    Value::Null => {}
                    Value::Array(a) => out.extend(a.iter().map(|x| KeyValue { name: k.clone(), value: str_of(Some(x)), disabled: false })),
                    other => out.push(KeyValue { name: k.clone(), value: str_of(Some(other)), disabled: false }),
                }
            }
            out
        }
        other => vec![KeyValue { name: str_of(Some(other)), value: String::new(), disabled: false }],
    }
}

fn multipart(value: &Value) -> Vec<MultipartEntry> {
    let text = |name: String, v: &Value| MultipartEntry { name, kind: "text".into(), values: vec![str_of(Some(v))], content_type: None };
    match value {
        Value::Array(items) => items
            .iter()
            .filter(|i| i.get("enabled").and_then(Value::as_bool) != Some(false))
            .map(|i| {
                let kind = i.get("type").and_then(Value::as_str).unwrap_or("text").to_string();
                let values = match i.get("value") {
                    Some(Value::Array(a)) => a.iter().map(|x| str_of(Some(x))).collect(),
                    other => vec![str_of(other)],
                };
                MultipartEntry {
                    name: str_of(i.get("name")),
                    kind,
                    values,
                    content_type: i.get("contentType").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
                }
            })
            .collect(),
        Value::Object(o) => o.iter().map(|(k, v)| text(k.clone(), v)).collect(),
        other => vec![text(String::new(), other)],
    }
}

fn graphql_body(value: &Value) -> Body {
    Body::Graphql {
        query: str_of(value.get("query")),
        variables: match value.get("variables") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
        },
    }
}

/// The body a pre-request script set, in the draft's terms: what axios would send for it under the
/// request's `content-type`.
fn script_body(draft: &Draft, body: &Value, outcome: &mut ScriptOutcome) -> Option<Body> {
    let ct = draft.header("content-type").unwrap_or("").to_ascii_lowercase();
    let raw_kind = || match &draft.body {
        Body::Raw { kind, .. } => kind.clone(),
        _ if ct.contains("json") => "json".into(),
        _ if ct.contains("xml") => "xml".into(),
        _ => "text".into(),
    };
    Some(match body.get("kind").and_then(Value::as_str)? {
        "none" => Body::None,
        "string" => {
            let data = str_of(body.get("value"));
            // A GraphQL request whose script set `{ query, variables }` (stringified under the JSON
            // content type) stays a GraphQL body.
            let graphql = (draft.graphql || matches!(draft.body, Body::Graphql { .. }))
                .then(|| serde_json::from_str::<Value>(&data).ok())
                .flatten()
                .filter(|v| v.get("query").is_some_and(Value::is_string));
            match graphql {
                Some(v) => graphql_body(&v),
                None => Body::Raw { kind: raw_kind(), data },
            }
        }
        "binary" => {
            let bytes = base64::engine::general_purpose::STANDARD.decode(str_of(body.get("base64"))).unwrap_or_default();
            let data = match String::from_utf8(bytes) {
                Ok(s) => s,
                Err(e) => {
                    warn(outcome, "脚本设置的二进制请求体不是 UTF-8 文本，暂不支持原样发送，已按文本转换".into());
                    String::from_utf8_lossy(e.as_bytes()).into_owned()
                }
            };
            Body::Raw { kind: raw_kind(), data }
        }
        "json" => {
            let value = body.get("value").cloned().unwrap_or(Value::Null);
            if ct.contains("application/x-www-form-urlencoded") {
                Body::FormUrlEncoded(form_fields(&value))
            } else if ct.starts_with("multipart/") {
                Body::Multipart(multipart(&value))
            } else if (draft.graphql || matches!(draft.body, Body::Graphql { .. })) && value.get("query").is_some() {
                graphql_body(&value)
            } else {
                Body::Raw { kind: "json".into(), data: value.to_string() }
            }
        }
        _ => return None,
    })
}

/// What a pre-request script changed of the request (prelude `exportRequest`) into the draft.
pub(crate) fn apply_request(draft: &mut Draft, req: &Value, outcome: &mut ScriptOutcome) {
    if let Some(url) = req.get("url").and_then(Value::as_str) {
        draft.url = url.to_string();
    }
    if let Some(method) = req.get("method").and_then(Value::as_str).filter(|m| !m.trim().is_empty()) {
        draft.method = method.trim().to_uppercase();
    }
    if let Some(headers) = req.get("headers").and_then(Value::as_array) {
        draft.headers = headers
            .iter()
            .filter_map(|p| Some(KeyValue { name: p.get(0)?.as_str()?.to_string(), value: p.get(1)?.as_str()?.to_string(), disabled: false }))
            .collect();
    }
    if let Some(body) = req.get("body") {
        if let Some(b) = script_body(draft, body, outcome) {
            draft.body = b;
        }
    }
    if let Some(t) = req.get("timeout").and_then(Value::as_f64).filter(|t| t.is_finite() && *t >= 0.0) {
        draft.settings.timeout_ms = t as u64;
    }
    if let Some(m) = req.get("maxRedirects").and_then(Value::as_f64).filter(|m| m.is_finite() && *m >= 0.0) {
        draft.settings.max_redirects = m as u32;
        draft.settings.follow_redirects = m >= 1.0;
    }
    // Bruno drops deleted headers at send time, defaults included (`applyOmitHeaders`).
    for name in req.get("headersToDelete").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty() || lower == "host" || draft.settings.omit_headers.contains(&lower) {
            continue;
        }
        draft.settings.omit_headers.push(lower);
    }
    outcome.disable_response_json = req.get("disableParsingResponseJson").and_then(Value::as_bool).unwrap_or(false);
}

pub(crate) fn assertion_results(out: JobOutput, list: &[Value]) -> Vec<AssertionResult> {
    let results = out.input_result.as_ref().and_then(Value::as_array);
    match results {
        Some(results) => results
            .iter()
            .map(|r| AssertionResult {
                lhs_expr: str_of(r.get("lhsExpr")),
                rhs_expr: str_of(r.get("rhsExpr")),
                operator: str_of(r.get("operator")),
                rhs_operand: str_of(r.get("rhsOperand")),
                passed: r.get("status").and_then(Value::as_str) == Some("pass"),
                error: r.get("error").and_then(Value::as_str).map(str::to_string),
            })
            .collect(),
        None => {
            let message = out.error.as_ref().map(ScriptError::to_string).unwrap_or_else(|| "断言没有运行".into());
            list.iter()
                .map(|a| AssertionResult {
                    lhs_expr: str_of(a.get("lhsExpr")),
                    rhs_expr: str_of(a.get("rhsExpr")),
                    operator: String::new(),
                    rhs_operand: String::new(),
                    passed: false,
                    error: Some(message.clone()),
                })
                .collect()
        }
    }
}

pub(crate) fn actions_outcome(out: JobOutput, env: &ScriptEnv) -> ActionsOutcome {
    let mut errors: Vec<ActionError> = out
        .input_result
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| a.iter().map(|e| ActionError { name: str_of(e.get("name")), message: str_of(e.get("message")) }).collect())
        .unwrap_or_default();
    if let Some(e) = &out.error {
        errors.push(ActionError { name: String::new(), message: e.to_string() });
    }
    let changes = out.state.as_ref().map(|s| var_changes(&env.scopes, s)).unwrap_or_default();
    let mut logs = out.logs;
    dropped_note(&mut logs, out.dropped_logs);
    ActionsOutcome { changes, errors, logs }
}
