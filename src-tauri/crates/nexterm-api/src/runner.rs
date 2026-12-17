//! The collection runner: the HTTP / GraphQL requests of a folder (or the whole collection) in
//! order, for some iterations or one per row of a data file (CSV / JSON), with a delay between
//! requests and optionally stopping at the first failure. Shared by the pane's runner tab, the
//! MCP tool and `nexterm.exe api run`; reports in JUnit XML, JSON and HTML.

use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::collection::{Collection, ItemKind, TreeNode};
use crate::http::ClientConfig;
use crate::run::{self, AuthHooks, RunInput};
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOutcome {
    pub name: String,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemResult {
    pub iteration: u32,
    pub path: String,
    pub name: String,
    pub method: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    pub ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub tests: Vec<TestOutcome>,
    pub passed: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RunnerResult {
    pub collection: String,
    pub folder: String,
    pub environment: Option<String>,
    pub started_at: String,
    pub total_ms: f64,
    pub passed: usize,
    pub failed: usize,
    pub items: Vec<ItemResult>,
    /// Stopped early (bail, or cancelled).
    pub stopped: bool,
    /// Variables the run's scripts and actions changed.
    #[serde(skip)]
    pub changes: crate::script::VarChanges,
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
            if !matches!(c.kind, ItemKind::Http | ItemKind::Graphql) {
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
                    let r = ItemResult { iteration: i as u32 + 1, path: path.clone(), name: name.clone(), method: String::new(), url: String::new(), status: None, ms: 0.0, error: Some(format!("{e:#}")), tests: vec![], passed: false };
                    progress(&r);
                    result.failed += 1;
                    result.items.push(r);
                    if opts.bail {
                        result.stopped = true;
                        break 'outer;
                    }
                    continue;
                }
            };
            let setup = run::ScriptSetup {
                enabled: scripts,
                path: path.clone(),
                env_name: environment.map(str::to_string),
                collection_name: snapshot.name.clone(),
                mode: crate::script::ExecutionMode::Runner,
                hooks: Default::default(),
            };
            let out = run::run_http(RunInput { ctx: item_ctx, scopes, client: client(), auth: auth.clone(), script: setup }).await;
            out.changes.environment.apply(&mut base.environment);
            out.changes.global.apply(&mut base.global);
            result.changes.merge(&out.changes);
            let s = out.summary;
            runtime = s.runtime_after.clone().unwrap_or(runtime);
            if s.next.as_deref() == Some("skip") {
                continue;
            }
            let tests: Vec<TestOutcome> = s.tests.iter().map(|t| TestOutcome { name: t.name.clone(), passed: t.passed, error: t.error.clone() }).collect();
            let passed = s.error.is_none() && tests.iter().all(|t| t.passed);
            let r = ItemResult {
                iteration: i as u32 + 1,
                path: path.clone(),
                name: name.clone(),
                method: s.request.as_ref().map(|q| q.method.clone()).unwrap_or_default(),
                url: s.request.as_ref().map(|q| q.url.clone()).unwrap_or_default(),
                status: s.status,
                ms: s.total_ms,
                error: s.error.clone(),
                tests,
                passed,
            };
            progress(&r);
            if passed {
                result.passed += 1;
            } else {
                result.failed += 1;
            }
            result.items.push(r);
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

/// JUnit XML: one test case per request (and iteration), its failed tests in the message.
pub fn junit(r: &RunnerResult) -> String {
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<testsuites name=\"{}\" tests=\"{}\" failures=\"{}\" time=\"{:.3}\">\n",
        xml_escape(&r.collection),
        r.items.len(),
        r.failed,
        r.total_ms / 1000.0
    ));
    out.push_str(&format!(
        "  <testsuite name=\"{}\" tests=\"{}\" failures=\"{}\" timestamp=\"{}\" time=\"{:.3}\">\n",
        xml_escape(if r.folder.is_empty() { &r.collection } else { &r.folder }),
        r.items.len(),
        r.failed,
        xml_escape(&r.started_at),
        r.total_ms / 1000.0
    ));
    for it in &r.items {
        let class = it.path.rsplit_once('/').map(|(d, _)| d.replace('/', ".")).unwrap_or_else(|| r.collection.clone());
        let name = if r.items.iter().any(|x| x.iteration > 1) { format!("{} [{}]", it.name, it.iteration) } else { it.name.clone() };
        out.push_str(&format!("    <testcase classname=\"{}\" name=\"{}\" time=\"{:.3}\"", xml_escape(&class), xml_escape(&name), it.ms / 1000.0));
        if it.passed {
            out.push_str(" />\n");
            continue;
        }
        out.push_str(">\n");
        let mut msg = Vec::new();
        if let Some(e) = &it.error {
            msg.push(e.clone());
        }
        for t in it.tests.iter().filter(|t| !t.passed) {
            msg.push(format!("{}: {}", t.name, t.error.clone().unwrap_or_default()));
        }
        let m = msg.join("\n");
        out.push_str(&format!(
            "      <failure message=\"{}\" type=\"{}\">{}</failure>\n",
            xml_escape(m.lines().next().unwrap_or("")),
            if it.error.is_some() { "error" } else { "test" },
            xml_escape(&m)
        ));
        out.push_str("    </testcase>\n");
    }
    out.push_str("  </testsuite>\n</testsuites>\n");
    out
}

/// A standalone HTML page.
pub fn html(r: &RunnerResult) -> String {
    let mut rows = String::new();
    for it in &r.items {
        let tests = it
            .tests
            .iter()
            .map(|t| format!("<div class=\"{}\">{} {}</div>", if t.passed { "ok" } else { "bad" }, if t.passed { "✓" } else { "✗" }, xml_escape(&format!("{}{}", t.name, t.error.as_ref().map(|e| format!(" — {e}")).unwrap_or_default()))))
            .collect::<String>();
        rows.push_str(&format!(
            "<tr class=\"{}\"><td>{}</td><td>{}</td><td>{}</td><td><code>{}</code></td><td>{}</td><td>{:.0} ms</td><td>{}{}</td></tr>\n",
            if it.passed { "ok" } else { "bad" },
            it.iteration,
            xml_escape(&it.name),
            xml_escape(&it.method),
            xml_escape(&it.url),
            it.status.map(|s| s.to_string()).unwrap_or_else(|| "—".into()),
            it.ms,
            it.error.as_ref().map(|e| format!("<div class=\"bad\">{}</div>", xml_escape(e))).unwrap_or_default(),
            tests
        ));
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title><style>\
body{{font:14px system-ui,sans-serif;margin:24px;color:#222}}table{{border-collapse:collapse;width:100%}}\
td,th{{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}}tr.bad td:first-child{{border-left:3px solid #d73a4a}}\
tr.ok td:first-child{{border-left:3px solid #2da44e}}.bad{{color:#d73a4a}}.ok{{color:#2da44e}}code{{word-break:break-all}}\
</style></head><body><h2>{title}</h2><p>{env}{started} · {total:.1} s · <span class=\"ok\">{passed} 通过</span> · <span class=\"bad\">{failed} 失败</span>{stopped}</p>\
<table><thead><tr><th>#</th><th>请求</th><th>方法</th><th>URL</th><th>状态</th><th>耗时</th><th>结果</th></tr></thead><tbody>\n{rows}</tbody></table></body></html>\n",
        title = xml_escape(&format!("{}{}", r.collection, if r.folder.is_empty() { String::new() } else { format!(" / {}", r.folder) })),
        env = r.environment.as_ref().map(|e| format!("环境 {} · ", xml_escape(e))).unwrap_or_default(),
        started = xml_escape(&r.started_at),
        total = r.total_ms / 1000.0,
        passed = r.passed,
        failed = r.failed,
        stopped = if r.stopped { " · 已提前停止" } else { "" },
    )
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
        assert_eq!(all.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["users/a.yml", "b.yml"]);
        let users = requests_in(&t, "users", &RunnerOptions::default());
        assert_eq!(users.len(), 1);
        // Folder tags apply to their requests.
        let smoke = requests_in(&t, "", &RunnerOptions { include_tags: vec!["smoke".into()], ..Default::default() });
        assert_eq!(smoke.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["users/a.yml"]);
        let fast = requests_in(&t, "", &RunnerOptions { exclude_tags: vec!["slow".into()], ..Default::default() });
        assert_eq!(fast.len(), 1);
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
        let r = RunnerResult {
            collection: "C & D".into(),
            items: vec![
                ItemResult { iteration: 1, path: "users/a.yml".into(), name: "a".into(), method: "GET".into(), url: "http://x".into(), status: Some(200), ms: 12.0, error: None, tests: vec![], passed: true },
                ItemResult {
                    iteration: 1,
                    path: "b.yml".into(),
                    name: "b".into(),
                    method: "POST".into(),
                    url: "http://x".into(),
                    status: Some(500),
                    ms: 30.0,
                    error: None,
                    tests: vec![TestOutcome { name: "ok".into(), passed: false, error: Some("expected 200".into()) }],
                    passed: false,
                },
            ],
            passed: 1,
            failed: 1,
            ..Default::default()
        };
        let x = junit(&r);
        assert!(x.contains("<testsuites name=\"C &amp; D\" tests=\"2\" failures=\"1\""));
        assert!(x.contains("<testcase classname=\"users\" name=\"a\""));
        assert!(x.contains("<failure message=\"ok: expected 200\" type=\"test\">"));
        assert!(html(&r).contains("1 通过"));
    }
}
