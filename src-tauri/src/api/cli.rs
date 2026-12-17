//! `nexterm.exe api run <collection> [options]`: the collection runner for CI and scripts,
//! without the window. Exit code 0 when every request passed, 1 when something failed (a request
//! that could not be sent, a failed assertion or test, a script error — Bruno's CLI rule), 2 for
//! usage errors. The user named the folder on the command line, so the collection counts as
//! trusted (`trust.rs`): scripts run, `process.env` includes this machine's environment, NTLM may
//! sign in as the Windows logon, and the collection's TLS settings apply (client certificates,
//! CA, "ignore certificate errors": `tls_setup_as`), plus `--cacert` / `--insecure`. Requests go
//! out over plain TCP (no session route): through `--proxy`, else the collection's own proxy
//! (`config.proxy`), else the system proxy (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` with
//! `NO_PROXY`, else the Windows proxy settings); `--noproxy` goes direct.
//! Secret variables and OAuth 2 tokens come from this machine's Nexterm data folder.
//!
//! The release exe is a GUI program: run it as `nexterm.exe api run ... | Out-Host` (PowerShell)
//! or `start /wait` (cmd) so the shell waits for it and shows the output.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use nexterm_api::collection::Collection;
use nexterm_api::http::ClientConfig;
use nexterm_api::net::{Connector, Dialed, DirectConnector, TlsOptions};
use nexterm_api::runner::{failure_lines, read_data_file, run_collection, RunnerOptions};
use nexterm_api::run::AuthHooks;
use serde_json::Value;

use crate::models::ProxyConfig;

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
  --reporter-junit <文件>     同 --reporter junit=<文件>（-html、-json 同理）/ same as --reporter junit=<file>
  --insecure                  不验证 TLS 证书 / do not verify TLS certificates
  --cacert <文件>             额外信任的 CA 证书（PEM）/ extra trusted CA certificates (PEM)
  --proxy <地址>              经这个代理（http:// socks5:// socks4://）/ use this proxy
  --noproxy                   不用任何代理 / no proxy at all
  --timeout <毫秒>            单个请求超时 / per-request timeout (ms)
  --stream-max-messages <n>   WebSocket / gRPC / 订阅 / SSE 收到 n 条后结束 / end streams after n messages
                              （默认 default: gRPC 到调用结束 until the call ends, WebSocket 与发送条数相同 as many as sent, SSE / 订阅 1）
  --stream-timeout <毫秒>     流最多保持多久，默认 10000 / longest a stream stays open (ms, default 10000)";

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
    cacert: Option<PathBuf>,
    /// `Some(None)`: `--noproxy`.
    proxy: Option<Option<String>>,
}

fn parse(args: &[String]) -> Result<Args, String> {
    let mut it = args.iter();
    let mut dir = None;
    let mut a = Args {
        dir: PathBuf::new(),
        env: None,
        opts: RunnerOptions { iterations: 1, ..Default::default() },
        env_vars: vec![],
        reporters: vec![],
        insecure: false,
        timeout: None,
        cacert: None,
        proxy: None,
    };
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
            "--cacert" => a.cacert = Some(PathBuf::from(value(arg)?)),
            "--proxy" => {
                let v = value(arg)?;
                parse_proxy(&v).ok_or_else(|| format!("--proxy 地址无效 / invalid proxy: {v}"))?;
                a.proxy = Some(Some(v));
            }
            "--noproxy" => a.proxy = Some(None),
            "--stream-max-messages" => a.opts.stream.max_messages = Some(value(arg)?.parse::<usize>().ok().filter(|n| *n > 0).ok_or("--stream-max-messages 需要正整数")?),
            "--stream-timeout" => a.opts.stream.max_duration = Duration::from_millis(value(arg)?.parse::<u64>().ok().filter(|n| *n > 0).ok_or("--stream-timeout 需要毫秒数")?),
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
            r @ ("--reporter-junit" | "--reporter-html" | "--reporter-json") => {
                let path = value(arg)?;
                a.reporters.push((r.trim_start_matches("--reporter-").to_string(), PathBuf::from(path)));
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

// ---- proxies

/// `http://user:pass@host:port`, `socks5://host:port`, `host:port` (HTTP).
fn parse_proxy(text: &str) -> Option<ProxyConfig> {
    let t = text.trim();
    let with_scheme = if t.contains("://") { t.to_string() } else { format!("http://{t}") };
    let u = url::Url::parse(&with_scheme).ok()?;
    let kind = match u.scheme() {
        // A TLS connection to the proxy itself is not supported: HTTP CONNECT.
        "http" | "https" => "http",
        "socks5" | "socks5h" => "socks5",
        "socks4" | "socks4a" => "socks4",
        _ => return None,
    };
    let host = u.host_str()?.trim_start_matches('[').trim_end_matches(']').to_string();
    let port = u.port_or_known_default().or(match kind {
        "socks5" | "socks4" => Some(1080),
        _ => Some(80),
    })?;
    let dec = |s: &str| percent_decode(s);
    Some(ProxyConfig {
        kind: kind.into(),
        host,
        port,
        username: Some(dec(u.username())).filter(|s| !s.is_empty()),
        password: u.password().map(dec).filter(|s| !s.is_empty()),
        command: None,
    })
}

fn percent_decode(s: &str) -> String {
    url::form_urlencoded::parse(format!("x={}", s.replace('+', "%2B")).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default()
}

/// Whether `host` matches a bypass entry: `*`, `host`, `.suffix` / `*.suffix`, `prefix*`
/// (`127.*`, Windows), `<local>` (names without a dot, Windows).
fn bypassed(host: &str, list: &[String]) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    list.iter().any(|p| {
        let p = p.trim().to_ascii_lowercase();
        let p = p.split(':').next().unwrap_or("").to_string();
        if p.is_empty() {
            return false;
        }
        if p == "<local>" {
            return !host.contains('.') && !host.contains(':');
        }
        if p == "*" || p == host {
            return true;
        }
        if let Some(suffix) = p.strip_prefix("*.").or_else(|| p.strip_prefix('.')) {
            return host == suffix || host.ends_with(&format!(".{suffix}"));
        }
        if let Some(suffix) = p.strip_prefix('*') {
            return host.ends_with(suffix);
        }
        if let Some(prefix) = p.strip_suffix('*') {
            return host.starts_with(prefix);
        }
        false
    })
}

/// Through a proxy, except for the hosts in `bypass` (and always direct to this machine).
struct ProxyConnector {
    proxy: ProxyConfig,
    bypass: Vec<String>,
    source: &'static str,
}

impl Connector for ProxyConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, anyhow::Result<Dialed>> {
        Box::pin(async move {
            let local = matches!(host.trim_start_matches('[').trim_end_matches(']'), "localhost" | "127.0.0.1" | "::1");
            if local || bypassed(host, &self.bypass) {
                return DirectConnector::default().dial(host, port).await;
            }
            let started = std::time::Instant::now();
            let tcp = crate::net::connect_tcp(host, port, Some(&self.proxy), Duration::from_secs(30)).await?;
            Ok(Dialed { stream: Box::new(tcp), dns: None, connect: started.elapsed(), remote_addr: None })
        })
    }

    fn describe(&self) -> String {
        format!("经{} {}:{}", self.source, self.proxy.host, self.proxy.port)
    }
}

fn env_var(names: &[&str]) -> Option<String> {
    names.iter().find_map(|n| std::env::var(n).ok()).map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// The system proxy: the environment (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`),
/// else the Windows proxy settings (`ProxyEnable` / `ProxyServer` / `ProxyOverride`).
fn system_proxy() -> Option<(ProxyConfig, Vec<String>)> {
    let split = |v: &str| v.split([',', ';']).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>();
    if let Some(p) = env_var(&["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]).and_then(|v| parse_proxy(&v)) {
        return Some((p, env_var(&["NO_PROXY", "no_proxy"]).map(|v| split(&v)).unwrap_or_default()));
    }
    let (server, bypass) = windows_proxy()?;
    // "host:port", or per scheme: "http=h:p;https=h:p;socks=h:p".
    let pick = |scheme: &str| server.split(';').find_map(|part| part.trim().strip_prefix(&format!("{scheme}="))).map(str::to_string);
    let proxy = if server.contains('=') {
        pick("https").or_else(|| pick("http")).and_then(|p| parse_proxy(&p)).or_else(|| pick("socks").and_then(|p| parse_proxy(&format!("socks4://{p}"))))
    } else {
        parse_proxy(&server)
    }?;
    Some((proxy, split(&bypass)))
}

#[cfg(windows)]
fn windows_proxy() -> Option<(String, String)> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings");
    let dword = |name: &str| -> Option<u32> {
        let mut v = 0u32;
        let mut len = 4u32;
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), wide(name).as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut v as *mut u32 as *mut _, &mut len) };
        (r == ERROR_SUCCESS).then_some(v)
    };
    let string = |name: &str| -> Option<String> {
        let mut buf = vec![0u16; 4096];
        let mut len = (buf.len() * 2) as u32;
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), wide(name).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr() as *mut _, &mut len) };
        if r != ERROR_SUCCESS {
            return None;
        }
        let units = (len as usize / 2).min(buf.len());
        Some(String::from_utf16_lossy(&buf[..units]).trim_end_matches('\0').to_string())
    };
    if dword("ProxyEnable")? == 0 {
        return None;
    }
    let server = string("ProxyServer").filter(|s| !s.trim().is_empty())?;
    Some((server, string("ProxyOverride").unwrap_or_default()))
}

#[cfg(not(windows))]
fn windows_proxy() -> Option<(String, String)> {
    None
}

/// The route of the run: `--noproxy` / `--proxy`, the collection's proxy, the system proxy.
fn connector(proxy_arg: &Option<Option<String>>, root: &Value) -> Arc<dyn Connector> {
    match proxy_arg {
        Some(None) => return Arc::new(DirectConnector::default()),
        Some(Some(url)) => {
            if let Some(p) = parse_proxy(url) {
                let bypass = env_var(&["NO_PROXY", "no_proxy"]).map(|v| v.split(',').map(|s| s.trim().to_string()).collect()).unwrap_or_default();
                return Arc::new(ProxyConnector { proxy: p, bypass, source: "代理" });
            }
        }
        None => {}
    }
    if root.pointer("/config/proxy/disabled").and_then(Value::as_bool) == Some(true) {
        return Arc::new(DirectConnector::default());
    }
    if let Some((proxy, bypass)) = super::route::collection_proxy(root) {
        return Arc::new(ProxyConnector { proxy, bypass, source: "集合代理" });
    }
    match system_proxy() {
        Some((proxy, bypass)) => Arc::new(ProxyConnector { proxy, bypass, source: "系统代理" }),
        None => Arc::new(DirectConnector::default()),
    }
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
        // The collection's TLS settings (client certificates, CA, ignore certificate errors).
        let mut template = ClientConfig::new(Arc::new(DirectConnector::default()));
        match super::ApiManager::default().collection(collection.root(), &key) {
            Ok(state) => {
                if let Err(e) = super::commands::tls_setup_as(&state, &chain, &scopes, &mut template, true) {
                    out.lock().unwrap().line(&format!("错误 / error: {e:#}"));
                    return 2;
                }
            }
            Err(e) => {
                out.lock().unwrap().line(&format!("错误 / error: {e:#}"));
                return 2;
            }
        }
        if let Some(p) = &a.cacert {
            match std::fs::read(p).map_err(anyhow::Error::from).and_then(|b| TlsOptions::roots_from(&b)) {
                Ok(roots) => template.roots.extend(roots),
                Err(e) => {
                    out.lock().unwrap().line(&format!("错误 / error: 无法读取 CA 证书 / cannot read {}: {e:#}", p.display()));
                    return 2;
                }
            }
        }
        if a.insecure {
            template.insecure = true;
        }
        let root_json = collection.read(nexterm_api::collection::ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Null);
        template.connector = connector(&a.proxy, &root_json);
        let route = template.connector.describe();
        if route != "直连" {
            out.lock().unwrap().line(&format!("路由 / route: {route}"));
        }
        template.timeout = a.timeout;
        template.cookies = Some(Arc::new(std::sync::Mutex::new(nexterm_api::http::CookieJar::default())));
        template.spill_dir = Some(super::spill_dir());
        let template = Arc::new(template);
        let make_client = {
            let t = Arc::clone(&template);
            move || {
                let mut c = nexterm_api::run::client_like(&t);
                c.timeout = t.timeout;
                c
            }
        };
        let hooks = AuthHooks { oauth2: Arc::new(tokens), interactive: None };
        let progress = |r: &nexterm_api::runner::ItemResult| {
            let mut o = out.lock().unwrap();
            let status = match r.status {
                Some(s) if r.kind == "grpc" => format!("{s} {}", r.status_text.split(' ').next().unwrap_or("")),
                Some(s) => s.to_string(),
                None => "—".into(),
            };
            let mark = if r.skipped { "○" } else if r.passed { "✓" } else { "✗" };
            let stream = r
                .messages
                .map(|n| format!("  ⇄ {n}{}", r.ended.as_deref().map(|e| format!(" ({e})")).unwrap_or_default()))
                .unwrap_or_default();
            o.line(&format!("{mark} {}  {} {}  {}  {:.0} ms{stream}{}", r.name, r.method, r.url, status, r.ms, if r.skipped { "  (skipped)" } else { "" }));
            if let Some(e) = &r.error {
                o.line(&format!("    {e}"));
            }
            for t in &r.assertions {
                o.line(&format!("    {} assert {}{}", if t.passed { "✓" } else { "✗" }, t.name, t.error.as_ref().map(|e| format!(": {e}")).unwrap_or_default()));
            }
            for t in &r.tests {
                o.line(&format!("    {} {}{}", if t.passed { "✓" } else { "✗" }, t.name, t.error.as_ref().map(|e| format!(": {e}")).unwrap_or_default()));
            }
            for e in &r.script_errors {
                o.line(&format!("    ✗ {e}"));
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
        let checks = |p: usize, f: usize, zh: &str, en: &str| if p + f > 0 { format!(", {zh} {en} {p}/{}", p + f) } else { String::new() };
        o.line(&format!(
            "\n{} 通过 passed, {} 失败 failed{}{}{}, {:.1} s{}",
            r.passed,
            r.failed,
            if r.skipped > 0 { format!(", {} 跳过 skipped", r.skipped) } else { String::new() },
            checks(r.assertions_passed, r.assertions_failed, "断言", "assertions"),
            checks(r.tests_passed, r.tests_failed, "测试", "tests"),
            r.total_ms / 1000.0,
            if r.stopped { "（提前停止 stopped early）" } else { "" }
        ));
        if r.any_failed() {
            for it in r.items.iter().filter(|i| !i.passed && !i.skipped).take(50) {
                o.line(&format!("  ✗ {}: {}", it.name, failure_lines(it).first().cloned().unwrap_or_default()));
            }
        }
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
        if r.any_failed() {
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
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let a = parse(&s(&["d", "--reporter-junit", "j.xml", "--stream-max-messages", "5", "--stream-timeout", "2500", "--proxy", "socks5://u:p%40ss@127.0.0.1:1080", "--cacert", "ca.pem"])).unwrap();
        assert_eq!(a.reporters[0], ("junit".to_string(), PathBuf::from("j.xml")));
        assert_eq!(a.opts.stream.max_messages, Some(5));
        assert_eq!(a.opts.stream.max_duration, Duration::from_millis(2500));
        assert_eq!(a.proxy, Some(Some("socks5://u:p%40ss@127.0.0.1:1080".to_string())));
        assert_eq!(a.cacert, Some(PathBuf::from("ca.pem")));
        assert_eq!(parse(&s(&["d", "--noproxy"])).unwrap().proxy, Some(None));
        assert!(parse(&s(&["d", "--proxy", "ftp://x:1"])).is_err());
        assert!(parse(&s(&["d", "--stream-max-messages", "0"])).is_err());
    }

    #[test]
    fn proxies() {
        let p = parse_proxy("socks5://u:p%40ss@127.0.0.1:1080").unwrap();
        assert_eq!((p.kind.as_str(), p.host.as_str(), p.port, p.username.as_deref(), p.password.as_deref()), ("socks5", "127.0.0.1", 1080, Some("u"), Some("p@ss")));
        let p = parse_proxy("proxy.lan:3128").unwrap();
        assert_eq!((p.kind.as_str(), p.port, p.username), ("http", 3128, None));
        assert_eq!(parse_proxy("http://proxy.lan").unwrap().port, 80);
        assert!(parse_proxy("ftp://x").is_none());
        let list: Vec<String> = ["localhost", "*.corp", ".lan", "127.*", "<local>", "10.0.0.1:8080"].iter().map(|s| s.to_string()).collect();
        assert!(bypassed("api.corp", &list) && bypassed("corp", &list) && bypassed("x.lan", &list));
        assert!(bypassed("127.0.0.2", &list) && bypassed("intranet", &list) && bypassed("10.0.0.1", &list));
        assert!(!bypassed("example.com", &list));
        // The collection's proxy (`inherit: false`), a disabled one, none.
        let root = serde_json::json!({ "config": { "proxy": { "inherit": false, "config": { "protocol": "http", "hostname": "p.local", "port": 8080 } } } });
        assert!(connector(&None, &root).describe().contains("p.local:8080"));
        assert_eq!(connector(&Some(None), &root).describe(), "直连");
        let disabled = serde_json::json!({ "config": { "proxy": { "disabled": true } } });
        assert_eq!(connector(&None, &disabled).describe(), "直连");
        assert!(connector(&Some(Some("socks5://127.0.0.1:9".into())), &root).describe().contains("127.0.0.1:9"));
    }
}
