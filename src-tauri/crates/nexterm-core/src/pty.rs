//! Local pseudo terminals (ConPTY on Windows) through portable-pty: starts the shell a
//! `PtySpec` describes, streams its output to an `OutputSink` and injects the shell
//! integration into WSL / Git Bash. The app's `local_pty.rs` builds the spec from a session.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use anyhow::{Context, Result};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};

use crate::models::EnvVar;
use crate::shell_integration::{Injector, Step};
use crate::sink::{ControlMsg, OutputSink};

/// Loads the bundled ConPTY (resources/conpty: Microsoft.Windows.Console.ConPTY, the
/// conpty.dll + OpenConsole.exe that Windows Terminal ships) before the first pseudo
/// console is created; local terminals always use it, whatever the Windows version.
/// portable-pty prefers a `conpty.dll` that loads by name, and a module already loaded
/// is found by its name, so loading it once by full path is enough. conpty.dll starts
/// `<arch>\OpenConsole.exe` from its own folder. Only if it is missing or fails to load
/// (e.g. an ARM64 build, the DLL is x64) does the system ConPTY get used.
pub fn preload_bundled_conpty() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| load_conpty_dll(&crate::paths::resource("conpty").join("conpty.dll")));
}

fn load_conpty_dll(dll: &std::path::Path) {
    if !cfg!(windows) {
        return;
    }
    if !dll.is_file() {
        eprintln!("bundled ConPTY not found at {}, using the system one", dll.display());
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        // Stays loaded for the life of the process (portable-pty keeps function
        // pointers into it).
        let module = unsafe { windows_sys::Win32::System::LibraryLoader::LoadLibraryW(wide.as_ptr()) };
        if module == 0 {
            eprintln!("loading {} failed ({}), using the system ConPTY", dll.display(), std::io::Error::last_os_error());
        }
    }
}

/// The program a local pane starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyShell {
    Powershell,
    Cmd,
    Wsl,
    /// Git for Windows' bash (`git_bash.rs`).
    GitBash,
    /// A command line ("double quoted" parts kept together); None or blank: the
    /// [`default_command`].
    Custom(Option<String>),
    /// Any other protocol: plain powershell.exe (the login shell outside Windows), without
    /// the shell integration arguments.
    Default,
}

/// What to start in a new pseudo terminal.
#[derive(Debug, Clone)]
pub struct PtySpec {
    /// Passed back to the sink with every output chunk and state change.
    pub instance_id: String,
    pub shell: PtyShell,
    pub cols: u16,
    pub rows: u16,
    /// $TERM; blank: xterm-256color.
    pub term: String,
    /// None: the user's home folder; blank: the current folder.
    pub working_dir: Option<String>,
    /// Typed once the shell is up (after the shell integration loader, if any).
    pub startup_command: Option<String>,
    /// Extra environment variables, set after TERM / COLORTERM in this order (the app
    /// passes the agent hook endpoint here, see its `agent.rs`).
    pub env: Vec<(String, String)>,
    /// The session's environment variables, exported by the shell integration scripts
    /// (WSL / Git Bash; see `shell_integration::upload_script`).
    pub session_env: Vec<EnvVar>,
}

/// Write, resize and close the pseudo terminal (served on its own thread).
pub type PtyHandle = std_mpsc::Sender<ControlMsg>;

pub fn spawn_pty(spec: PtySpec, sink: Arc<dyn OutputSink>) -> Result<PtyHandle> {
    let PtySpec { instance_id, shell, cols, rows, term, working_dir, startup_command, env, session_env } = spec;
    preload_bundled_conpty();
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .context("无法创建本地 ConPTY 伪终端")?;

    let git_bash = if shell == PtyShell::GitBash { crate::git_bash::find() } else { None };
    let mut cmd = match &shell {
        PtyShell::GitBash => {
            let bash = git_bash
                .clone()
                .context("找不到 Git Bash（Git for Windows 的 bin\\bash.exe），请先安装 Git for Windows，或用自定义命令指定 bash.exe 的路径")?;
            let mut c = CommandBuilder::new(bash);
            c.args(["--login", "-i"]);
            // Git's /etc/profile then stays in the working directory instead of cd-ing home.
            c.env("CHERE_INVOKING", "1");
            c
        }
        PtyShell::Powershell => {
            let mut c = CommandBuilder::new("powershell.exe");
            c.arg("-NoLogo");
            if crate::shell_integration::enabled() {
                c.args(crate::shell_integration::powershell_args());
            }
            c
        }
        PtyShell::Cmd => CommandBuilder::new("cmd.exe"),
        PtyShell::Wsl => CommandBuilder::new("wsl.exe"),
        PtyShell::Custom(shell_command) => {
            let raw_cmd = shell_command
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(default_command);
            let parts = split_command_line(&raw_cmd);
            let prog = parts.first().cloned().unwrap_or_else(default_command);
            let mut c = CommandBuilder::new(prog);
            for arg in parts.iter().skip(1) {
                c.arg(arg);
            }
            if crate::shell_integration::enabled() && crate::shell_integration::is_plain_powershell(&parts) {
                c.args(crate::shell_integration::powershell_args());
            }
            c
        }
        PtyShell::Default if cfg!(windows) => CommandBuilder::new("powershell.exe"),
        PtyShell::Default => {
            let mut c = CommandBuilder::new(login_shell());
            c.arg("-l");
            c
        }
    };

    let started_program = cmd.get_argv().first().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    cmd.env(
        "TERM",
        if term.trim().is_empty() {
            "xterm-256color"
        } else {
            term.trim()
        },
    );
    cmd.env("COLORTERM", "truecolor");
    for (key, value) in &env {
        cmd.env(key, value);
    }

    if let Some(ref wd) = working_dir {
        if !wd.trim().is_empty() {
            cmd.cwd(wd);
        }
    } else if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .context("启动本地终端进程失败")?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .context("克隆 PTY 读取流失败")?;
    let writer: SharedWriter = Arc::new(Mutex::new(
        pair.master.take_writer().context("获取 PTY 写入流失败")?,
    ));
    let master = pair.master;

    sink.emit_state(&instance_id, "connected", None);

    let startup = startup_command
        .filter(|s| !s.trim().is_empty())
        .map(|mut line| {
            line.push_str("\r\n");
            line
        });
    // WSL / Git Bash: shell integration typed into the shell like SSH (see
    // shell_integration.rs); a separate sh (wsl.exe in the same distro and user, or Git's
    // bash) checks the shell and writes the scripts to the /tmp the pane's shell sees.
    let side_sh: Option<SideSh> = if !crate::shell_integration::enabled() {
        None
    } else {
        match shell {
            // `wsl.exe --exec` may not set $SHELL; fall back to the passwd entry.
            PtyShell::Wsl => Some(SideSh {
                command: Arc::new(|| {
                    let mut c = Command::new("wsl.exe");
                    c.args(["--exec", "sh", "-s"]);
                    c
                }),
                prelude: "[ -n \"${SHELL-}\" ] || SHELL=$(getent passwd \"$(id -u)\" | cut -d: -f7)".into(),
            }),
            PtyShell::GitBash => git_bash.map(|bash| SideSh {
                command: Arc::new(move || crate::git_bash::sh_command(&bash)),
                prelude: "SHELL=/usr/bin/bash".into(),
            }),
            // Outside Windows the pane's shell runs right here: a plain `sh -s` beside it sees
            // the same /tmp. The upload script checks $SHELL, so it names the started program.
            PtyShell::Custom(_) | PtyShell::Default if !cfg!(windows) => Some(SideSh {
                command: Arc::new(|| {
                    let mut c = Command::new("sh");
                    c.arg("-s");
                    c
                }),
                prelude: format!("SHELL={}", sh_quote(&started_program)),
            }),
            _ => None,
        }
    };
    let injector = side_sh.is_some().then(|| Arc::new(Mutex::new(Injector::new(Instant::now()))));
    match (&injector, side_sh) {
        (Some(injector), Some(side)) => {
            drive_injection(side, Arc::clone(injector), Arc::clone(&writer), Arc::clone(&sink), instance_id.clone(), startup, session_env)
        }
        _ => {
            if let Some(line) = startup {
                write_pty(&writer, line.as_bytes());
            }
        }
    }

    let (ctrl_tx, ctrl_rx) = std_mpsc::channel::<ControlMsg>();

    // Dedicated OS thread for reading ConPTY output
    let reader_id = instance_id.clone();
    let reader_sink = Arc::clone(&sink);
    let reader_injector = injector.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    reader_sink.emit_state(
                        &reader_id,
                        "disconnected",
                        Some("终端进程已退出".into()),
                    );
                    break;
                }
                Ok(n) => match &reader_injector {
                    // Held under the lock, so output released by the driver keeps its order.
                    Some(injector) => {
                        let mut inj = lock(injector);
                        let shown = if inj.is_done() { buf[..n].to_vec() } else { inj.output(&buf[..n], Instant::now()) };
                        if !shown.is_empty() {
                            reader_sink.emit_output(&reader_id, &shown);
                        }
                    }
                    None => reader_sink.emit_output(&reader_id, &buf[..n]),
                },
                Err(err) => {
                    reader_sink.emit_state(
                        &reader_id,
                        "disconnected",
                        Some(format!("终端已关闭: {}", err)),
                    );
                    break;
                }
            }
        }
    });

    // Dedicated OS thread for ConPTY write, resize, and process lifecycle (no Tokio runtime required)
    std::thread::spawn(move || {
        while let Ok(msg) = ctrl_rx.recv() {
            match msg {
                ControlMsg::Write(data) => {
                    if let Some(injector) = &injector {
                        lock(injector).user_input(&data);
                    }
                    if !write_pty(&writer, &data) {
                        break;
                    }
                }
                ControlMsg::Resize(new_cols, new_rows) => {
                    let _ = master.resize(PtySize {
                        rows: new_rows.max(2),
                        cols: new_cols.max(10),
                        pixel_width: 0,
                        pixel_height: 0,
                    });
                }
                ControlMsg::Close => {
                    let _ = child.kill();
                    break;
                }
            }
        }
        drop(writer);
        drop(master);
        let _ = child.kill();
    });

    Ok(ctrl_tx)
}


type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn write_pty(writer: &SharedWriter, data: &[u8]) -> bool {
    let mut w = lock(writer);
    w.write_all(data).is_ok() && w.flush().is_ok()
}

/// The sh beside a local pane that uploads the shell integration scripts.
struct SideSh {
    /// A new `sh -s` (script on stdin) in the pane's environment: for WSL the default
    /// distribution and user, the same as the pane's plain `wsl.exe`.
    command: Arc<dyn Fn() -> Command + Send + Sync>,
    /// Run before the upload script (sets $SHELL, which it checks).
    prelude: String,
}

impl SideSh {
    fn run(&self, script: &str, timeout: Duration) -> Option<String> {
        run_sh((self.command)(), script, timeout)
    }
}

/// Runs a POSIX sh script on the command's stdin; stdout, or None on failure or after `timeout`.
fn run_sh(mut cmd: Command, script: &str, timeout: Duration) -> Option<String> {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().ok()?;
    // Written on its own thread: a full pipe must not block past the timeout.
    let mut stdin = child.stdin.take()?;
    let script = script.to_string();
    std::thread::spawn(move || {
        let _ = stdin.write_all(script.as_bytes());
    });
    let give_up = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                child.stdout.take()?.read_to_string(&mut out).ok()?;
                return status.success().then_some(out);
            }
            Ok(None) if Instant::now() < give_up => std::thread::sleep(Duration::from_millis(30)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
}

/// Uploads the scripts beside the pane, then types the loader once the prompt is drawn
/// (the SSH loop in ssh_conn.rs does the same), and the startup command after it.
fn drive_injection(
    side: SideSh,
    injector: Arc<Mutex<Injector>>,
    writer: SharedWriter,
    sink: Arc<dyn OutputSink>,
    instance_id: String,
    startup: Option<String>,
    env: Vec<EnvVar>,
) {
    let token: String = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
    // 0: running, 1: scripts in place, 2: nothing uploaded.
    let upload = Arc::new(AtomicU8::new(0));
    let side = Arc::new(side);
    {
        let (injector, upload, side) = (Arc::clone(&injector), Arc::clone(&upload), Arc::clone(&side));
        let script = format!("{}\n{}", side.prelude, crate::shell_integration::upload_script(&token, &env));
        std::thread::spawn(move || {
            let ok = side.run(&script, Duration::from_secs(8)).is_some_and(|out| crate::shell_integration::upload_ok(&out));
            upload.store(if ok { 1 } else { 2 }, Ordering::Release);
            lock(&injector).set_shell_ok(ok);
        });
    }
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(30));
            let now = Instant::now();
            let inject = {
                let mut inj = lock(&injector);
                if inj.is_done() {
                    break;
                }
                if inj.deadline().is_some_and(|d| now < d) {
                    continue;
                }
                match inj.tick(now) {
                    Step::Inject => true,
                    // Under the lock: the reader passes later output straight through.
                    Step::Emit(bytes) => {
                        sink.emit_output(&instance_id, &bytes);
                        false
                    }
                    Step::Nothing => false,
                }
            };
            // Not under the lock: the reader must keep draining while the line goes out.
            if inject {
                write_pty(&writer, crate::shell_integration::loader_line(&token).as_bytes());
            }
        }
        let loaded = lock(&injector).loaded;
        if let Some(line) = startup {
            write_pty(&writer, line.as_bytes());
        }
        // The upload may still be running when the injector gave up.
        let give_up = Instant::now() + Duration::from_secs(10);
        while !loaded && upload.load(Ordering::Acquire) == 0 && Instant::now() < give_up {
            std::thread::sleep(Duration::from_millis(100));
        }
        if !loaded && upload.load(Ordering::Acquire) == 1 {
            let _ = side.run(&crate::shell_integration::cleanup_script(&token), Duration::from_secs(8));
        }
    });
}

/// What a custom pane without a command starts: powershell.exe on Windows, else the user's
/// login shell as a login shell.
fn default_command() -> String {
    if cfg!(windows) {
        "powershell.exe".into()
    } else {
        format!("{} -l", login_shell())
    }
}

/// `$SHELL`, else bash, else /bin/sh (no spaces expected: it is split like a typed command
/// line). A service account's nologin / false counts as none.
pub fn login_shell() -> String {
    pick_login_shell(std::env::var("SHELL").ok().as_deref(), std::path::Path::new("/bin/bash").is_file())
}

fn pick_login_shell(shell: Option<&str>, have_bash: bool) -> String {
    let usable = |s: &&str| !s.is_empty() && !matches!(s.rsplit('/').next(), Some("nologin" | "false"));
    match shell.map(str::trim).filter(usable) {
        Some(s) => s.to_string(),
        None if have_bash => "/bin/bash".into(),
        None => "/bin/sh".into(),
    }
}

/// Single-quoted for sh.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Split a command line on whitespace, keeping "double quoted" segments together.
fn split_command_line(input: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in input.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    parts.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        parts.push(current);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::{pick_login_shell, sh_quote, split_command_line};

    #[test]
    fn login_shell_skips_service_accounts() {
        assert_eq!(pick_login_shell(Some("/usr/bin/zsh"), true), "/usr/bin/zsh");
        assert_eq!(pick_login_shell(Some("/usr/sbin/nologin"), true), "/bin/bash");
        assert_eq!(pick_login_shell(Some("/bin/false"), false), "/bin/sh");
        assert_eq!(pick_login_shell(Some("  "), false), "/bin/sh");
        assert_eq!(pick_login_shell(None, true), "/bin/bash");
    }

    #[test]
    fn sh_quote_escapes_single_quotes() {
        assert_eq!(sh_quote("/bin/bash"), "'/bin/bash'");
        assert_eq!(sh_quote("a'b"), r"'a'\''b'");
    }

    #[test]
    fn test_split_command_line_with_quotes() {
        let parts = split_command_line(
            r#"C:/WINDOWS/system32/cmd.exe  /s /k "C:/Program Files/clink/clink_x64.exe" inject"#,
        );
        assert_eq!(
            parts,
            vec![
                "C:/WINDOWS/system32/cmd.exe",
                "/s",
                "/k",
                "C:/Program Files/clink/clink_x64.exe",
                "inject"
            ]
        );
    }
}

#[cfg(test)]
mod wsl_integration {
    use super::*;

    #[derive(Default)]
    struct Collect(Mutex<Vec<u8>>);

    impl OutputSink for Collect {
        fn emit_output(&self, _id: &str, data: &[u8]) {
            lock(&self.0).extend_from_slice(data);
        }
        fn emit_state(&self, _id: &str, _status: &str, _message: Option<String>) {}
    }

    /// Default WSL distribution (bash / zsh / fish login shell; startup files are only read):
    /// `cargo test --lib wsl_integration -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn loads_automatically_and_hides_the_loader() {
        let spec = PtySpec {
            instance_id: "w".into(),
            shell: PtyShell::Wsl,
            cols: 120,
            rows: 30,
            term: String::new(),
            working_dir: None,
            startup_command: None,
            env: Vec::new(),
            session_env: Vec::new(),
        };
        let sink = Arc::new(Collect::default());
        let tx = spawn_pty(spec, sink.clone()).unwrap();
        let text = || String::from_utf8_lossy(&lock(&sink.0)).to_string();
        let start = Instant::now();
        let mut answered = false;
        while !text().contains("\x1b]133;A") && start.elapsed() < Duration::from_secs(20) {
            if !answered && text().contains("\x1b[6n") {
                let _ = tx.send(ControlMsg::Write(b"\x1b[1;1R".to_vec()));
                answered = true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(500));
        let shown = text();
        eprintln!("{shown:?}");
        assert!(shown.contains("\x1b]133;A"), "integration never loaded");
        assert!(!shown.contains("nexterm-si"), "loader line showed");
        let _ = tx.send(ControlMsg::Write(b"sleep 0.3\r".to_vec()));
        std::thread::sleep(Duration::from_secs(2));
        assert!(text().contains("\x1b]633;E;sleep 0.3\x07"), "no command reported");
        let _ = tx.send(ControlMsg::Close);
    }
}

#[cfg(all(test, windows))]
mod powershell_integration {
    /// Real ConPTY + powershell.exe (Windows, slow): `cargo test --lib powershell_integration -- --ignored`.
    #[test]
    #[ignore]
    fn reports_command_line_start_and_exit_code() {
        use base64::Engine;
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        // Never read the developer's own history. PSReadLine 2.0 replays saved
        // lines through AddToHistoryHandler on the first interactive read.
        let tmp = tempfile::tempdir().unwrap();
        let history = tmp.path().join("history.txt");
        let saved: String = (0..120).map(|i| format!("Get-Item NX_HISTORY_{i}\r\n")).collect();
        std::fs::write(&history, saved).unwrap();
        let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut c = CommandBuilder::new("powershell.exe");
        c.env("NX_TEST_HISTORY", history.as_os_str());
        // Select the module before ConsoleHost auto-imports it. Re-importing
        // another version later cannot unload the first PSReadLine assembly.
        if let Some(path) = std::env::var_os("NX_TEST_PSMODULEPATH") {
            c.env("PSModulePath", path);
        }
        // Keep the production flags and payload. Inject the equivalent of a
        // user profile into the isolated console, never change the real profile.
        let setup = r#"
Set-PSReadLineOption -HistorySavePath $env:NX_TEST_HISTORY
Set-PSReadLineOption -AddToHistoryHandler { param($line) $false }
Write-Host "NX_PSRL=$((Get-Module PSReadLine).Version)"
"#;
        let mut args = crate::shell_integration::powershell_args();
        let payload = args.last_mut().unwrap();
        let mut bytes: Vec<u8> = setup.encode_utf16().flat_map(u16::to_le_bytes).collect();
        bytes.extend(base64::engine::general_purpose::STANDARD.decode(&*payload).unwrap());
        *payload = base64::engine::general_purpose::STANDARD.encode(bytes);
        c.args(["-NoLogo", "-NoProfile"]);
        c.args(args);
        let mut child = pair.slave.spawn_command(c).unwrap();
        drop(pair.slave);
        let mut r = pair.master.try_clone_reader().unwrap();
        let mut w = pair.master.take_writer().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || { let mut b = [0u8; 4096]; while let Ok(n) = r.read(&mut b) { if n == 0 { break; } if tx.send(b[..n].to_vec()).is_err() { break; } } });
        let mut v = Vec::new();
        let start = std::time::Instant::now();
        let mut step = 0;
        while start.elapsed() < std::time::Duration::from_secs(25) {
            if let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                if chunk.windows(4).any(|x| x == b"\x1b[6n") { let _ = std::io::Write::write_all(&mut w, b"\x1b[1;1R"); }
                v.extend_from_slice(&chunk);
            }
            let text = String::from_utf8_lossy(&v).to_string();
            if step == 0 && text.matches("133;A").count() >= 1 {
                let _ = std::io::Write::write_all(&mut w, b"Write-Output hi; cmd /c exit 3\r");
                step = 1;
            } else if step == 1 && text.matches("133;A").count() >= 2 {
                let _ = std::io::Write::write_all(&mut w, b"Write-Output NX_STATUS=$?\r");
                step = 2;
            } else if step == 2 && text.matches("133;A").count() >= 3 {
                // Empty line must not trigger a synthetic command start.
                let _ = std::io::Write::write_all(&mut w, b"\r");
                step = 3;
            } else if step == 3 && text.matches("133;A").count() >= 4 {
                step = 4;
                break;
            }
        }
        let _ = child.kill();
        let text = String::from_utf8_lossy(&v).to_string();
        assert_eq!(step, 4, "missing interactive prompt: {text:?}");
        assert!(text.contains("NX_STATUS=False"), "PowerShell status lost: {text:?}");
        assert!(!std::fs::read_to_string(history).unwrap().contains("Write-Output hi"), "profile history filter was replaced");
        if let Ok(version) = std::env::var("NX_TEST_PSREADLINE_VERSION") {
            assert!(text.contains(&format!("NX_PSRL={version}")), "unexpected PSReadLine version: {text:?}");
        }
        // Check the actual OSC messages. Inline predictions can legitimately render saved text.
        assert!(!text.contains("\x1b]633;E;Get-Item NX_HISTORY_"), "saved history reported as input");
        assert_eq!(text.matches("\x1b]633;E;").count(), 2, "expected just the submitted lines");
        assert_eq!(text.matches("\x1b]133;C\x07").count(), 2, "expected one command start per submitted line");
        let e = char::from(27);
        let b = char::from(7);
        for mark in [format!("{e}]633;E;Write-Output hi"), format!("{e}]133;C{b}"), format!("{e}]133;D;3{b}")] {
            assert!(text.contains(&mark), "missing {mark:?} in {text:?}");
        }
    }

    /// Type each command as soon as its prompt arrives, answering cursor
    /// queries. Returns everything the console printed.
    fn run_commands(command: portable_pty::CommandBuilder, cols: u16, commands: &[&str]) -> String {
        use portable_pty::{native_pty_system, PtySize};
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};
        const PROMPT: &str = "\x1b]133;A\x07";

        let pair = native_pty_system().openpty(PtySize { rows: 24, cols, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut child = pair.slave.spawn_command(command).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buffer) {
                if n == 0 || tx.send(buffer[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        let mut bytes = Vec::new();
        let mut submitted = 0;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            let Ok(chunk) = rx.recv_timeout(Duration::from_millis(200)) else { continue };
            let previous = bytes.len();
            bytes.extend_from_slice(&chunk);
            if bytes[previous.saturating_sub(3)..].windows(4).any(|x| x == b"\x1b[6n") {
                writer.write_all(b"\x1b[1;1R").unwrap();
            }
            let output = String::from_utf8_lossy(&bytes);
            if output.matches(PROMPT).count() <= submitted {
                continue;
            }
            if submitted == commands.len() {
                break;
            }
            for key in commands[submitted].bytes().chain([b'\r']) {
                writer.write_all(&[key]).unwrap();
            }
            submitted += 1;
        }
        let _ = child.kill();
        let _ = child.wait();
        let output = String::from_utf8_lossy(&bytes).into_owned();
        assert_eq!(output.matches(PROMPT).count(), commands.len() + 1, "{output:?}");
        output
    }

    /// $LASTEXITCODE outlives the native program that set it. A later failing
    /// cmdlet or parse error is PowerShell's own failure (1), while a native
    /// program failing again with the same code still reports that code.
    #[test]
    #[ignore]
    fn exit_codes_never_come_from_an_older_native_program() {
        let mut c = portable_pty::CommandBuilder::new("powershell.exe");
        c.args(["-NoLogo", "-NoProfile"]);
        c.args(crate::shell_integration::powershell_args());
        let steps = [
            ("cmd /c exit 3", 3),
            ("Get-Item C:\\nexterm-no-such-file", 1),
            ("Write-Output )", 1),
            ("cmd /c exit 3", 3),
            ("cmd /c exit 0", 0),
            ("throw 'x'", 1),
            ("cmd /c exit 5", 5),
            ("'ok'", 0),
        ];
        let commands: Vec<_> = steps.iter().map(|s| s.0).collect();
        let output = run_commands(c, 160, &commands);
        let codes: Vec<i32> = output
            .split("\x1b]133;D;")
            .skip(1)
            .filter_map(|s| s.split('\x07').next()?.parse().ok())
            .collect();
        // The first D is the initial prompt's.
        let expected: Vec<i32> = steps.iter().map(|s| s.1).collect();
        assert_eq!(codes.get(1..), Some(&expected[..]), "{output:?}");
    }
}

#[cfg(test)]
mod conpty_bench {
    /// Output throughput of the bundled vs the system ConPTY (Windows, run each mode in
    /// its own process, the choice is made once):
    /// `cargo test --lib conpty_bench -- --ignored --nocapture` and the same with
    /// `NEXTERM_SYSTEM_CONPTY=1`.
    #[test]
    #[ignore]
    fn cat_large_file() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        let system = std::env::var_os("NEXTERM_SYSTEM_CONPTY").is_some();
        if !system {
            super::load_conpty_dll(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/conpty/conpty.dll"));
        }
        let file = std::env::temp_dir().join("nexterm-conpty-bench.txt");
        let line = "The quick brown fox \x1b[31mjumps\x1b[0m over the lazy dog 0123456789 abcdefghijklmnopqrstuvwxyz\r\n";
        let line = if std::env::var_os("NEXTERM_BENCH_PLAIN").is_some() { line.replace("\x1b[31m", "").replace("\x1b[0m", "") } else { line.to_string() };
        std::fs::write(&file, line.repeat(200_000)).unwrap();
        let pair = native_pty_system().openpty(PtySize { rows: 40, cols: 160, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut c = CommandBuilder::new("cmd.exe");
        c.args(["/c", "type", file.to_str().unwrap()]);
        let start = std::time::Instant::now();
        let mut child = pair.slave.spawn_command(c).unwrap();
        drop(pair.slave);
        let mut r = pair.master.try_clone_reader().unwrap();
        let mut w = pair.master.take_writer().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || { let mut b = vec![0u8; 64 * 1024]; while let Ok(n) = r.read(&mut b) { if n == 0 || tx.send(b[..n].to_vec()).is_err() { break; } } });
        let mut total = 0usize;
        let mut exited = None;
        while let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(if exited.is_some() { 300 } else { 5000 })) {
            // ConPTY asks for the cursor position before it starts (INHERIT_CURSOR).
            if chunk.windows(4).any(|x| x == b"\x1b[6n") { let _ = std::io::Write::write_all(&mut w, b"\x1b[1;1R"); }
            total += chunk.len();
            if exited.is_none() && child.try_wait().ok().flatten().is_some() { exited = Some(start.elapsed()); }
        }
        let elapsed = exited.unwrap_or_else(|| start.elapsed());
        let _ = child.kill();
        let _ = std::fs::remove_file(&file);
        eprintln!("{} ConPTY: {} bytes out in {:?} ({:.1} MB/s)", if system { "system" } else { "bundled" }, total, elapsed, total as f64 / 1e6 / elapsed.as_secs_f64());
        assert!(total > 0);
    }
}
