//! Running one HTTP / GraphQL request end to end: draft, pre-request scripts, interpolation,
//! auth, the exchange, then post-response scripts, assertions, actions and tests. The app, the
//! MCP tools, the collection runner and the command line all go through here.

use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::Serialize;
use serde_json::{Map, Value};

use std::sync::Arc;

use crate::auth::{self, AuthContext, OAuth2Interactive, OAuth2Store};
use crate::collection::{Collection, FOLDER_FILE, ROOT_FILE};
use crate::http::{execute, ClientConfig, Exchange, HttpResponse};
use crate::model::Environment;
use crate::prepare::{self, ItemContext, RequestView};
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

/// `process.env`: this machine's environment, the collection's `.env` and the environment's
/// `dotEnvFilePath` (later ones win).
pub fn process_env(collection_dir: &Path, chain: &[Environment]) -> Map<String, Value> {
    let mut env: Map<String, Value> = std::env::vars().map(|(k, v)| (k, Value::String(v))).collect();
    if let Ok(text) = std::fs::read_to_string(collection_dir.join(".env")) {
        env.extend(parse_dotenv(&text));
    }
    for e in chain {
        if let Some(p) = e.dot_env_file_path.as_deref().filter(|p| !p.trim().is_empty()) {
            let path = collection_dir.join(p);
            if let Ok(text) = std::fs::read_to_string(path) {
                env.extend(parse_dotenv(&text));
            }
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

pub struct RunOutput {
    pub summary: RunSummary,
    pub response: Option<HttpResponse>,
}

fn summary_of(request: Option<RequestView>, unresolved: Vec<String>, response: Option<&HttpResponse>, error: Option<String>) -> RunSummary {
    RunSummary {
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

/// Sends an HTTP / GraphQL request.
pub async fn run_http(input: RunInput) -> RunOutput {
    let RunInput { ctx, scopes, mut client, auth: hooks } = input;
    let Some(draft) = prepare::draft(&ctx) else {
        return RunOutput { summary: summary_of(None, vec![], None, Some("不是 HTTP / GraphQL 请求".into())), response: None };
    };
    let scopes = prepare::scopes(&ctx, &scopes);
    let mut interp = Interpolator::new(&scopes);
    let prepared = match prepare::finalize(&draft, &mut interp, &ctx.collection_dir) {
        Ok(p) => p,
        Err(e) => return RunOutput { summary: summary_of(None, interp.take_unresolved(), None, Some(format!("{e:#}"))), response: None },
    };
    let s = &prepared.settings;
    if s.timeout_ms > 0 {
        client.timeout = Some(Duration::from_millis(s.timeout_ms));
    }
    client.follow_redirects = s.follow_redirects;
    client.max_redirects = s.max_redirects;
    client.forward_authorization = s.forward_authorization_header;
    client.http_version = s.http_version.clone();
    client.omit_headers.extend(s.omit_headers.iter().cloned());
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
                return RunOutput { summary: summary_of(Some(prepared.view), prepared.unresolved, None, Some(format!("认证失败：{e:#}"))), response: None };
            }
        }
    }
    // The view shows what was really sent (signature, token).
    let mut view = prepared.view.clone();
    view.url = request.url.clone();
    view.headers = request.headers.iter().map(|(k, v)| prepare::NameValue { name: k.clone(), value: v.clone() }).collect();
    match execute(&client, request, challenge).await {
        Ok(mut resp) => {
            if !token_exchanges.is_empty() {
                token_exchanges.append(&mut resp.exchanges);
                resp.exchanges = token_exchanges;
            }
            let summary = summary_of(Some(view), prepared.unresolved, Some(&resp), None);
            RunOutput { summary, response: Some(resp) }
        }
        Err(e) => RunOutput { summary: summary_of(Some(view), prepared.unresolved, None, Some(format!("{e:#}"))), response: None },
    }
}
