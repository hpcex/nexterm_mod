//! One run of the QuickJS runtime. QuickJS values are not `Send`, so each run gets a thread of its
//! own with a fresh runtime and context, and an event loop of its own: promise jobs, timers
//! (`setTimeout`, `bru.sleep`) and host calls (`bru.sendRequest`, `bru.runRequest`), which run as
//! tasks on the caller's tokio runtime and report back over a channel. The async caller only
//! waits for the thread's result.
//!
//! Limits: a memory limit and a stack limit on the runtime; an interrupt handler that stops the
//! script when it has run JavaScript for longer than `cpu_time` (infinite loops), when the whole
//! run is over `wall_time`, or when it is cancelled.

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use rquickjs::context::EvalOptions;
use rquickjs::convert::Coerced;
use rquickjs::{Context, Ctx, Exception, Function, Object, Persistent, Runtime, Value as JsValue};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    ConsoleEntry, LogLevel, RunRequestOutput, ScriptErrorKind, ScriptError, ScriptHooks, ScriptHttpRequest, ScriptLimits, ScriptOrigin,
};
use crate::http::{HttpResponse, OutgoingRequest, RequestBody, ResponseBody};
use crate::vars::Interpolator;

const PRELUDE: &str = include_str!("js/prelude.js");
/// The file name scripts run under; error locations are found by it.
const SCRIPT_FILE: &str = "<script>";
const THREAD_STACK: usize = 16 * 1024 * 1024;
/// Total bytes of console text kept.
const MAX_LOG_BYTES: usize = 8 * 1024 * 1024;
const MAX_MODULE_BYTES: u64 = 8 * 1024 * 1024;

fn vendor(name: &str) -> Option<&'static str> {
    Some(match name {
        "chai" => include_str!("js/vendor/chai.js"),
        "moment" => include_str!("js/vendor/moment.js"),
        "crypto-js" => include_str!("js/vendor/crypto-js.js"),
        "tv4" => include_str!("js/vendor/tv4.js"),
        "ajv" => include_str!("js/vendor/ajv.js"),
        "buffer" => include_str!("js/vendor/buffer.js"),
        "uuid" => include_str!("js/vendor/uuid.js"),
        "nanoid" => include_str!("js/vendor/nanoid.js"),
        "query" => include_str!("js/vendor/query.js"),
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Phase {
    /// Run `Job::script`.
    Script,
    /// `runAssertions(Job::input)`.
    Assertions,
    /// `runActions(Job::input)`.
    Actions,
}

pub(crate) struct Job {
    pub phase: Phase,
    /// The prelude's `init` argument.
    pub init: Value,
    pub script: Option<Combined>,
    pub input: Option<String>,
    pub collection_dir: Option<PathBuf>,
    pub limits: ScriptLimits,
    pub hooks: ScriptHooks,
    pub cancel: CancellationToken,
}

#[derive(Debug, Default)]
pub(crate) struct JobOutput {
    pub logs: Vec<ConsoleEntry>,
    pub dropped_logs: usize,
    pub unresolved: Vec<String>,
    /// The prelude's `result()`.
    pub state: Option<Value>,
    /// What `runAssertions` / `runActions` returned.
    pub input_result: Option<Value>,
    pub error: Option<ScriptError>,
}

/// The script blocks of a phase joined into one program, each in an async function of its own
/// (Bruno's `wrapAndJoinScripts`): declarations don't clash, `return` ends one block, and a throw
/// ends the run.
pub(crate) struct Combined {
    pub code: String,
    pub segments: Vec<Segment>,
}

pub(crate) struct Segment {
    pub origin: ScriptOrigin,
    /// Line of the program where the block's first line is.
    pub first_line: u32,
    pub lines: u32,
}

pub(crate) fn combine(blocks: &[(ScriptOrigin, String)], dir: Option<&Path>) -> Option<Combined> {
    let mut code = String::from("(async () => {\n");
    let mut line = 2u32;
    let mut segments = Vec::new();
    for (origin, src) in blocks {
        if src.trim().is_empty() {
            continue;
        }
        let src = src.replace("\r\n", "\n").replace('\r', "\n");
        let (dirname, filename) = match dir {
            Some(d) => {
                let file = d.join(origin.file.split('/').collect::<PathBuf>());
                let parent = file.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
                (serde_json::to_string(&parent).unwrap_or_default(), serde_json::to_string(&file.to_string_lossy()).unwrap_or_default())
            }
            None => ("undefined".to_string(), "undefined".to_string()),
        };
        code.push_str("await (async (__dirname, __filename) => {\n");
        line += 1;
        let n = src.split('\n').count() as u32;
        segments.push(Segment { origin: origin.clone(), first_line: line, lines: n });
        code.push_str(&src);
        code.push('\n');
        line += n;
        code.push_str(&format!("}})({dirname}, {filename});\n"));
        line += 1;
    }
    if segments.is_empty() {
        return None;
    }
    code.push_str("})()\n");
    Some(Combined { code, segments })
}

enum Event {
    Done { id: u64, ok: bool, json: Option<String> },
    Wake,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stop {
    CpuTime,
    WallTime,
    Cancelled,
}

/// What the interrupt handler checks.
struct Budget {
    cpu_left: Cell<Duration>,
    slice_start: Cell<Option<Instant>>,
    wall_deadline: Option<Instant>,
    cancel: CancellationToken,
    stop: Cell<Option<Stop>>,
    /// Set once the run is over, so reading the results is not interrupted.
    off: Cell<bool>,
}

impl Budget {
    fn enter(&self) {
        self.slice_start.set(Some(Instant::now()));
    }

    fn leave(&self) {
        if let Some(s) = self.slice_start.take() {
            self.cpu_left.set(self.cpu_left.get().saturating_sub(s.elapsed()));
        }
    }

    fn check(&self) -> bool {
        if self.off.get() {
            return false;
        }
        if self.stop.get().is_some() {
            return true;
        }
        let now = Instant::now();
        let stop = if self.cancel.is_cancelled() {
            Some(Stop::Cancelled)
        } else if self.wall_deadline.is_some_and(|d| now >= d) {
            Some(Stop::WallTime)
        } else if self.slice_start.get().is_some_and(|s| now.duration_since(s) > self.cpu_left.get()) {
            Some(Stop::CpuTime)
        } else {
            None
        };
        if stop.is_some() {
            self.stop.set(stop);
        }
        stop.is_some()
    }

    /// Stops between JavaScript slices (cancel, wall time).
    fn poll(&self) -> Option<Stop> {
        if self.stop.get().is_none() {
            if self.cancel.is_cancelled() {
                self.stop.set(Some(Stop::Cancelled));
            } else if self.wall_deadline.is_some_and(|d| Instant::now() >= d) {
                self.stop.set(Some(Stop::WallTime));
            }
        }
        self.stop.get()
    }
}

/// The run's state shared with the native functions.
struct Host {
    limits: ScriptLimits,
    logs: RefCell<Vec<ConsoleEntry>>,
    log_bytes: Cell<usize>,
    dropped_logs: Cell<usize>,
    unresolved: RefCell<Vec<String>>,
    timers: RefCell<Vec<(Instant, u64)>>,
    pending_calls: Cell<usize>,
    tx: mpsc::Sender<Event>,
    tokio: Option<tokio::runtime::Handle>,
    tasks: RefCell<Vec<tokio::task::JoinHandle<()>>>,
    hooks: ScriptHooks,
    collection_dir: Option<PathBuf>,
    interp: RefCell<Option<(String, Interpolator)>>,
}

impl Host {
    fn log(&self, level: &str, text: String, args: Option<String>) {
        let level = match level {
            "debug" => LogLevel::Debug,
            "info" => LogLevel::Info,
            "warn" => LogLevel::Warn,
            "error" => LogLevel::Error,
            _ => LogLevel::Log,
        };
        let size = text.len() + args.as_ref().map_or(0, String::len);
        if self.logs.borrow().len() >= self.limits.max_logs || self.log_bytes.get() + size > MAX_LOG_BYTES {
            self.dropped_logs.set(self.dropped_logs.get() + 1);
            return;
        }
        self.log_bytes.set(self.log_bytes.get() + size);
        let args = args.and_then(|a| serde_json::from_str(&a).ok());
        self.logs.borrow_mut().push(ConsoleEntry { level, text, args, time: chrono::Utc::now().timestamp_millis() });
    }

    fn note_unresolved(&self, name: String) {
        let mut u = self.unresolved.borrow_mut();
        if !u.contains(&name) {
            u.push(name);
        }
    }

    fn interpolate(&self, text: &str, vars: &str) -> String {
        let mut cache = self.interp.borrow_mut();
        if cache.as_ref().map(|(s, _)| s.as_str()) != Some(vars) {
            let value = serde_json::from_str(vars).unwrap_or(Value::Null);
            *cache = Some((vars.to_string(), Interpolator::from_value(value)));
        }
        let interp = &mut cache.as_mut().expect("set above").1;
        let out = interp.interpolate(text);
        let missing = interp.take_unresolved();
        drop(cache);
        for name in missing {
            self.note_unresolved(name);
        }
        out
    }

    fn add_timer(&self, id: u64, ms: f64) {
        let ms = if ms.is_finite() && ms > 0.0 { ms.min(2_147_483_647.0) } else { 0.0 };
        self.timers.borrow_mut().push((Instant::now() + Duration::from_secs_f64(ms / 1000.0), id));
    }

    fn clear_timer(&self, id: u64) {
        self.timers.borrow_mut().retain(|(_, t)| *t != id);
    }

    fn next_timer(&self) -> Option<Instant> {
        self.timers.borrow().iter().map(|(d, _)| *d).min()
    }

    /// Timers due now, earliest (then first set) first.
    fn take_due(&self) -> Vec<u64> {
        let now = Instant::now();
        let mut timers = self.timers.borrow_mut();
        let mut due: Vec<(Instant, u64)> = timers.iter().copied().filter(|(d, _)| *d <= now).collect();
        timers.retain(|(d, _)| *d > now);
        due.sort();
        due.into_iter().map(|(_, id)| id).collect()
    }

    fn idle(&self) -> bool {
        self.timers.borrow().is_empty() && self.pending_calls.get() == 0
    }

    fn read_module(&self, name: &str) -> Result<String, String> {
        let not_found = || format!("Cannot find module {name}");
        let dir = self.collection_dir.as_ref().ok_or_else(not_found)?;
        let file = if Path::new(name).extension().is_some() { name.to_string() } else { format!("{name}.js") };
        let real_dir = std::fs::canonicalize(dir).map_err(|_| not_found())?;
        let real = std::fs::canonicalize(real_dir.join(&file)).map_err(|_| not_found())?;
        if !real.starts_with(&real_dir) {
            return Err("Access to files outside of the collectionPath is not allowed.".into());
        }
        let meta = std::fs::metadata(&real).map_err(|_| not_found())?;
        if !meta.is_file() || meta.len() > MAX_MODULE_BYTES {
            return Err(not_found());
        }
        std::fs::read_to_string(&real).map_err(|_| not_found())
    }

    fn cookies(&self, op: &str, args: &str) -> Result<String, String> {
        let args: Value = serde_json::from_str(args).map_err(|e| e.to_string())?;
        let url = args.get("url").and_then(Value::as_str).unwrap_or("");
        let Some(jar) = &self.hooks.cookies else {
            return Ok(if op == "list" { "[]".into() } else { "null".into() });
        };
        let done = |r: anyhow::Result<()>| r.map(|_| "null".to_string()).map_err(|e| format!("{e:#}"));
        match op {
            "list" => jar.list(url).map_err(|e| format!("{e:#}")).map(|c| serde_json::to_string(&c).unwrap_or_else(|_| "[]".into())),
            "set" => {
                let cookie = serde_json::from_value(args.get("cookie").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())?;
                done(jar.set(url, cookie))
            }
            "delete" => done(jar.delete(url, args.get("name").and_then(Value::as_str).unwrap_or(""))),
            "deleteAll" => done(jar.delete_all(url)),
            "clear" => done(jar.clear()),
            _ => Err(format!("unknown cookie operation {op}")),
        }
    }

    /// Starts `bru.sendRequest` / `bru.runRequest` on the tokio runtime; the result arrives as an
    /// [`Event::Done`].
    fn start_call(&self, id: u64, op: &str, payload: &str) {
        self.pending_calls.set(self.pending_calls.get() + 1);
        let tx = self.tx.clone();
        let fail = |message: String| {
            let _ = tx.send(Event::Done { id, ok: false, json: Some(serde_json::json!({ "message": message }).to_string()) });
        };
        let Some(rt) = &self.tokio else {
            return fail("脚本运行时没有可用的异步运行时，无法发送请求".into());
        };
        match op {
            "send" => {
                let Some(hook) = &self.hooks.send_request else {
                    return fail("当前环境不能从脚本发送请求".into());
                };
                let wire: Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let req = match script_request(&wire) {
                    Ok(r) => r,
                    Err(e) => return fail(e),
                };
                let binary = matches!(wire.get("responseType").and_then(Value::as_str), Some("arraybuffer" | "blob"));
                let max_body = self.limits.max_body;
                let fut = hook(req);
                let tx = tx.clone();
                self.tasks.borrow_mut().push(rt.spawn(async move {
                    let event = match fut.await {
                        Ok(resp) => Event::Done { id, ok: true, json: Some(response_wire(&resp, binary, max_body)) },
                        Err(e) => Event::Done { id, ok: false, json: Some(serde_json::json!({ "message": format!("{e:#}") }).to_string()) },
                    };
                    let _ = tx.send(event);
                }));
            }
            "run" => {
                let Some(hook) = &self.hooks.run_request else {
                    return fail("当前环境不能从脚本运行其他请求".into());
                };
                let wire = serde_json::from_str::<Value>(payload).unwrap_or(Value::Null);
                let path = wire.get("path").and_then(Value::as_str).unwrap_or_default().to_string();
                let fut = hook(super::RunRequestCall { path, vars: wire.get("vars").filter(|v| v.is_object()).cloned() });
                let tx = tx.clone();
                self.tasks.borrow_mut().push(rt.spawn(async move {
                    let event = match fut.await {
                        Ok(RunRequestOutput { response, changes }) => {
                            Event::Done { id, ok: true, json: Some(serde_json::json!({ "response": response, "changes": changes }).to_string()) }
                        }
                        Err(e) => Event::Done { id, ok: false, json: Some(serde_json::json!({ "message": format!("{e:#}") }).to_string()) },
                    };
                    let _ = tx.send(event);
                }));
            }
            other => fail(format!("unknown host call {other}")),
        }
    }
}

/// The request `buildScriptRequest` (prelude.js) describes.
fn script_request(wire: &Value) -> Result<ScriptHttpRequest, String> {
    let s = |k: &str| wire.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let url = s("url");
    if url.is_empty() {
        return Err("bru.sendRequest: URL is required".into());
    }
    let headers = wire
        .get("headers")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|p| Some((p.get(0)?.as_str()?.to_string(), p.get(1)?.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let body = if let Some(b64) = wire.get("bodyBase64").and_then(Value::as_str) {
        RequestBody::Bytes(base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?.into())
    } else if let Some(text) = wire.get("body").and_then(Value::as_str) {
        RequestBody::Bytes(text.to_string().into())
    } else {
        RequestBody::Empty
    };
    let timeout = wire.get("timeout").and_then(Value::as_f64).filter(|t| t.is_finite() && *t > 0.0).map(|t| Duration::from_millis(t as u64));
    let max_redirects = wire.get("maxRedirects").and_then(Value::as_f64).filter(|m| m.is_finite() && *m >= 0.0).map(|m| m as u32);
    let method = s("method");
    Ok(ScriptHttpRequest {
        request: OutgoingRequest { method: if method.is_empty() { "GET".into() } else { method }, url, headers, body },
        timeout,
        max_redirects,
    })
}

/// A response for `sendRequestRaw` (prelude.js): text body, or base64 for binary response types.
fn response_wire(resp: &HttpResponse, binary: bool, max_body: usize) -> String {
    let bytes = match &resp.body {
        ResponseBody::Memory(b) => b[..b.len().min(max_body)].to_vec(),
        ResponseBody::File { path, .. } => {
            use std::io::Read;
            let mut buf = Vec::new();
            if let Ok(f) = std::fs::File::open(path) {
                let _ = f.take(max_body as u64).read_to_end(&mut buf);
            }
            buf
        }
    };
    let mut out = serde_json::json!({
        "status": resp.status,
        "statusText": resp.status_text,
        "headers": resp.headers,
        "url": resp.url,
        "timeMs": resp.total_ms,
    });
    if binary {
        out["bodyBase64"] = Value::String(base64::engine::general_purpose::STANDARD.encode(&bytes));
    } else {
        out["body"] = Value::String(super::convert::decode_text(&bytes, resp.header("content-type")));
    }
    out.to_string()
}

/// Cancels the run when the caller stops waiting for it.
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Runs a job on a thread of its own and waits for it.
pub(crate) async fn run(job: Job) -> JobOutput {
    let (tx, rx) = mpsc::channel();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let _guard = CancelOnDrop(job.cancel.clone());
    let tokio = tokio::runtime::Handle::try_current().ok();
    let spawned = std::thread::Builder::new().name("nexterm-script".into()).stack_size(THREAD_STACK).spawn(move || {
        let out = run_blocking(job, tx, rx, tokio);
        let _ = done_tx.send(out);
    });
    if let Err(e) = spawned {
        return JobOutput { error: Some(ScriptError::new(ScriptErrorKind::Internal, format!("无法启动脚本引擎：{e}"))), ..Default::default() };
    }
    done_rx
        .await
        .unwrap_or_else(|_| JobOutput { error: Some(ScriptError::new(ScriptErrorKind::Internal, "脚本引擎意外退出")), ..Default::default() })
}

fn internal(message: impl Into<String>) -> ScriptError {
    ScriptError::new(ScriptErrorKind::Internal, message)
}

fn run_blocking(job: Job, tx: mpsc::Sender<Event>, rx: mpsc::Receiver<Event>, tokio: Option<tokio::runtime::Handle>) -> JobOutput {
    let mut out = JobOutput::default();
    let rt = match Runtime::new() {
        Ok(rt) => rt,
        Err(e) => {
            out.error = Some(internal(format!("无法创建脚本运行时：{e}")));
            return out;
        }
    };
    rt.set_memory_limit(job.limits.memory);
    rt.set_max_stack_size(job.limits.stack);
    let budget = Rc::new(Budget {
        cpu_left: Cell::new(job.limits.cpu_time),
        slice_start: Cell::new(None),
        wall_deadline: job.limits.wall_time.map(|w| Instant::now() + w),
        cancel: job.cancel.clone(),
        stop: Cell::new(None),
        off: Cell::new(false),
    });
    {
        let b = budget.clone();
        rt.set_interrupt_handler(Some(Box::new(move || b.check())));
    }
    let ctx = match Context::full(&rt) {
        Ok(c) => c,
        Err(e) => {
            out.error = Some(internal(format!("无法创建脚本上下文：{e}")));
            return out;
        }
    };

    let host = Rc::new(Host {
        limits: job.limits.clone(),
        logs: RefCell::new(Vec::new()),
        log_bytes: Cell::new(0),
        dropped_logs: Cell::new(0),
        unresolved: RefCell::new(Vec::new()),
        timers: RefCell::new(Vec::new()),
        pending_calls: Cell::new(0),
        tx: tx.clone(),
        tokio: tokio.clone(),
        tasks: RefCell::new(Vec::new()),
        hooks: job.hooks.clone(),
        collection_dir: job.collection_dir.clone(),
        interp: RefCell::new(None),
    });
    // A cancelled run wakes the loop.
    if let Some(rt) = &tokio {
        let token = job.cancel.clone();
        let tx = tx.clone();
        host.tasks.borrow_mut().push(rt.spawn(async move {
            token.cancelled().await;
            let _ = tx.send(Event::Wake);
        }));
    }

    let segments: &[Segment] = job.script.as_ref().map(|s| s.segments.as_slice()).unwrap_or(&[]);

    // The prelude, then `init`.
    let api: Option<Persistent<Object<'static>>> = ctx.with(|ctx| {
        budget.enter();
        let r = setup(&ctx, &host, &job.init);
        budget.leave();
        match r {
            Ok(api) => Some(Persistent::save(&ctx, api)),
            Err(e) => {
                out.error = Some(js_error(&ctx, e, &budget, &job.limits, segments));
                None
            }
        }
    });
    let Some(api) = api else {
        return finish(out, &host, &budget);
    };

    match job.phase {
        Phase::Script => {
            if let Some(script) = &job.script {
                let started = ctx.with(|ctx| {
                    budget.enter();
                    let r = (|| -> rquickjs::Result<()> {
                        let mut opts = EvalOptions::default();
                        opts.strict = false;
                        opts.global = true;
                        opts.filename = Some(SCRIPT_FILE.into());
                        let promise: JsValue = ctx.eval_with_options(script.code.as_str(), opts)?;
                        call(&ctx, &api, "track", (promise,))
                    })();
                    budget.leave();
                    r.map_err(|e| js_error(&ctx, e, &budget, &job.limits, segments))
                });
                match started {
                    Ok(()) => {
                        if let Some(e) = event_loop(&rt, &ctx, &api, &host, &budget, &rx, &job.limits, segments) {
                            out.error = Some(e);
                        }
                    }
                    Err(e) => out.error = Some(e),
                }
            }
        }
        Phase::Assertions | Phase::Actions => {
            let name = if job.phase == Phase::Assertions { "runAssertions" } else { "runActions" };
            let input = job.input.clone().unwrap_or_else(|| "[]".into());
            let r = ctx.with(|ctx| {
                budget.enter();
                let r = call::<String, _>(&ctx, &api, name, (input,));
                budget.leave();
                r.map_err(|e| js_error(&ctx, e, &budget, &job.limits, segments))
            });
            match r {
                Ok(json) => out.input_result = serde_json::from_str(&json).ok(),
                Err(e) => out.error = Some(e),
            }
            // Promise jobs left by the expressions.
            drain_jobs(&ctx, &budget);
        }
    }

    // Results, also after an error: what was set before it counts (Bruno's partial results).
    budget.off.set(true);
    rt.set_memory_limit(job.limits.memory.saturating_add(32 * 1024 * 1024));
    let state = ctx.with(|ctx| call::<String, _>(&ctx, &api, "result", ()).ok());
    out.state = state.and_then(|s| serde_json::from_str(&s).ok());
    if out.state.is_none() && out.error.is_none() {
        out.error = Some(internal("无法读取脚本的运行结果"));
    }
    drop(api);
    finish(out, &host, &budget)
}

fn finish(mut out: JobOutput, host: &Host, budget: &Budget) -> JobOutput {
    budget.off.set(true);
    for t in host.tasks.borrow_mut().drain(..) {
        t.abort();
    }
    out.logs = std::mem::take(&mut *host.logs.borrow_mut());
    out.dropped_logs = host.dropped_logs.get();
    out.unresolved = std::mem::take(&mut *host.unresolved.borrow_mut());
    out
}

fn call<'js, R: rquickjs::FromJs<'js>, A: rquickjs::function::IntoArgs<'js>>(ctx: &Ctx<'js>, api: &Persistent<Object<'static>>, name: &str, args: A) -> rquickjs::Result<R> {
    let api = api.clone().restore(ctx)?;
    let f: Function = api.get(name)?;
    f.call(args)
}

fn drain_jobs(ctx: &Context, budget: &Budget) {
    ctx.with(|ctx| loop {
        budget.enter();
        let r = ctx.drain_jobs();
        budget.leave();
        // A job that threw: a stop, or an exception QuickJS could not turn into a rejection.
        if r.is_ok() || budget.stop.get().is_some() {
            return;
        }
    })
}

#[allow(clippy::too_many_arguments)]
fn event_loop(
    rt: &Runtime,
    ctx: &Context,
    api: &Persistent<Object<'static>>,
    host: &Host,
    budget: &Budget,
    rx: &mpsc::Receiver<Event>,
    limits: &ScriptLimits,
    segments: &[Segment],
) -> Option<ScriptError> {
    let mut error: Option<ScriptError> = None;
    loop {
        drain_jobs(ctx, budget);
        if let Some(stop) = budget.poll() {
            return Some(stop_error(stop, limits));
        }
        let state: Value = ctx.with(|ctx| call::<String, _>(&ctx, api, "mainState", ()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null));
        let main = state.get("state").and_then(Value::as_str).unwrap_or("pending");
        if main == "rejected" && error.is_none() {
            error = Some(rejection_error(state.get("error").unwrap_or(&Value::Null), segments));
        }
        // Like Bruno, wait for timers and requests the script started without awaiting them.
        if main != "pending" && host.idle() {
            return error;
        }
        if main == "pending" && host.idle() && !rt.is_job_pending() {
            return Some(ScriptError::new(ScriptErrorKind::Exception, "脚本没有结束：它在等待一个永远不会完成的 Promise"));
        }

        let now = Instant::now();
        let mut wake = host.next_timer();
        if let Some(d) = budget.wall_deadline {
            wake = Some(wake.map_or(d, |w| w.min(d)));
        }
        let event = match wake {
            Some(at) => match rx.recv_timeout(at.saturating_duration_since(now)) {
                Ok(e) => Some(e),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
            },
            None => rx.recv().ok(),
        };
        if let Some(stop) = budget.poll() {
            return Some(stop_error(stop, limits));
        }
        if let Some(Event::Done { id, ok, json }) = event {
            host.pending_calls.set(host.pending_calls.get().saturating_sub(1));
            let r = ctx.with(|ctx| {
                budget.enter();
                let r = call::<(), _>(&ctx, api, "settle", (id as f64, ok, json));
                budget.leave();
                r.map_err(|e| js_error(&ctx, e, budget, limits, segments))
            });
            if let Err(e) = r {
                return Some(e);
            }
        }
        for id in host.take_due() {
            let r = ctx.with(|ctx| {
                budget.enter();
                let r = call::<(), _>(&ctx, api, "fire", (id as f64,));
                budget.leave();
                r.map_err(|e| js_error(&ctx, e, budget, limits, segments))
            });
            if let Err(e) = r {
                return Some(e);
            }
            drain_jobs(ctx, budget);
            if let Some(stop) = budget.poll() {
                return Some(stop_error(stop, limits));
            }
        }
    }
}

fn stop_error(stop: Stop, limits: &ScriptLimits) -> ScriptError {
    match stop {
        Stop::CpuTime => ScriptError::new(ScriptErrorKind::Timeout, format!("脚本运行超时（超过 {} 秒），可能有死循环", limits.cpu_time.as_secs_f64())),
        Stop::WallTime => ScriptError::new(
            ScriptErrorKind::Timeout,
            format!("脚本运行超时（总时长超过 {} 秒）", limits.wall_time.map(|w| w.as_secs_f64()).unwrap_or(0.0)),
        ),
        Stop::Cancelled => ScriptError::new(ScriptErrorKind::Cancelled, "脚本已取消"),
    }
}

/// An error from calling into JavaScript: a stop, out of memory, or an exception.
fn js_error(ctx: &Ctx<'_>, e: rquickjs::Error, budget: &Budget, limits: &ScriptLimits, segments: &[Segment]) -> ScriptError {
    if let Some(stop) = budget.stop.get() {
        let _ = ctx.catch();
        return stop_error(stop, limits);
    }
    let is_alloc = matches!(e, rquickjs::Error::Allocation);
    let out_of_memory = |message: &str| is_alloc || message.contains("out of memory");
    match e {
        rquickjs::Error::Exception => {
            let value = ctx.catch();
            let info = exception_info(&value);
            if out_of_memory(&info.message) {
                return oom_error(limits);
            }
            located(ScriptErrorKind::Exception, info, segments)
        }
        rquickjs::Error::Allocation => oom_error(limits),
        other => {
            let message = other.to_string();
            if out_of_memory(&message) {
                return oom_error(limits);
            }
            internal(message)
        }
    }
}

fn oom_error(limits: &ScriptLimits) -> ScriptError {
    ScriptError::new(ScriptErrorKind::OutOfMemory, format!("脚本内存不足（上限 {} MB）", limits.memory / (1024 * 1024)))
}

struct ExceptionInfo {
    message: String,
    stack: Option<String>,
}

fn exception_info(value: &JsValue<'_>) -> ExceptionInfo {
    let text = |v: rquickjs::Result<Option<Coerced<String>>>| v.ok().flatten().map(|c| c.0);
    if let Some(obj) = value.as_object() {
        let name = text(obj.get("name"));
        let message = text(obj.get("message"));
        let stack = text(obj.get("stack"));
        let message = match (name, message) {
            (Some(n), Some(m)) if !n.is_empty() => format!("{n}: {m}"),
            (_, Some(m)) => m,
            (Some(n), None) => n,
            (None, None) => value.get::<Coerced<String>>().map(|c| c.0).unwrap_or_else(|_| "Error".into()),
        };
        ExceptionInfo { message, stack }
    } else {
        ExceptionInfo { message: value.get::<Coerced<String>>().map(|c| c.0).unwrap_or_else(|_| "Error".into()), stack: None }
    }
}

/// The error a rejected script promise carries (prelude.js `errorInfo`).
fn rejection_error(info: &Value, segments: &[Segment]) -> ScriptError {
    let s = |k: &str| info.get(k).and_then(Value::as_str).map(str::to_string);
    let message = match (s("name"), s("message")) {
        (Some(n), Some(m)) if !n.is_empty() => format!("{n}: {m}"),
        (_, Some(m)) => m,
        (Some(n), None) => n,
        (None, None) => "Error".into(),
    };
    if message.contains("out of memory") {
        return ScriptError::new(ScriptErrorKind::OutOfMemory, message);
    }
    located(ScriptErrorKind::Exception, ExceptionInfo { message, stack: s("stack") }, segments)
}

/// Finds the innermost frame of the script in a stack and maps it to a block.
fn located(kind: ScriptErrorKind, info: ExceptionInfo, segments: &[Segment]) -> ScriptError {
    let mut err = ScriptError::new(kind, info.message);
    if let Some(stack) = &info.stack {
        if let Some((line, column)) = script_location(stack) {
            if let Some(seg) = segments.iter().find(|s| line >= s.first_line && line < s.first_line + s.lines) {
                err.origin = Some(seg.origin.clone());
                err.line = Some(line - seg.first_line + 1);
                err.column = column;
            }
        }
        err.stack = Some(stack.clone());
    }
    err
}

fn script_location(stack: &str) -> Option<(u32, Option<u32>)> {
    let marker = format!("{SCRIPT_FILE}:");
    let at = stack.find(&marker)? + marker.len();
    let rest = &stack[at..];
    let line_end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    let line = rest[..line_end].parse().ok()?;
    let column = rest[line_end..].strip_prefix(':').and_then(|r| {
        let end = r.find(|c: char| !c.is_ascii_digit()).unwrap_or(r.len());
        r[..end].parse().ok()
    });
    Some((line, column))
}

fn setup<'js>(ctx: &Ctx<'js>, host: &Rc<Host>, init: &Value) -> rquickjs::Result<Object<'js>> {
    let nx = natives(ctx, host)?;
    let mut opts = EvalOptions::default();
    opts.strict = false;
    opts.global = true;
    opts.filename = Some("nexterm/prelude.js".into());
    let factory: Function = ctx.eval_with_options(PRELUDE, opts)?;
    let api: Object = factory.call((nx,))?;
    let init_fn: Function = api.get("init")?;
    init_fn.call::<_, ()>((init.to_string(),))?;
    Ok(api)
}

fn throw(ctx: &Ctx<'_>, message: &str) -> rquickjs::Error {
    Exception::throw_message(ctx, message)
}

fn natives<'js>(ctx: &Ctx<'js>, host: &Rc<Host>) -> rquickjs::Result<Object<'js>> {
    let nx = Object::new(ctx.clone())?;
    let h = host.clone();
    nx.set(
        "log",
        Function::new(ctx.clone(), move |level: String, text: String, args: Option<String>| {
            h.log(&level, text, args);
        })?,
    )?;
    let h = host.clone();
    nx.set("unresolved", Function::new(ctx.clone(), move |name: String| h.note_unresolved(name))?)?;
    let h = host.clone();
    nx.set("interpolate", Function::new(ctx.clone(), move |text: String, vars: String| h.interpolate(&text, &vars))?)?;
    let h = host.clone();
    nx.set("timer", Function::new(ctx.clone(), move |id: f64, ms: f64| h.add_timer(id as u64, ms))?)?;
    let h = host.clone();
    nx.set("clearTimer", Function::new(ctx.clone(), move |id: f64| h.clear_timer(id as u64))?)?;
    let h = host.clone();
    nx.set("call", Function::new(ctx.clone(), move |id: f64, op: String, payload: String| h.start_call(id as u64, &op, &payload))?)?;
    let h = host.clone();
    nx.set(
        "cookies",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, op: String, args: String| -> rquickjs::Result<String> {
            h.cookies(&op, &args).map_err(|e| throw(&ctx, &e))
        })?,
    )?;
    nx.set(
        "random",
        Function::new(ctx.clone(), move |n: f64| -> Vec<u8> {
            use rand::RngCore;
            let mut buf = vec![0u8; (n.max(0.0) as usize).min(65536)];
            rand::rng().fill_bytes(&mut buf);
            buf
        })?,
    )?;
    let h = host.clone();
    nx.set(
        "readModule",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, name: String| -> rquickjs::Result<String> { h.read_module(&name).map_err(|e| throw(&ctx, &e)) })?,
    )?;
    nx.set(
        "lib",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, name: String| -> rquickjs::Result<JsValue<'js>> {
            let src = vendor(&name).ok_or_else(|| throw(&ctx, &format!("Cannot find module {name}")))?;
            let mut opts = EvalOptions::default();
            opts.strict = false;
            opts.global = true;
            opts.filename = Some(format!("vendor/{name}.js"));
            let module: JsValue = ctx.eval_with_options(format!("(function () {{\n{src}\nreturn __nx_lib;\n}})()"), opts)?;
            if let Some(obj) = module.as_object() {
                let default: JsValue = obj.get("default")?;
                if !default.is_undefined() {
                    return Ok(default);
                }
            }
            Ok(module)
        })?,
    )?;
    nx.set(
        "jwtSign",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, alg: String, key: String, base64: bool, input: String| -> rquickjs::Result<String> {
            super::jwt::sign(&alg, &super::jwt::key_bytes(&key, base64), input.as_bytes()).map_err(|e| throw(&ctx, &e))
        })?,
    )?;
    nx.set(
        "jwtVerify",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, alg: String, key: String, base64: bool, input: String, signature: String| -> rquickjs::Result<bool> {
                super::jwt::verify(&alg, &super::jwt::key_bytes(&key, base64), input.as_bytes(), &signature).map_err(|e| throw(&ctx, &e))
            },
        )?,
    )?;
    Ok(nx)
}
