//! The collection runner: the requests of a folder (or the whole collection) in order, for some
//! iterations or one per row of a data file (CSV / JSON), with a delay between requests and
//! optionally stopping at the first failure. Shared by the pane's runner tab, the MCP tool and
//! `nexterm.exe api run`; reports in JUnit XML, JSON and HTML.
//!
//! HTTP and GraphQL requests run as they are sent from the pane; WebSocket, gRPC, GraphQL
//! subscriptions and event streams run until they end or hit the stream limits
//! ([`RunnerOptions::stream`], see `stream_run`). A request fails, like in Bruno's runner, when it
//! could not be sent (error), when an assertion or a test failed, or when a script threw; a
//! request a pre-request script skipped (`bru.runner.skipRequest()`) is listed as skipped.

use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::collection::{Collection, ItemKind, TreeNode};
use crate::http::ClientConfig;
use crate::run::{self, AuthHooks, ItemOptions, RunInput, TestView};
use crate::stream_run::StreamLimits;
use crate::vars::Scopes;

#[derive(Debug, Clone, Default)]
pub struct RunnerOptions {
    /// Folder path, "" for the whole collection.
    pub folder: String,
    pub iterations: u32,
    /// Rows of a data file: one iteration per row, the row's values as variables.
    pub data: Vec<Map<String, Value>>,
    pub delay: Duration,
    /// Stop at the first failure.
    pub bail: bool,
    /// Only requests with one of these tags (empty: all).
    pub include_tags: Vec<String>,
    pub exclude_tags: Vec<String>,
    /// When WebSocket / gRPC / subscription / event-stream requests end.
    pub stream: StreamLimits,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOutcome {
    pub name: String,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl From<&TestView> for TestOutcome {
    fn from(t: &TestView) -> Self {
        TestOutcome { name: t.name.clone(), passed: t.passed, error: t.error.clone() }
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ItemResult {
    pub iteration: u32,
    pub path: String,
    pub name: String,
    /// `http`, `graphql`, `grpc` or `websocket`.
    pub kind: String,
    pub method: String,
    pub url: String,
    /// HTTP status; the gRPC status code; 101 for WebSocket and subscriptions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub status_text: String,
    pub ms: f64,
    /// Not sent / no response (network, a pre-request script that threw ...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub tests: Vec<TestOutcome>,
    pub assertions: Vec<TestOutcome>,
    /// Post-response / test scripts (and gRPC hooks) that threw, post-response variables that
    /// failed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub script_errors: Vec<String>,
    /// Streams: messages received and sent, and why the stream ended (`stream_run::StreamInfo`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<String>,
    /// Skipped by `bru.runner.skipRequest()` (neither passed nor failed).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub skipped: bool,
    pub passed: bool,
}

impl ItemResult {
    /// Bruno's rule: no error, no script error (errors of post-response variables are listed but
    /// do not count, as in Bruno), every assertion and test passed.
    fn judge(&mut self) {
        self.passed = self.skipped
            || (self.error.is_none()
                && self.script_errors.iter().all(|e| crate::script::is_post_response_vars_error(e))
                && self.tests.iter().all(|t| t.passed)
                && self.assertions.iter().all(|a| a.passed));
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RunnerResult {
    pub collection: String,
    pub folder: String,
    pub environment: Option<String>,
    pub started_at: String,
    pub total_ms: f64,
    /// Requests that passed (skipped ones not counted).
    pub passed: usize,
    /// Requests that failed, errors included.
    pub failed: usize,
    /// Of the failed: requests that could not be sent.
    pub errors: usize,
    pub skipped: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub assertions_passed: usize,
    pub assertions_failed: usize,
    pub items: Vec<ItemResult>,
    /// Stopped early (bail, a script, or cancelled).
    pub stopped: bool,
    /// Variables the run's scripts and actions changed.
    #[serde(skip)]
    pub changes: crate::script::VarChanges,
}

impl RunnerResult {
    fn add(&mut self, r: ItemResult) {
        if r.skipped {
            self.skipped += 1;
        } else if r.passed {
            self.passed += 1;
        } else {
            self.failed += 1;
            if r.error.is_some() {
                self.errors += 1;
            }
        }
        self.tests_passed += r.tests.iter().filter(|t| t.passed).count();
        self.tests_failed += r.tests.iter().filter(|t| !t.passed).count();
        self.assertions_passed += r.assertions.iter().filter(|t| t.passed).count();
        self.assertions_failed += r.assertions.iter().filter(|t| !t.passed).count();
        self.items.push(r);
    }

    /// Something failed (the command line exits with 1).
    pub fn any_failed(&self) -> bool {
        self.failed > 0 || self.tests_failed > 0 || self.assertions_failed > 0
    }
}

/// The runnable requests under `folder`, in the tree's order.
pub fn requests_in(tree: &TreeNode, folder: &str, opts: &RunnerOptions) -> Vec<(String, String)> {
    fn walk(n: &TreeNode, folder: &str, opts: &RunnerOptions, inherited: &[String], out: &mut Vec<(String, String)>) {
        let tags: Vec<String> = inherited.iter().chain(n.tags.iter()).cloned().collect();
        for c in &n.children {
            if c.kind == ItemKind::Folder {
                let ctags: Vec<String> = tags.iter().chain(c.tags.iter()).cloned().collect();
                walk(c, folder, opts, &ctags, out);
                continue;
            }
            if !matches!(c.kind, ItemKind::Http | ItemKind::Graphql | ItemKind::Grpc | ItemKind::Websocket) {
                continue;
            }
            if !folder.is_empty() && !c.path.starts_with(&format!("{folder}/")) {
                continue;
            }
            let all: Vec<&String> = tags.iter().chain(c.tags.iter()).collect();
            if !opts.include_tags.is_empty() && !all.iter().any(|t| opts.include_tags.contains(t)) {
                continue;
            }
            if all.iter().any(|t| opts.exclude_tags.contains(t)) {
                continue;
            }
            out.push((c.path.clone(), c.name.clone()));
        }
    }
    let mut out = Vec::new();
    walk(tree, folder.trim_matches('/'), opts, &[], &mut out);
    out
}

/// Rows of a CSV (header line = variable names) or JSON (array of objects) data file.
pub fn read_data_file(path: &std::path::Path) -> Result<Vec<Map<String, Value>>> {
    let text = std::fs::read_to_string(path).with_context(|| format!("无法读取数据文件 {}", path.display()))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("json")) || text.trim_start().starts_with('[') {
        let v: Value = serde_json::from_str(text).context("数据文件不是合法的 JSON")?;
        let Value::Array(rows) = v else { bail!("JSON 数据文件需要是对象数组") };
        return rows.into_iter().map(|r| r.as_object().cloned().context("JSON 数据文件需要是对象数组")).collect();
    }
    let mut rdr = csv::ReaderBuilder::new().flexible(true).from_reader(text.as_bytes());
    let headers: Vec<String> = rdr.headers().context("CSV 数据文件缺少表头")?.iter().map(|h| h.trim().to_string()).collect();
    let mut out = Vec::new();
    for rec in rdr.records() {
        let rec = rec.context("CSV 数据文件格式错误")?;
        let mut m = Map::new();
        for (h, v) in headers.iter().zip(rec.iter()) {
            m.insert(h.clone(), Value::String(v.to_string()));
        }
        out.push(m);
    }
    Ok(out)
}

/// `bru.runner.setNextRequest` jumps allowed in one run (Bruno's limit).
const MAX_JUMPS: usize = 10_000;

/// Runs the requests. `scopes(env)` gives the base variables (global, environment, process.env,
/// OAuth 2); runtime variables carry over between requests. `client()` builds a fresh client
/// (route, cookies, TLS) per request; `progress` sees each result as it comes.
#[allow(clippy::too_many_arguments)]
pub async fn run_collection(
    collection: &Collection,
    opts: &RunnerOptions,
    environment: Option<&str>,
    mut base: Scopes,
    scripts: bool,
    client: &(dyn Fn() -> ClientConfig + Send + Sync),
    auth: AuthHooks,
    cancelled: &(dyn Fn() -> bool + Send + Sync),
    progress: &(dyn Fn(&ItemResult) + Send + Sync),
) -> Result<RunnerResult> {
    let snapshot = collection.snapshot()?;
    let list = requests_in(&snapshot.tree, &opts.folder, opts);
    let started = Instant::now();
    let mut result = RunnerResult {
        collection: snapshot.name.clone(),
        folder: opts.folder.clone(),
        environment: environment.map(str::to_string),
        started_at: chrono::Utc::now().to_rfc3339(),
        ..Default::default()
    };
    let iterations: Vec<Option<&Map<String, Value>>> = if opts.data.is_empty() {
        (0..opts.iterations.max(1)).map(|_| None).collect()
    } else {
        opts.data.iter().map(Some).collect()
    };
    let mut runtime = base.runtime.clone();
    let mut jumps = 0usize;
    'outer: for (i, row) in iterations.iter().enumerate() {
        let mut n = 0usize;
        while n < list.len() {
            let (path, name) = &list[n];
            n += 1;
            if cancelled() {
                result.stopped = true;
                break 'outer;
            }
            if (i > 0 || n > 1) && !opts.delay.is_zero() {
                tokio::time::sleep(opts.delay).await;
            }
            let mut scopes = base.clone();
            scopes.runtime = runtime.clone();
            if let Some(row) = row {
                for (k, v) in row.iter() {
                    scopes.runtime.insert(k.clone(), v.clone());
                }
            }
            let item_ctx = match run::item_context(collection, path, None) {
                Ok(c) => c,
                Err(e) => {
                    let mut r = ItemResult { iteration: i as u32 + 1, path: path.clone(), name: name.clone(), error: Some(format!("{e:#}")), ..Default::default() };
                    r.judge();
                    progress(&r);
                    result.add(r);
                    if opts.bail {
                        result.stopped = true;
                        break 'outer;
                    }
                    continue;
                }
            };
            let kind = crate::stream_run::item_kind(&item_ctx.item).to_string();
            let setup = run::ScriptSetup {
                enabled: scripts,
                path: path.clone(),
                env_name: environment.map(str::to_string),
                collection_name: snapshot.name.clone(),
                mode: crate::script::ExecutionMode::Runner,
                hooks: Default::default(),
                request_settings: None,
            };
            let item_opts = ItemOptions { limits: opts.stream.clone(), ..Default::default() };
            let out = run::run_item(RunInput { ctx: item_ctx, scopes, client: client(), auth: auth.clone(), script: setup }, item_opts).await;
            out.changes.environment.apply(&mut base.environment);
            out.changes.global.apply(&mut base.global);
            result.changes.merge(&out.changes);
            let s = out.summary;
            runtime = s.runtime_after.clone().unwrap_or(runtime);
            let skipped = s.next.as_deref() == Some("skip");
            let mut r = ItemResult {
                iteration: i as u32 + 1,
                path: path.clone(),
                name: name.clone(),
                kind,
                method: s.request.as_ref().map(|q| q.method.clone()).unwrap_or_default(),
                url: s.request.as_ref().map(|q| q.url.clone()).unwrap_or_default(),
                status: s.status,
                status_text: s.status_text.clone(),
                ms: s.total_ms,
                error: if skipped { None } else { s.error.clone() },
                tests: s.tests.iter().map(TestOutcome::from).collect(),
                assertions: s.assertions.iter().map(TestOutcome::from).collect(),
                script_errors: s.script_errors.clone(),
                messages: out.stream.as_ref().map(|x| x.received.len()),
                sent: out.stream.as_ref().filter(|x| !x.sent.is_empty()).map(|x| x.sent.len()),
                ended: out.stream.as_ref().map(|x| x.ended.clone()),
                skipped,
                passed: false,
            };
            r.judge();
            progress(&r);
            let passed = r.passed;
            result.add(r);
            if skipped {
                continue;
            }
            if !passed && opts.bail {
                result.stopped = true;
                break 'outer;
            }
            match s.next.as_deref() {
                Some("stop") => {
                    result.stopped = true;
                    break 'outer;
                }
                // bru.runner.setNextRequest(name): jump to it (by name or path) in this iteration.
                Some(next) if next != "skip" => {
                    if let Some(j) = list.iter().position(|(p, nm)| nm == next || p == next || p.trim_end_matches(".yml") == next) {
                        jumps += 1;
                        // Bruno's guard against requests sending each other round for ever.
                        if jumps > MAX_JUMPS {
                            result.stopped = true;
                            break 'outer;
                        }
                        n = j;
                    }
                }
                _ => {}
            }
        }
    }
    result.total_ms = (started.elapsed().as_secs_f64() * 1000.0).round();
    Ok(result)
}

fn xml_escape(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(*c as u32, 0..=8 | 11 | 12 | 14..=31))
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&apos;".to_string(),
            c => c.to_string(),
        })
        .collect()
}

/// Why a request did not pass, one line per reason (error, failed assertions and tests, script
/// errors).
pub fn failure_lines(it: &ItemResult) -> Vec<String> {
    let mut msg = Vec::new();
    if let Some(e) = &it.error {
        msg.push(e.clone());
    }
    for a in it.assertions.iter().filter(|a| !a.passed) {
        msg.push(format!("assert {}: {}", a.name, a.error.clone().unwrap_or_default()));
    }
    for t in it.tests.iter().filter(|t| !t.passed) {
        msg.push(format!("{}: {}", t.name, t.error.clone().unwrap_or_default()));
    }
    msg.extend(it.script_errors.iter().cloned());
    msg
}

/// JUnit XML like Bruno's CLI reporter: a test suite per request (and iteration), a test case per
/// assertion and per test, failures as `<failure>`, a request that could not be sent as one
/// `<error>`, a skipped one as `<skipped>`. Script errors are failing test cases of their own; a
/// request without assertions or tests is one test case, so every request shows up.
pub fn junit(r: &RunnerResult) -> String {
    struct Case {
        name: String,
        failure: Option<String>,
        error: Option<String>,
        skipped: bool,
    }
    let multi = r.items.iter().any(|x| x.iteration > 1);
    let mut suites = String::new();
    let (mut total, mut failures, mut errors, mut skipped) = (0usize, 0usize, 0usize, 0usize);
    for it in &r.items {
        let mut cases: Vec<Case> = Vec::new();
        if it.skipped {
            cases.push(Case { name: it.name.clone(), failure: None, error: None, skipped: true });
        } else if let Some(e) = &it.error {
            cases.push(Case { name: it.name.clone(), failure: None, error: Some(e.clone()), skipped: false });
        } else {
            for a in &it.assertions {
                cases.push(Case { name: a.name.clone(), failure: (!a.passed).then(|| a.error.clone().unwrap_or_else(|| "assertion failed".into())), error: None, skipped: false });
            }
            for t in &it.tests {
                cases.push(Case { name: t.name.clone(), failure: (!t.passed).then(|| t.error.clone().unwrap_or_else(|| "test failed".into())), error: None, skipped: false });
            }
            for e in it.script_errors.iter().filter(|e| !crate::script::is_post_response_vars_error(e)) {
                cases.push(Case { name: "Script Error".into(), failure: Some(e.clone()), error: None, skipped: false });
            }
            if cases.is_empty() {
                cases.push(Case { name: it.name.clone(), failure: None, error: None, skipped: false });
            }
        }
        let f = cases.iter().filter(|c| c.failure.is_some()).count();
        let e = cases.iter().filter(|c| c.error.is_some()).count();
        let sk = cases.iter().filter(|c| c.skipped).count();
        total += cases.len();
        failures += f;
        errors += e;
        skipped += sk;
        let class = it.path.trim_end_matches(".yml").trim_end_matches(".yaml").replace('/', ".");
        let name = if multi { format!("{} [{}]", it.name, it.iteration) } else { it.name.clone() };
        let per_case = it.ms / 1000.0 / cases.len().max(1) as f64;
        suites.push_str(&format!(
            "  <testsuite name=\"{}\" file=\"{}\" tests=\"{}\" failures=\"{f}\" errors=\"{e}\" skipped=\"{sk}\" timestamp=\"{}\" time=\"{:.3}\">\n",
            xml_escape(&name),
            xml_escape(&it.path),
            cases.len(),
            xml_escape(&r.started_at),
            it.ms / 1000.0
        ));
        for c in &cases {
            suites.push_str(&format!("    <testcase classname=\"{}\" name=\"{}\" time=\"{per_case:.3}\"", xml_escape(&class), xml_escape(&c.name)));
            if let Some(m) = &c.failure {
                suites.push_str(&format!(">\n      <failure type=\"failure\" message=\"{}\">{}</failure>\n    </testcase>\n", xml_escape(m.lines().next().unwrap_or("")), xml_escape(m)));
            } else if let Some(m) = &c.error {
                suites.push_str(&format!(">\n      <error type=\"error\" message=\"{}\">{}</error>\n    </testcase>\n", xml_escape(m.lines().next().unwrap_or("")), xml_escape(m)));
            } else if c.skipped {
                suites.push_str(">\n      <skipped message=\"Request Skipped\" />\n    </testcase>\n");
            } else {
                suites.push_str(" />\n");
            }
        }
        suites.push_str("  </testsuite>\n");
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites name=\"{}\" tests=\"{total}\" failures=\"{failures}\" errors=\"{errors}\" skipped=\"{skipped}\" time=\"{:.3}\">\n{suites}</testsuites>\n",
        xml_escape(&if r.folder.is_empty() { r.collection.clone() } else { format!("{} / {}", r.collection, r.folder) }),
        r.total_ms / 1000.0
    )
}

fn html_checks(list: &[TestOutcome], prefix: &str) -> String {
    list.iter()
        .map(|t| {
            format!(
                "<div class=\"{}\">{} {}{}</div>",
                if t.passed { "ok" } else { "bad" },
                if t.passed { "✓" } else { "✗" },
                prefix,
                xml_escape(&format!("{}{}", t.name, t.error.as_ref().map(|e| format!(" — {e}")).unwrap_or_default()))
            )
        })
        .collect()
}

/// A standalone HTML page.
pub fn html(r: &RunnerResult) -> String {
    let mut rows = String::new();
    for it in &r.items {
        let mut detail = it.error.as_ref().map(|e| format!("<div class=\"bad\">{}</div>", xml_escape(e))).unwrap_or_default();
        detail.push_str(&html_checks(&it.assertions, "assert "));
        detail.push_str(&html_checks(&it.tests, ""));
        for e in &it.script_errors {
            detail.push_str(&format!("<div class=\"bad\">✗ {}</div>", xml_escape(e)));
        }
        if let Some(n) = it.messages {
            detail.push_str(&format!(
                "<div class=\"muted\">收到 {n} 条消息{}{}</div>",
                it.sent.map(|s| format!("，发送 {s} 条")).unwrap_or_default(),
                it.ended.as_deref().map(|e| format!("（{}）", ended_label(e))).unwrap_or_default()
            ));
        }
        if it.skipped {
            detail.push_str("<div class=\"muted\">已跳过</div>");
        }
        let status = match it.status {
            Some(s) if it.kind == "grpc" => format!("{s} {}", xml_escape(it.status_text.split(' ').next().unwrap_or(""))),
            Some(s) => s.to_string(),
            None => "—".into(),
        };
        rows.push_str(&format!(
            "<tr class=\"{}\"><td>{}</td><td>{}</td><td>{}</td><td><code>{}</code></td><td>{}</td><td>{:.0} ms</td><td>{}</td></tr>\n",
            if it.skipped { "skip" } else if it.passed { "ok" } else { "bad" },
            it.iteration,
            xml_escape(&it.name),
            xml_escape(&it.method),
            xml_escape(&it.url),
            status,
            it.ms,
            detail
        ));
    }
    let checks = |p: usize, f: usize, label: &str| if p + f > 0 { format!(" · {label} {p}/{}", p + f) } else { String::new() };
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title><style>\
body{{font:14px system-ui,sans-serif;margin:24px;color:#222}}table{{border-collapse:collapse;width:100%}}\
td,th{{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}}tr.bad td:first-child{{border-left:3px solid #d73a4a}}\
tr.ok td:first-child{{border-left:3px solid #2da44e}}tr.skip td:first-child{{border-left:3px solid #999}}.bad{{color:#d73a4a}}.ok{{color:#2da44e}}.muted{{color:#888}}code{{word-break:break-all}}\
</style></head><body><h2>{title}</h2><p>{env}{started} · {total:.1} s · <span class=\"ok\">{passed} 通过</span> · <span class=\"bad\">{failed} 失败</span>{skipped}{asserts}{tests}{stopped}</p>\
<table><thead><tr><th>#</th><th>请求</th><th>方法</th><th>URL</th><th>状态</th><th>耗时</th><th>结果</th></tr></thead><tbody>\n{rows}</tbody></table></body></html>\n",
        title = xml_escape(&format!("{}{}", r.collection, if r.folder.is_empty() { String::new() } else { format!(" / {}", r.folder) })),
        env = r.environment.as_ref().map(|e| format!("环境 {} · ", xml_escape(e))).unwrap_or_default(),
        started = xml_escape(&r.started_at),
        total = r.total_ms / 1000.0,
        passed = r.passed,
        failed = r.failed,
        skipped = if r.skipped > 0 { format!(" · {} 跳过", r.skipped) } else { String::new() },
        asserts = checks(r.assertions_passed, r.assertions_failed, "断言"),
        tests = checks(r.tests_passed, r.tests_failed, "测试"),
        stopped = if r.stopped { " · 已提前停止" } else { "" },
    )
}

/// Why a stream ended, in words.
pub fn ended_label(ended: &str) -> &'static str {
    match ended {
        "count" => "达到条数",
        "time" => "达到时长",
        "complete" => "订阅结束",
        "error" => "出错",
        "cancelled" => "已取消",
        _ => "对方结束",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> TreeNode {
        let leaf = |path: &str, kind: ItemKind, tags: &[&str]| TreeNode {
            kind,
            path: path.into(),
            name: path.rsplit('/').next().unwrap().into(),
            seq: None,
            method: Some("GET".into()),
            tags: tags.iter().map(|t| t.to_string()).collect(),
            error: None,
            children: vec![],
        };
        let mut folder = leaf("users", ItemKind::Folder, &["smoke"]);
        folder.children = vec![leaf("users/a.yml", ItemKind::Http, &[]), leaf("users/ws.yml", ItemKind::Websocket, &[])];
        let mut root = leaf("", ItemKind::Folder, &[]);
        root.children = vec![folder, leaf("b.yml", ItemKind::Graphql, &["slow"])];
        root
    }

    #[test]
    fn selects_requests() {
        let t = tree();
        let all = requests_in(&t, "", &RunnerOptions::default());
        // WebSocket (and gRPC) requests run too.
        assert_eq!(all.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["users/a.yml", "users/ws.yml", "b.yml"]);
        let users = requests_in(&t, "users", &RunnerOptions::default());
        assert_eq!(users.len(), 2);
        // Folder tags apply to their requests.
        let smoke = requests_in(&t, "", &RunnerOptions { include_tags: vec!["smoke".into()], ..Default::default() });
        assert_eq!(smoke.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["users/a.yml", "users/ws.yml"]);
        let fast = requests_in(&t, "", &RunnerOptions { exclude_tags: vec!["slow".into()], ..Default::default() });
        assert_eq!(fast.len(), 2);
    }

    #[test]
    fn data_files() {
        let dir = tempfile::tempdir().unwrap();
        let csv = dir.path().join("d.csv");
        std::fs::write(&csv, "\u{feff}id,name\n1,a\n2,\"b, c\"\n").unwrap();
        let rows = read_data_file(&csv).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["name"], "b, c");
        let json = dir.path().join("d.json");
        std::fs::write(&json, r#"[{"id": 1}, {"id": 2}]"#).unwrap();
        assert_eq!(read_data_file(&json).unwrap()[1]["id"], 2);
    }

    #[test]
    fn reports() {
        let ok = ItemResult { iteration: 1, path: "users/a.yml".into(), name: "a".into(), kind: "http".into(), method: "GET".into(), url: "http://x".into(), status: Some(200), ms: 12.0, passed: true, ..Default::default() };
        let mut bad = ItemResult {
            iteration: 1,
            path: "b.yml".into(),
            name: "b".into(),
            kind: "http".into(),
            method: "POST".into(),
            url: "http://x".into(),
            status: Some(500),
            ms: 30.0,
            tests: vec![TestOutcome { name: "ok".into(), passed: false, error: Some("expected 200".into()) }],
            assertions: vec![TestOutcome { name: "res.status eq 200".into(), passed: false, error: Some("expected 500 to equal 200".into()) }],
            ..Default::default()
        };
        bad.judge();
        let mut only_assert = ItemResult { name: "c".into(), path: "c.yml".into(), assertions: vec![TestOutcome { name: "res.status eq 200".into(), passed: false, error: None }], ..Default::default() };
        only_assert.judge();
        assert!(!only_assert.passed, "a failed assertion fails the request");
        let mut script = ItemResult { name: "d".into(), path: "d.yml".into(), script_errors: vec!["测试脚本出错：x".into()], ..Default::default() };
        script.judge();
        assert!(!script.passed, "a script error fails the request");
        let mut vars = ItemResult { name: "v".into(), script_errors: vec!["1 error in post response variables: \nid: boom".into()], ..Default::default() };
        vars.judge();
        assert!(vars.passed, "post-response variable errors don't fail it (Bruno)");
        let mut skipped = ItemResult { name: "e".into(), path: "e.yml".into(), skipped: true, ..Default::default() };
        skipped.judge();
        let mut errored = ItemResult { name: "f".into(), path: "f.yml".into(), error: Some("无法连接".into()), ..Default::default() };
        errored.judge();
        let mut r = RunnerResult { collection: "C & D".into(), ..Default::default() };
        for it in [ok, bad, skipped, errored] {
            r.add(it);
        }
        assert_eq!((r.passed, r.failed, r.errors, r.skipped), (1, 2, 1, 1));
        assert_eq!((r.assertions_failed, r.tests_failed), (1, 1));
        assert!(r.any_failed());
        let x = junit(&r);
        assert!(x.contains("<testsuites name=\"C &amp; D\" tests=\"5\" failures=\"2\" errors=\"1\" skipped=\"1\""), "{x}");
        assert!(x.contains("<testsuite name=\"a\" file=\"users/a.yml\" tests=\"1\" failures=\"0\""), "{x}");
        assert!(x.contains("<testcase classname=\"users.a\" name=\"a\""));
        assert!(x.contains("<testcase classname=\"b\" name=\"res.status eq 200\""));
        assert!(x.contains("<failure type=\"failure\" message=\"expected 200\">"));
        assert!(x.contains("<skipped message=\"Request Skipped\" />"));
        assert!(x.contains("<error type=\"error\" message=\"无法连接\">"));
        let h = html(&r);
        assert!(h.contains("1 通过") && h.contains("1 跳过") && h.contains("断言 0/1"));
        assert!(h.contains("assert res.status eq 200"));
    }
}
