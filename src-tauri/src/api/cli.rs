//! `nexterm.exe api run <collection> [options]`: the collection runner for CI and scripts,
//! without the window. Exit code 0 when every request passed, 1 when some failed, 2 for usage
//! errors. The user named the folder on the command line, so the collection counts as trusted
//! (`trust.rs`): scripts run, `process.env` includes this machine's environment and NTLM may sign
//! in as the Windows logon. Requests go out directly (no session route).
//! Secret variables and OAuth 2 tokens come from this machine's Nexterm data folder.
//!
//! The release exe is a GUI program: run it as `nexterm.exe api run ... | Out-Host` (PowerShell)
//! or `start /wait` (cmd) so the shell waits for it and shows the output.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use nexterm_api::collection::Collection;
use nexterm_api::http::ClientConfig;
use nexterm_api::net::DirectConnector;
use nexterm_api::runner::{read_data_file, run_collection, RunnerOptions};
use nexterm_api::run::AuthHooks;
use serde_json::Value;

const USAGE: &str = "用法 / Usage: nexterm.exe api run <集合目录 collection dir> [选项 options]
  -e, --env <名称>            环境 / environment
  --folder <路径>             只运行这个文件夹 / run only this folder
  --iterations <次数>         迭代次数 / iterations
  --data <文件>               CSV / JSON 数据文件，每行一次迭代 / data file, one iteration per row
  --delay <毫秒>              请求之间的间隔 / delay between requests (ms)
  --bail                      第一个失败就停止 / stop at the first failure
  --tags <a,b>                只运行带这些标签的请求 / only requests with these tags
  --exclude-tags <a,b>        跳过带这些标签的请求 / skip requests with these tags
  --env-var <名称=值>         覆盖环境变量（可重复）/ override an environment variable (repeatable)
  --reporter <格式=文件>      junit / html / json 报告（可重复）/ report (repeatable)
  --insecure                  不验证 TLS 证书 / do not verify TLS certificates
  --timeout <毫秒>            单个请求超时 / per-request timeout (ms)";

struct Out(Option<std::fs::File>);

impl Out {
    fn open() -> Self {
        attach_console();
        // A GUI exe started from a console has no standard handles: write to the console.
        if std::io::stdout().write_all(b"").is_ok() && has_stdout() {
            Out(None)
        } else {
            Out(std::fs::OpenOptions::new().write(true).open("CONOUT$").ok())
        }
    }

    fn line(&mut self, s: &str) {
        match &mut self.0 {
            Some(f) => {
                let _ = writeln!(f, "{s}");
            }
            None => {
                let _ = writeln!(std::io::stdout(), "{s}");
            }
        }
    }
}

#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(not(windows))]
fn attach_console() {}

#[cfg(windows)]
fn has_stdout() -> bool {
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE};
    let h = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    h != 0 && h != -1
}

#[cfg(not(windows))]
fn has_stdout() -> bool {
    true
}

struct Args {
    dir: PathBuf,
    env: Option<String>,
    opts: RunnerOptions,
    env_vars: Vec<(String, String)>,
    reporters: Vec<(String, PathBuf)>,
    insecure: bool,
    timeout: Option<Duration>,
}

fn parse(args: &[String]) -> Result<Args, String> {
    let mut it = args.iter();
    let mut dir = None;
    let mut a = Args { dir: PathBuf::new(), env: None, opts: RunnerOptions { iterations: 1, ..Default::default() }, env_vars: vec![], reporters: vec![], insecure: false, timeout: None };
    let list = |v: &str| v.split(',').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect::<Vec<_>>();
    while let Some(arg) = it.next() {
        let mut value = |name: &str| it.next().cloned().ok_or_else(|| format!("{name} 缺少值 / needs a value"));
        match arg.as_str() {
            "-e" | "--env" => a.env = Some(value(arg)?),
            "--folder" => a.opts.folder = value(arg)?.replace('\\', "/").trim_matches('/').to_string(),
            "--iterations" => a.opts.iterations = value(arg)?.parse().map_err(|_| "--iterations 需要数字")?,
            "--data" => a.opts.data = read_data_file(&PathBuf::from(value(arg)?)).map_err(|e| format!("{e:#}"))?,
            "--delay" => a.opts.delay = Duration::from_millis(value(arg)?.parse().map_err(|_| "--delay 需要毫秒数")?),
            "--bail" => a.opts.bail = true,
            "--tags" => a.opts.include_tags = list(&value(arg)?),
            "--exclude-tags" => a.opts.exclude_tags = list(&value(arg)?),
            "--insecure" => a.insecure = true,
            "--timeout" => a.timeout = Some(Duration::from_millis(value(arg)?.parse().map_err(|_| "--timeout 需要毫秒数")?)),
            "--env-var" => {
                let v = value(arg)?;
                let (k, val) = v.split_once('=').ok_or("--env-var 需要 名称=值")?;
                a.env_vars.push((k.trim().to_string(), val.to_string()));
            }
            "--reporter" => {
                let v = value(arg)?;
                let (fmt, path) = v.split_once('=').ok_or("--reporter 需要 格式=文件，如 junit=report.xml")?;
                if !matches!(fmt, "junit" | "html" | "json") {
                    return Err(format!("未知的报告格式：{fmt}（junit / html / json）"));
                }
                a.reporters.push((fmt.to_string(), PathBuf::from(path)));
            }
            "-h" | "--help" => return Err(String::new()),
            s if s.starts_with('-') => return Err(format!("未知选项 / unknown option: {s}")),
            s => {
                if dir.is_some() {
                    return Err(format!("多余的参数 / extra argument: {s}"));
                }
                dir = Some(PathBuf::from(s));
            }
        }
    }
    a.dir = dir.ok_or("缺少集合目录 / missing the collection folder")?;
    Ok(a)
}

/// The store key the app uses for this collection (secrets, OAuth 2 tokens).
fn key_of(dir: &std::path::Path) -> String {
    let canon = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let s = canon.to_string_lossy().to_string();
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    let managed = super::managed_root();
    let managed = std::fs::canonicalize(&managed).unwrap_or(managed);
    if let Ok(rel) = canon.strip_prefix(&managed) {
        if let Some(id) = rel.components().next() {
            return format!("id:{}", id.as_os_str().to_string_lossy());
        }
    }
    format!("path:{}", s.to_lowercase())
}

/// Runs `api <args>`; returns the exit code.
pub fn main(args: &[String]) -> i32 {
    let mut out = Out::open();
    match args.first().map(String::as_str) {
        Some("run") => {}
        _ => {
            out.line(USAGE);
            return 2;
        }
    }
    let a = match parse(&args[1..]) {
        Ok(a) => a,
        Err(e) => {
            if !e.is_empty() {
                out.line(&format!("错误 / error: {e}"));
            }
            out.line(USAGE);
            return 2;
        }
    };
    // This machine's data folder: secrets and OAuth 2 tokens.
    if let Some(user_dir) = dirs::data_dir().map(|d| d.join("com.nexterm.app")) {
        let data = crate::storage_location::data_dir_for(user_dir);
        crate::app_paths::init(crate::app_paths::resource_dir(), data);
    }
    let collection = match Collection::open(&a.dir) {
        Ok(c) => c,
        Err(e) => {
            out.line(&format!("错误 / error: {e:#}"));
            return 2;
        }
    };
    let key = key_of(&a.dir);
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            out.line(&format!("错误 / error: {e}"));
            return 2;
        }
    };
    let out = std::sync::Mutex::new(out);
    let code = rt.block_on(async {
        let chain = a.env.as_deref().map(|e| nexterm_api::run::environment_chain(&collection, e)).unwrap_or_default();
        if a.env.is_some() && chain.is_empty() {
            out.lock().unwrap().line(&format!("错误 / error: 找不到环境 / no environment \"{}\"", a.env.clone().unwrap_or_default()));
            return 2;
        }
        let secrets = a.env.as_deref().map(|e| super::store::secrets(&key, e)).unwrap_or_default();
        let mut environment = nexterm_api::prepare::environment_vars(&chain, &secrets);
        for (k, v) in &a.env_vars {
            environment.insert(k.clone(), Value::String(v.clone()));
        }
        let tokens = super::oauth::CollectionTokens { key: key.clone() };
        let scopes = nexterm_api::vars::Scopes {
            global: super::store::global_values(),
            environment,
            process_env: nexterm_api::run::process_env(collection.root(), &chain, true),
            oauth2: nexterm_api::auth::oauth2_variables(&tokens),
            ..Default::default()
        };
        let insecure = a.insecure;
        let timeout = a.timeout;
        let jar = Arc::new(std::sync::Mutex::new(nexterm_api::http::CookieJar::default()));
        let make_client = move || {
            let mut c = ClientConfig::new(Arc::new(DirectConnector::default()));
            c.insecure = insecure;
            c.timeout = timeout;
            c.cookies = Some(Arc::clone(&jar));
            c.spill_dir = Some(super::spill_dir());
            c.windows_logon = true;
            c
        };
        let hooks = AuthHooks { oauth2: Arc::new(tokens), interactive: None };
        let progress = |r: &nexterm_api::runner::ItemResult| {
            let mut o = out.lock().unwrap();
            let status = r.status.map(|s| s.to_string()).unwrap_or_else(|| "—".into());
            o.line(&format!("{} {}  {} {}  {}  {:.0} ms", if r.passed { "✓" } else { "✗" }, r.name, r.method, r.url, status, r.ms));
            if let Some(e) = &r.error {
                o.line(&format!("    {e}"));
            }
            for t in &r.tests {
                o.line(&format!("    {} {}{}", if t.passed { "✓" } else { "✗" }, t.name, t.error.as_ref().map(|e| format!(": {e}")).unwrap_or_default()));
            }
        };
        let result = run_collection(&collection, &a.opts, a.env.as_deref(), scopes, true, &make_client, hooks, &|| false, &progress).await;
        let mut o = out.lock().unwrap();
        let r = match result {
            Ok(r) => r,
            Err(e) => {
                o.line(&format!("错误 / error: {e:#}"));
                return 2;
            }
        };
        o.line(&format!("\n{} 通过 passed, {} 失败 failed, {:.1} s{}", r.passed, r.failed, r.total_ms / 1000.0, if r.stopped { "（提前停止 stopped early）" } else { "" }));
        for (fmt, path) in &a.reporters {
            let text = match fmt.as_str() {
                "junit" => nexterm_api::runner::junit(&r),
                "html" => nexterm_api::runner::html(&r),
                _ => serde_json::to_string_pretty(&r).unwrap_or_default(),
            };
            if let Err(e) = std::fs::write(path, text) {
                o.line(&format!("无法写入报告 / cannot write report {}: {e}", path.display()));
                return 2;
            }
        }
        if r.failed > 0 {
            1
        } else {
            0
        }
    });
    let _ = std::fs::remove_dir_all(super::spill_dir());
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_options() {
        let args: Vec<String> = ["dir", "-e", "dev", "--folder", "users\\", "--iterations", "3", "--bail", "--tags", "a, b", "--env-var", "k=v=1", "--reporter", "junit=out.xml", "--insecure"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let a = parse(&args).unwrap();
        assert_eq!(a.dir, PathBuf::from("dir"));
        assert_eq!(a.env.as_deref(), Some("dev"));
        assert_eq!(a.opts.folder, "users");
        assert_eq!(a.opts.iterations, 3);
        assert!(a.opts.bail && a.insecure);
        assert_eq!(a.opts.include_tags, ["a", "b"]);
        assert_eq!(a.env_vars, [("k".to_string(), "v=1".to_string())]);
        assert_eq!(a.reporters[0].0, "junit");
        assert!(parse(&["--reporter".to_string(), "pdf=x".to_string(), "d".to_string()]).is_err());
        assert!(parse(&[]).is_err());
    }
}
