//! Scripts, assertions and post-response variables, run the way Bruno runs them in Safe Mode
//! (`bruno-js`, QuickJS): the same `bru` / `req` / `res` API, `test()` with chai, the libraries
//! Safe Mode offers to `require()`, the same order of collection / folder / request scripts, and
//! the same assertion operators and value rules.
//!
//! Each run gets a fresh QuickJS context on a thread of its own (`engine.rs`), with limits on
//! memory, stack, JavaScript execution time and total time. Scripts have no file, network or
//! process access: `require('./x.js')` reads only inside the collection folder, and
//! `bru.sendRequest` / `axios`, `bru.runRequest` and the cookie jar go through [`ScriptHooks`]
//! the caller provides (the same engine and route as the request itself).
//!
//! Order of a request (Bruno's `runRequest` in `bruno-electron/src/ipc/network/index.js`):
//! 1. [`run_before_request`] on the [`Draft`]; an error stops the request;
//! 2. `prepare::finalize`, send;
//! 3. [`run_actions`] (post-response variables), then [`run_after_response`];
//! 4. [`run_assertions`], then [`run_tests`] (which sees the assertion results).
//!
//! Each step's [`VarChanges`] must be applied (see [`VarChanges::apply_to`]) before the next one
//! is run. [`ordered_blocks`] gives the code blocks of a phase in Bruno's order, and
//! [`merged_actions`] the post-response variables of collection, folders and request.
//!
//! gRPC requests have hooks of their own instead ([`run_grpc_hook`], `grpc.rs`): before the call
//! starts, before each message is sent, after each message arrives and after the call ended, with
//! `bru.grpc.request` / `bru.grpc.response`.
//!
//! The API itself is JavaScript (`js/prelude.js`, adapted from Bruno's MIT sources); Rust gives it
//! native functions for console output, timers, host calls, `{{variable}}` interpolation (the
//! crate's [`crate::vars::Interpolator`]), cookies, randomness, local modules and JWT signatures.
//! Libraries, loaded the first time a script uses them (`js/vendor`, rebuilt with
//! `js/vendor/build.mjs`, licenses in `js/vendor/LICENSES.txt`): chai (+ chai-string and Bruno's
//! `json` / `jsonSchema` / `jsonBody`), moment, crypto-js, tv4, ajv + ajv-formats, buffer, uuid,
//! nanoid and `@usebruno/query` (`res('path')`). `axios` and `bru.sendRequest` share the send
//! hook, `jsonwebtoken` is signed natively (`jwt.rs`), `atob` / `btoa` / `path` / `crypto` are
//! small built-ins.

mod convert;
mod cookies;
mod engine;
mod grpc;
mod jwt;
mod order;

#[cfg(test)]
mod tests;

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::http::{HttpResponse, OutgoingRequest};
use crate::model::{Action, Assertion, Param};
use crate::prepare::{Draft, Prepared};
use crate::vars::Scopes;

pub use cookies::{JarCookies, ScriptCookie, ScriptCookies};
pub use grpc::{grpc_blocks, grpc_method_type, run_grpc_hook, GrpcCallEnd, GrpcHook, GrpcScriptContext, GrpcScriptMessage};
pub use order::{merged_actions, order_levels, ordered_blocks, ScriptFlow, ScriptPhase};

/// Which level of the collection a block of script code belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptLevel {
    Collection,
    Folder,
    Request,
}

/// Where a block of script code comes from: for error locations, `__filename` and `__dirname`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptOrigin {
    pub level: ScriptLevel,
    /// The file, relative to the collection folder with `/`: `opencollection.yml`,
    /// `users/folder.yml`, `users/create-user.yml`.
    pub file: String,
}

impl ScriptOrigin {
    pub fn collection() -> Self {
        Self { level: ScriptLevel::Collection, file: "opencollection.yml".into() }
    }

    pub fn folder(file: impl Into<String>) -> Self {
        Self { level: ScriptLevel::Folder, file: file.into() }
    }

    pub fn request(file: impl Into<String>) -> Self {
        Self { level: ScriptLevel::Request, file: file.into() }
    }
}

/// Limits of one run.
#[derive(Debug, Clone)]
pub struct ScriptLimits {
    /// QuickJS heap, bytes.
    pub memory: usize,
    /// QuickJS stack, bytes.
    pub stack: usize,
    /// Time spent running JavaScript (not waiting for timers or requests).
    pub cpu_time: Duration,
    /// The whole run, waiting included. `None`: no limit (cancel to stop).
    pub wall_time: Option<Duration>,
    /// Console entries kept; later ones are counted, not stored.
    pub max_logs: usize,
    /// Bytes of a response body a script sees (`bru.sendRequest` responses).
    pub max_body: usize,
}

impl Default for ScriptLimits {
    fn default() -> Self {
        Self {
            memory: 256 * 1024 * 1024,
            stack: 4 * 1024 * 1024,
            cpu_time: Duration::from_secs(30),
            wall_time: Some(Duration::from_secs(300)),
            max_logs: 5000,
            max_body: 32 * 1024 * 1024,
        }
    }
}

/// How the request is being run (`req.getExecutionMode()`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionMode {
    #[default]
    Standalone,
    Runner,
    Cli,
}

impl ExecutionMode {
    fn as_str(self) -> &'static str {
        match self {
            ExecutionMode::Standalone => "standalone",
            ExecutionMode::Runner => "runner",
            ExecutionMode::Cli => "cli",
        }
    }
}

/// What a script can see of its surroundings.
#[derive(Debug, Clone, Default)]
pub struct ScriptEnv {
    /// All variable scopes of the request (see `prepare::scopes`).
    pub scopes: Scopes,
    /// Selected environment (`bru.getEnvName()`).
    pub env_name: Option<String>,
    pub global_env_name: Option<String>,
    pub collection_name: String,
    /// Root for `require('./…')`, `bru.cwd()`, `__dirname`. `None`: local modules unavailable.
    pub collection_dir: Option<PathBuf>,
    pub request_name: String,
    pub request_tags: Vec<String>,
    pub execution_mode: ExecutionMode,
    pub limits: ScriptLimits,
    /// Cancels the run (the request was cancelled). Dropping the returned future does too.
    pub cancel: CancellationToken,
    /// The collection is trusted. Otherwise assertion and post-response variable expressions only
    /// read `req`, `res` and the variables: `bru` is read-only, `require` / `axios` throw, and a
    /// post-response variable only sets itself (never a global one).
    pub trusted: bool,
}

/// A request a script sends (`bru.sendRequest`, `axios`), for [`ScriptHooks::send_request`].
#[derive(Debug, Clone)]
pub struct ScriptHttpRequest {
    pub request: OutgoingRequest,
    /// `timeout` option; `None`: none.
    pub timeout: Option<Duration>,
    /// `maxRedirects` option; `None`: the client's default.
    pub max_redirects: Option<u32>,
}

/// What [`ScriptHooks::run_request`] returns for `bru.runRequest(path)`.
#[derive(Debug, Clone, Default)]
pub struct RunRequestOutput {
    /// The response the script gets: `{ status, statusText, headers, data, duration, size }`
    /// (see [`ResponseView::to_json`]).
    pub response: Value,
    /// Variables the run changed; Bruno shares the variables with the request it runs, so the
    /// calling script sees them.
    pub changes: VarChanges,
}

/// A `bru.runRequest(path)` call.
#[derive(Debug, Clone, Default)]
pub struct RunRequestCall {
    /// As the script wrote it: relative to the collection folder, with or without the extension.
    pub path: String,
    /// The calling script's variables at the call (`{ runtime, environment, global }`): the
    /// request runs with them, as Bruno passes its variable objects along.
    pub vars: Option<Value>,
}

pub type SendRequestHook = Arc<dyn Fn(ScriptHttpRequest) -> BoxFuture<'static, anyhow::Result<HttpResponse>> + Send + Sync>;
pub type RunRequestHook = Arc<dyn Fn(RunRequestCall) -> BoxFuture<'static, anyhow::Result<RunRequestOutput>> + Send + Sync>;

/// What scripts reach outside the sandbox through. Missing hooks make the API fail (requests)
/// or do nothing (cookies).
#[derive(Clone, Default)]
pub struct ScriptHooks {
    /// `bru.sendRequest`, `axios`: sends through the session's route.
    pub send_request: Option<SendRequestHook>,
    /// `bru.runRequest(path)`: runs another request of the collection (path relative to the
    /// collection folder, with or without the file extension).
    pub run_request: Option<RunRequestHook>,
    /// `bru.cookies`, `bru.cookies.jar()`.
    pub cookies: Option<Arc<dyn ScriptCookies>>,
}

impl fmt::Debug for ScriptHooks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ScriptHooks")
            .field("send_request", &self.send_request.is_some())
            .field("run_request", &self.run_request.is_some())
            .field("cookies", &self.cookies.is_some())
            .finish()
    }
}

/// The request as scripts after the response see it (`req`).
#[derive(Debug, Clone, Default)]
pub struct RequestInfo {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// `req.getBody({ raw: true })`: text, form fields / multipart parts, `{ query, variables }`;
    /// `None` for no body.
    pub body: Option<Value>,
    pub timeout_ms: u64,
    pub max_redirects: u32,
    pub path_params: Vec<Param>,
    /// `req.getAuthMode()`.
    pub auth_mode: String,
}

impl RequestInfo {
    /// The request before interpolation.
    pub fn from_draft(draft: &Draft) -> Self {
        convert::info_from_draft(draft)
    }

    /// The request as it was sent: interpolated URL and headers, auth applied, body text.
    pub fn from_prepared(prepared: &Prepared, draft: &Draft) -> Self {
        convert::info_from_prepared(prepared, draft)
    }
}

/// The response as scripts see it (`res`).
#[derive(Debug, Clone)]
pub struct ResponseView {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    /// Decoded body, at most `ScriptLimits::max_body` bytes.
    pub body: Vec<u8>,
    /// Decoded size of the whole body.
    pub body_size: u64,
    /// The body was longer than `body`.
    pub truncated: bool,
    pub response_time_ms: f64,
    pub url: String,
    /// `false` after `req.disableParsingResponseJson()`: `res.body` stays text.
    pub parse_json: bool,
}

impl Default for ResponseView {
    fn default() -> Self {
        Self {
            status: 0,
            status_text: String::new(),
            headers: Vec::new(),
            body: Vec::new(),
            body_size: 0,
            truncated: false,
            response_time_ms: 0.0,
            url: String::new(),
            parse_json: true,
        }
    }
}

impl ResponseView {
    /// From the HTTP client's response; a body spilled to a file is read up to `max_body` bytes.
    pub fn from_http(resp: &HttpResponse, max_body: usize) -> std::io::Result<Self> {
        convert::view_from_http(resp, max_body)
    }

    /// The body as text, decoded with the `Content-Type` charset (UTF-8 by default).
    pub fn text(&self) -> String {
        convert::decode_text(&self.body, self.header("content-type"))
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// `{ status, statusText, headers, data, duration, size }`, what `bru.runRequest` resolves
    /// with: headers keyed by lower-case name, a JSON body parsed.
    pub fn to_json(&self) -> Value {
        convert::response_to_json(self)
    }
}

/// `console.*` levels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LogLevel {
    Log,
    Debug,
    Info,
    Warn,
    Error,
}

/// One `console.*` call.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleEntry {
    pub level: LogLevel,
    /// The arguments formatted like Node's `console.log`.
    pub text: String,
    /// The arguments as JSON (Bruno's console shape), when they could be serialized.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
    /// Unix milliseconds.
    pub time: i64,
}

/// One `test()`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub name: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<Value>,
}

/// One assertion of the Assert table.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssertionResult {
    /// The expression, such as `res.status`.
    pub lhs_expr: String,
    /// Operator and value as Bruno writes them, such as `eq 200`.
    pub rhs_expr: String,
    pub operator: String,
    /// The value part of `rhs_expr`.
    pub rhs_operand: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Changes to one variable scope.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScopeChanges {
    /// New or changed values.
    pub set: Map<String, Value>,
    /// Removed names.
    pub deleted: Vec<String>,
}

impl ScopeChanges {
    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.deleted.is_empty()
    }

    pub fn apply(&self, scope: &mut Map<String, Value>) {
        for name in &self.deleted {
            scope.remove(name);
        }
        for (k, v) in &self.set {
            scope.insert(k.clone(), v.clone());
        }
    }

    /// `later` on top of `self`.
    pub fn merge(&mut self, later: &ScopeChanges) {
        for name in &later.deleted {
            self.set.remove(name);
            if !self.deleted.contains(name) {
                self.deleted.push(name.clone());
            }
        }
        for (k, v) in &later.set {
            self.deleted.retain(|d| d != k);
            self.set.insert(k.clone(), v.clone());
        }
    }
}

/// Variable changes of a run, per scope.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VarChanges {
    pub runtime: ScopeChanges,
    pub environment: ScopeChanges,
    pub collection: ScopeChanges,
    pub global: ScopeChanges,
    /// Post-response variables with scope `request` / `folder`.
    pub request: ScopeChanges,
    pub folder: ScopeChanges,
    /// Environment variables set with `bru.setEnvVar(name, value, { persist: true })`: the caller
    /// writes these to the environment file (unless secret).
    pub persist: Vec<String>,
}

impl VarChanges {
    pub fn is_empty(&self) -> bool {
        [&self.runtime, &self.environment, &self.collection, &self.global, &self.request, &self.folder].iter().all(|s| s.is_empty())
            && self.persist.is_empty()
    }

    pub fn apply_to(&self, scopes: &mut Scopes) {
        self.runtime.apply(&mut scopes.runtime);
        self.environment.apply(&mut scopes.environment);
        self.collection.apply(&mut scopes.collection);
        self.global.apply(&mut scopes.global);
        self.request.apply(&mut scopes.request);
        self.folder.apply(&mut scopes.folder);
    }

    /// `later` on top of `self`.
    pub fn merge(&mut self, later: &VarChanges) {
        self.runtime.merge(&later.runtime);
        self.environment.merge(&later.environment);
        self.collection.merge(&later.collection);
        self.global.merge(&later.global);
        self.request.merge(&later.request);
        self.folder.merge(&later.folder);
        for name in &later.persist {
            if !self.persist.contains(name) {
                self.persist.push(name.clone());
            }
        }
        self.persist.retain(|n| !later.environment.deleted.contains(n) || later.persist.contains(n));
    }
}

/// `bru.setNextRequest` / `bru.runner.setNextRequest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "name")]
pub enum NextRequest {
    /// Run the request with this name next.
    Name(String),
    /// `null`: end the run.
    Stop,
}

/// What a script asked of the collection runner.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowControl {
    pub next_request: Option<NextRequest>,
    /// `bru.runner.skipRequest()`: only in a pre-request script.
    pub skip_request: bool,
    /// `bru.runner.stopExecution()`.
    pub stop_execution: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptErrorKind {
    /// The script threw (or a promise it awaited rejected).
    Exception,
    /// Over `cpu_time` or `wall_time`.
    Timeout,
    OutOfMemory,
    Cancelled,
    /// The engine itself failed.
    Internal,
}

/// Why a run failed, with the location in the collection when known.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScriptError {
    pub kind: ScriptErrorKind,
    /// `TypeError: x is not a function`, or what Nexterm stopped the run for.
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<ScriptOrigin>,
    /// 1-based, within `origin`'s script.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

impl ScriptError {
    pub(crate) fn new(kind: ScriptErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), origin: None, line: None, column: None, stack: None }
    }
}

impl fmt::Display for ScriptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (&self.origin, self.line) {
            (Some(o), Some(line)) => write!(f, "{}（{} 第 {} 行）", self.message, o.file, line),
            (Some(o), None) => write!(f, "{}（{}）", self.message, o.file),
            _ => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for ScriptError {}

/// The result of a script run.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScriptOutcome {
    pub logs: Vec<ConsoleEntry>,
    pub tests: Vec<TestResult>,
    /// Kept when the script failed part way, like Bruno's partial results.
    pub changes: VarChanges,
    pub flow: FlowControl,
    /// `res.setBody(...)`: the body later scripts, tests and the response view use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body: Option<Value>,
    /// `req.disableParsingResponseJson()` (pre-request): keep `res.body` as text.
    pub disable_response_json: bool,
    /// `bru.resetOauth2Credential(id)`: credentials to clear.
    pub oauth2_reset: Vec<String>,
    /// Variables a script read or interpolated that are not defined.
    pub unresolved: Vec<String>,
    /// `bru.visualize(...)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visualize: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ScriptError>,
    pub duration_ms: f64,
}

/// The result of post-response variables.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActionsOutcome {
    pub changes: VarChanges,
    pub errors: Vec<ActionError>,
    pub logs: Vec<ConsoleEntry>,
}

impl ActionsOutcome {
    /// Bruno's message for the errors (`N errors in post response variables: …`).
    pub fn error_message(&self) -> Option<String> {
        if self.errors.is_empty() {
            return None;
        }
        let n = self.errors.len();
        let lines: Vec<String> = self.errors.iter().map(|e| format!("{}: {}", e.name, e.message)).collect();
        Some(format!("{n} error{} in post response variables: \n{}", if n == 1 { "" } else { "s" }, lines.join("\n")))
    }
}

/// Whether a script error message is [`ActionsOutcome::error_message`]'s (post-response
/// variables): Bruno's runner reports those but does not fail the request for them.
pub fn is_post_response_vars_error(message: &str) -> bool {
    message.contains(" in post response variables: ")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActionError {
    pub name: String,
    pub message: String,
}

fn has_code(blocks: &[(ScriptOrigin, String)]) -> bool {
    blocks.iter().any(|(_, c)| !c.trim().is_empty())
}

fn job(phase: engine::Phase, init: Value, env: &ScriptEnv, hooks: &ScriptHooks) -> engine::Job {
    engine::Job {
        phase,
        init,
        script: None,
        input: None,
        collection_dir: env.collection_dir.clone(),
        limits: env.limits.clone(),
        hooks: hooks.clone(),
        cancel: env.cancel.child_token(),
    }
}

/// Runs the pre-request scripts on the draft (URL, method, headers, body and settings can change).
/// On error the request must not be sent (Bruno), but variable changes up to the error count.
pub async fn run_before_request(blocks: &[(ScriptOrigin, String)], draft: &mut Draft, env: &ScriptEnv, hooks: &ScriptHooks) -> ScriptOutcome {
    if !has_code(blocks) {
        return ScriptOutcome::default();
    }
    let started = Instant::now();
    // Bruno's prepare step puts the default content type, the bearer token and an API key header
    // on the request before the script runs, so the script sees them and can change them.
    let auth_mode = convert::auth_mode(&draft.auth);
    convert::apply_prepare_defaults(draft);
    let mut info = RequestInfo::from_draft(draft);
    info.auth_mode = auth_mode;
    let init = convert::init_json("before-request", env, Some(&info), None, &[]);
    let mut job = job(engine::Phase::Script, init, env, hooks);
    job.script = engine::combine(blocks, env.collection_dir.as_deref());
    let out = engine::run(job).await;
    let (mut outcome, state) = convert::outcome(out, env, started);
    if let Some(req) = state.as_ref().and_then(|s| s.get("request")).filter(|r| !r.is_null()) {
        convert::apply_request(draft, req, &mut outcome);
    }
    outcome
}

/// Runs the post-response scripts.
pub async fn run_after_response(
    blocks: &[(ScriptOrigin, String)],
    request: &RequestInfo,
    response: &ResponseView,
    env: &ScriptEnv,
    hooks: &ScriptHooks,
) -> ScriptOutcome {
    run_response_phase("after-response", blocks, request, response, env, hooks, &[]).await
}

/// Runs the tests scripts; `assertions` are the results `bru.getAssertionResults()` returns.
pub async fn run_tests(
    blocks: &[(ScriptOrigin, String)],
    request: &RequestInfo,
    response: &ResponseView,
    env: &ScriptEnv,
    hooks: &ScriptHooks,
    assertions: &[AssertionResult],
) -> ScriptOutcome {
    run_response_phase("tests", blocks, request, response, env, hooks, assertions).await
}

async fn run_response_phase(
    phase: &str,
    blocks: &[(ScriptOrigin, String)],
    request: &RequestInfo,
    response: &ResponseView,
    env: &ScriptEnv,
    hooks: &ScriptHooks,
    assertions: &[AssertionResult],
) -> ScriptOutcome {
    if !has_code(blocks) {
        return ScriptOutcome::default();
    }
    let started = Instant::now();
    let init = convert::init_json(phase, env, Some(request), Some(response), assertions);
    let mut job = job(engine::Phase::Script, init, env, hooks);
    job.script = engine::combine(blocks, env.collection_dir.as_deref());
    let out = engine::run(job).await;
    convert::outcome(out, env, started).0
}

/// Runs the assertions of the Assert table (disabled ones are skipped), Bruno's way: the
/// expression is JavaScript with `req`, `res`, `bru` and the variables in scope, the value is
/// parsed (numbers, `true` / `false` / `null` / `undefined`, quoted strings, `{{variables}}`).
/// No hooks: nothing leaves the sandbox. Untrusted collections get a read-only `bru`
/// ([`ScriptEnv::trusted`]).
pub async fn run_assertions(assertions: &[Assertion], request: &RequestInfo, response: &ResponseView, env: &ScriptEnv) -> Vec<AssertionResult> {
    let list: Vec<Value> = assertions
        .iter()
        .filter(|a| !a.disabled)
        .map(|a| {
            let rhs = if a.value.is_empty() { a.operator.clone() } else { format!("{} {}", a.operator, a.value) };
            serde_json::json!({ "lhsExpr": a.expression, "rhsExpr": rhs })
        })
        .collect();
    if list.is_empty() {
        return Vec::new();
    }
    let init = convert::init_json("assertions", env, Some(request), Some(response), &[]);
    let mut job = job(engine::Phase::Assertions, init, env, &ScriptHooks::default());
    job.collection_dir = None;
    job.input = Some(Value::Array(list.clone()).to_string());
    let out = engine::run(job).await;
    convert::assertion_results(out, &list)
}

/// Runs the post-response variables (`set-variable` actions of phase `after-response`, disabled
/// ones skipped): each selector expression is evaluated like an assertion expression and the
/// result stored in the action's scope (`runtime` when not given). No hooks. For an untrusted
/// collection the changes are only the actions' own variables, and global ones are refused
/// (globals are shared by every collection and kept on disk).
pub async fn run_actions(actions: &[Action], request: &RequestInfo, response: &ResponseView, env: &ScriptEnv) -> ActionsOutcome {
    let mut refused = Vec::new();
    let list: Vec<Value> = actions
        .iter()
        .filter(|a| !a.disabled && a.kind == "set-variable" && a.phase.as_deref() == Some("after-response"))
        .filter(|a| {
            let ok = env.trusted || a.variable.scope != "global";
            if !ok {
                refused.push(ActionError { name: a.variable.name.clone(), message: "未受信任的集合不能设置全局变量".into() });
            }
            ok
        })
        .map(|a| serde_json::json!({ "name": a.variable.name, "expression": a.selector.expression, "scope": a.variable.scope }))
        .collect();
    if list.is_empty() {
        return ActionsOutcome { errors: refused, ..Default::default() };
    }
    let init = convert::init_json("actions", env, Some(request), Some(response), &[]);
    let mut job = job(engine::Phase::Actions, init, env, &ScriptHooks::default());
    job.collection_dir = None;
    job.input = Some(Value::Array(list.clone()).to_string());
    let out = engine::run(job).await;
    let mut outcome = convert::actions_outcome(out, env);
    if !env.trusted {
        confine_action_changes(&mut outcome.changes, &list);
    }
    refused.append(&mut outcome.errors);
    outcome.errors = refused;
    outcome
}

/// Keeps only what the actions themselves set: per scope, the names of their variables. Nothing
/// is deleted, persisted or set globally.
fn confine_action_changes(changes: &mut VarChanges, list: &[Value]) {
    let allowed = |scope: &str| -> Vec<String> {
        list.iter()
            .filter(|a| {
                let s = a.get("scope").and_then(Value::as_str).unwrap_or("");
                let s = if matches!(s, "request" | "folder" | "collection" | "environment" | "global") { s } else { "runtime" };
                s == scope
            })
            .filter_map(|a| a.get("name").and_then(Value::as_str))
            .map(str::to_string)
            .collect()
    };
    for (name, c) in [
        ("runtime", &mut changes.runtime),
        ("environment", &mut changes.environment),
        ("collection", &mut changes.collection),
        ("request", &mut changes.request),
        ("folder", &mut changes.folder),
    ] {
        let keep = allowed(name);
        c.set.retain(|k, _| keep.contains(k));
        c.deleted.clear();
    }
    changes.global = ScopeChanges::default();
    changes.persist.clear();
}
