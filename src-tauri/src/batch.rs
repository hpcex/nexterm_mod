//! Batch SSH exec channels. Saved profiles use the existing credentials and trust UI.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::{stream, StreamExt};
use russh::{ChannelMsg, Sig};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tokio::sync::{oneshot, watch};

use crate::manager::{HostKeyDecision, HostKeyPrompt, TerminalSink};
use crate::models::{ProtocolType, SessionConfig};
use crate::ssh_conn::{self, SshLink};
use crate::AppContext;

const OUTPUT_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub label: String,
    pub endpoint: String,
    pub group: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub targets: Vec<Target>,
    pub command: String,
    pub concurrency: usize,
    pub timeout_secs: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResult {
    pub target: Target,
    pub status: String,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
    pub exit_code: Option<u32>,
    pub elapsed_ms: u64,
    pub truncated: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub command: String,
    pub concurrency: usize,
    pub timeout_secs: u64,
    pub finished: bool,
    pub results: Vec<HostResult>,
}

struct Job {
    owner: String,
    view: Run,
    cancel: watch::Sender<bool>,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Job>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}

struct Prepared {
    target: Target,
    session: Option<SessionConfig>,
    link: Option<SshLink>,
    secrets: Vec<String>,
}

struct BatchSink {
    app: tauri::AppHandle,
    pending: Mutex<Vec<String>>,
}

impl BatchSink {
    fn clear_prompts(&self) {
        for id in self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(..)
        {
            crate::manager::resolve_host_key(&id, HostKeyDecision::Reject);
            let _ = self.app.emit("host-key-resolved", id);
        }
    }
}

impl TerminalSink for BatchSink {
    fn emit_output(&self, _: &str, _: &[u8]) {}
    fn emit_state(&self, _: &str, _: &str, _: Option<String>) {}
    fn confirm_host_key(
        &self,
        id: &str,
        prompt: HostKeyPrompt,
    ) -> oneshot::Receiver<HostKeyDecision> {
        let (request, rx) = crate::manager::request_host_key(&self.app, id, prompt);
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(request);
        rx
    }
}

impl Drop for BatchSink {
    fn drop(&mut self) {
        self.clear_prompts();
    }
}

fn validate(request: &Request) -> Result<(), String> {
    if request.targets.is_empty() || request.targets.len() > 256 {
        return Err("batch.error.targets".into());
    }
    if request.command.trim().is_empty()
        || request.command.len() > 65536
        || request.command.contains('\0')
    {
        return Err("batch.error.command".into());
    }
    if !(1..=32).contains(&request.concurrency) || !(1..=86400).contains(&request.timeout_secs) {
        return Err("batch.error.limits".into());
    }
    let ids: HashSet<_> = request.targets.iter().map(|t| &t.id).collect();
    if ids.len() != request.targets.len() {
        return Err("batch.error.duplicate".into());
    }
    Ok(())
}

fn redact(text: &str, secrets: &[String]) -> String {
    let mut values: Vec<_> = secrets.iter().filter(|s| !s.is_empty()).collect();
    values.sort_by_key(|s| std::cmp::Reverse(s.len()));
    values.into_iter().fold(text.to_string(), |text, secret| {
        text.replace(secret.as_str(), "[redacted]")
    })
}

fn prepare(ctx: &AppContext, targets: Vec<Target>, confirm: bool) -> Result<Vec<Prepared>, String> {
    let storage = ctx.storage.lock().map_err(|_| "batch.error.storage")?;
    let sessions = storage.load_sessions().map_err(|_| "batch.error.storage")?;
    let mut prepared = Vec::new();
    for mut target in targets {
        let (session, link, label, endpoint, group, secrets) = if let Some(id) =
            target.id.strip_prefix("saved:")
        {
            let mut session = sessions
                .iter()
                .find(|s| s.id == id && s.protocol == ProtocolType::Ssh)
                .cloned()
                .ok_or("batch.error.targetChanged")?;
            if crate::credentials::needed(&session) {
                let credentials = storage
                    .load_credentials()
                    .map_err(|_| "batch.error.credentials")?;
                crate::credentials::apply(&mut session, &credentials)
                    .map_err(|_| "batch.error.credentials")?;
            }
            crate::node_manager::check_supported(&session).map_err(|_| "batch.error.connection")?;
            // Batch work always asks for unknown/changed keys, including profiles with verification disabled.
            session.skip_host_key_check = false;
            if ssh_conn::known_hosts_path().is_none() {
                return Err("batch.error.trust".into());
            }
            let endpoint = format!("{}@{}:{}", session.username, session.host, session.port);
            let secrets = ssh_conn::connection_secrets(&session);
            let label = session.label.clone();
            let group = session.group.clone();
            (Some(session), None, label, endpoint, group, secrets)
        } else if let Some(id) = target.id.strip_prefix("pane:") {
            let runtime = ctx
                .connections
                .pane_runtime(id)
                .filter(|r| r.protocol == "ssh" && r.status == "connected")
                .ok_or("batch.error.disconnected")?;
            let link = ctx
                .connections
                .ssh_link(id)
                .map_err(|_| "batch.error.disconnected")?;
            if !link.host_key_check_enabled() {
                return Err("batch.error.unverified".into());
            }
            let secrets = link.batch_secrets().to_vec();
            (
                None,
                Some(link),
                runtime.label,
                runtime.target,
                target.group.clone(),
                secrets,
            )
        } else {
            return Err("batch.error.targets".into());
        };
        if confirm
            && (label != target.label || endpoint != target.endpoint || group != target.group)
        {
            return Err("batch.error.targetChanged".into());
        }
        target.label = label;
        target.endpoint = endpoint;
        target.group = group;
        prepared.push(Prepared {
            target,
            session,
            link,
            secrets,
        });
    }
    Ok(prepared)
}

#[tauri::command]
pub fn batch_describe(
    ctx: State<'_, AppContext>,
    targets: Vec<Target>,
) -> Result<Vec<Target>, String> {
    if targets.is_empty() || targets.len() > 256 {
        return Err("batch.error.targets".into());
    }
    Ok(prepare(&ctx, targets, false)?
        .into_iter()
        .map(|p| p.target)
        .collect())
}

fn empty_result(target: Target) -> HostResult {
    HostResult {
        target,
        status: "queued".into(),
        stdout: String::new(),
        stderr: String::new(),
        error: None,
        exit_code: None,
        elapsed_ms: 0,
        truncated: false,
    }
}

fn update(id: &str, index: usize, result: HostResult) {
    if let Some(job) = jobs().lock().unwrap_or_else(|e| e.into_inner()).get_mut(id) {
        job.view.results[index] = result;
    }
}

async fn cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.changed().await;
}

fn append_output(buffer: &mut Vec<u8>, data: &[u8], remaining: &mut usize, truncated: &mut bool) {
    let count = data.len().min(*remaining);
    buffer.extend_from_slice(&data[..count]);
    *remaining -= count;
    *truncated |= count != data.len();
}

fn output_text(mut bytes: Vec<u8>, secrets: &[String], truncated: bool) -> String {
    // A truncated remote stream can end midway through a credential.
    if truncated {
        let overlap = secrets
            .iter()
            .filter_map(|secret| {
                (1..=secret.len().min(bytes.len()))
                    .rev()
                    .find(|&length| bytes.ends_with(&secret.as_bytes()[..length]))
            })
            .max()
            .unwrap_or(0);
        if overlap > 0 {
            bytes.truncate(bytes.len() - overlap);
            bytes.extend_from_slice(b"[redacted]");
        }
    }
    redact(&String::from_utf8_lossy(&bytes), secrets)
}

async fn run_queue<T, F, Fut>(targets: Vec<T>, concurrency: usize, execute: F)
where
    F: FnMut((usize, T)) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    stream::iter(targets.into_iter().enumerate())
        .for_each_concurrent(concurrency, execute)
        .await;
}

async fn execute(
    prepared: Prepared,
    command: &str,
    timeout: u64,
    mut cancel: watch::Receiver<bool>,
    sink: Arc<dyn TerminalSink>,
    instance: String,
) -> HostResult {
    let mut result = empty_result(prepared.target);
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout);
    let secrets = prepared.secrets;
    let connect = async {
        let link = match prepared.link {
            Some(link) => link,
            None => ssh_conn::connect_link(&instance, prepared.session.as_ref().unwrap(), &sink)
                .await
                .map_err(|_| "batch.error.connectionFailed")?,
        };
        let channel = link
            .open_command_channel()
            .await
            .map_err(|_| "batch.error.execFailed")?;
        Ok::<_, &str>((link, channel))
    };
    let opened = tokio::select! {
        biased;
        _ = cancelled(&mut cancel) => Err("batch.error.cancelled"),
        _ = tokio::time::sleep_until(deadline) => Err("batch.error.timedOut"),
        value = connect => value,
    };
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    match opened {
        Err(error) => {
            result.status = match error {
                "batch.error.cancelled" => "cancelled",
                "batch.error.timedOut" => "timedOut",
                _ => "failed",
            }
            .into();
            result.error = Some(error.into());
        }
        Ok((_link, mut channel)) => {
            // Retain enough lookahead to redact a secret crossing the output boundary.
            let capture_limit = OUTPUT_LIMIT + secrets.iter().map(String::len).max().unwrap_or(0);
            let (mut stdout_remaining, mut stderr_remaining) = (capture_limit, capture_limit);
            result.status = "failed".into();
            let launched = tokio::select! {
                biased;
                _ = cancelled(&mut cancel) => { result.status = "cancelled".into(); false }
                _ = tokio::time::sleep_until(deadline) => { result.status = "timedOut".into(); false }
                value = async {
                    channel.exec(true, command).await.map_err(|_| "batch.error.execFailed")?;
                    channel.eof().await.map_err(|_| "batch.error.execFailed")
                } => {
                    match value {
                        Ok(()) => true,
                        Err(error) => { result.error = Some(error.into()); false }
                    }
                },
            };
            loop {
                if !launched {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = cancelled(&mut cancel) => { result.status = "cancelled".into(); break; }
                    _ = tokio::time::sleep_until(deadline) => { result.status = "timedOut".into(); break; }
                    message = channel.wait() => match message {
                        Some(ChannelMsg::Data { data }) => append_output(&mut stdout, &data, &mut stdout_remaining, &mut result.truncated),
                        Some(ChannelMsg::ExtendedData { data, .. }) => append_output(&mut stderr, &data, &mut stderr_remaining, &mut result.truncated),
                        Some(ChannelMsg::ExitStatus { exit_status }) => result.exit_code = Some(exit_status),
                        Some(ChannelMsg::ExitSignal { .. }) | Some(ChannelMsg::Failure) => break,
                        Some(ChannelMsg::Close) | None => {
                            result.status = if result.exit_code == Some(0) { "succeeded" } else { "failed" }.into();
                            break;
                        }
                        _ => {}
                    }
                }
            }
            if result.status != "succeeded" && result.error.is_none() {
                result.error = Some(format!("batch.error.{}", result.status));
            }
            // Bound cleanup, and close only this exec channel. Existing shells keep their connection.
            let cleanup = async {
                if matches!(result.status.as_str(), "cancelled" | "timedOut") {
                    let _ = channel.signal(Sig::TERM).await;
                }
                let _ = channel.eof().await;
                let _ = channel.close().await;
            };
            let _ = tokio::time::timeout(Duration::from_secs(1), cleanup).await;
        }
    }
    result.stdout = output_text(stdout, &secrets, result.truncated);
    result.stderr = output_text(stderr, &secrets, result.truncated);
    let mut remaining = OUTPUT_LIMIT;
    for output in [&mut result.stdout, &mut result.stderr] {
        if output.len() > remaining {
            let mut boundary = remaining;
            while !output.is_char_boundary(boundary) {
                boundary -= 1;
            }
            output.truncate(boundary);
            result.truncated = true;
        }
        remaining -= output.len();
    }
    result.elapsed_ms = started.elapsed().as_millis() as u64;
    result
}

#[tauri::command]
pub fn batch_start(
    window: WebviewWindow,
    ctx: State<'_, AppContext>,
    request: Request,
) -> Result<Run, String> {
    validate(&request)?;
    let mut targets = prepare(&ctx, request.targets, true)?;
    let secrets: Vec<_> = targets.iter().flat_map(|t| t.secrets.clone()).collect();
    for target in &mut targets {
        target.secrets = secrets.clone();
    }
    let id = uuid::Uuid::new_v4().to_string();
    let view = Run {
        id: id.clone(),
        command: redact(&request.command, &secrets),
        concurrency: request.concurrency,
        timeout_secs: request.timeout_secs,
        finished: false,
        results: targets
            .iter()
            .map(|p| empty_result(p.target.clone()))
            .collect(),
    };
    let (cancel, rx) = watch::channel(false);
    {
        let mut jobs = jobs().lock().unwrap_or_else(|e| e.into_inner());
        if jobs
            .values()
            .any(|j| j.owner == window.label() && !j.view.finished)
        {
            return Err("batch.error.busy".into());
        }
        jobs.retain(|_, j| j.owner != window.label() || !j.view.finished);
        jobs.insert(
            id.clone(),
            Job {
                owner: window.label().into(),
                view: view.clone(),
                cancel,
            },
        );
    }
    let app = window.app_handle().clone();
    let owner = window.label().to_string();
    tauri::async_runtime::spawn(async move {
        run_queue(targets, request.concurrency, |(index, prepared)| {
            let (id, app, rx) = (id.clone(), app.clone(), rx.clone());
            let command = &request.command;
            let instance = format!("batch:{owner}:{id}:{index}");
            async move {
                if *rx.borrow() {
                    let mut result = empty_result(prepared.target);
                    result.status = "cancelled".into();
                    update(&id, index, result);
                    return;
                }
                let mut running = empty_result(prepared.target.clone());
                running.status = "running".into();
                update(&id, index, running);
                let sink = Arc::new(BatchSink {
                    app,
                    pending: Mutex::default(),
                });
                let result = execute(
                    prepared,
                    command,
                    request.timeout_secs,
                    rx,
                    sink.clone(),
                    instance,
                )
                .await;
                sink.clear_prompts();
                update(&id, index, result);
            }
        })
        .await;
        if let Some(job) = jobs()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&id)
        {
            job.view.finished = true;
        }
    });
    Ok(view)
}

#[tauri::command]
pub fn batch_status(window: WebviewWindow, id: String) -> Result<Run, String> {
    jobs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .filter(|j| j.owner == window.label())
        .map(|j| j.view.clone())
        .ok_or_else(|| "batch.error.missing".into())
}

#[tauri::command]
pub fn batch_cancel(window: WebviewWindow, id: String) -> Result<(), String> {
    let jobs = jobs().lock().unwrap_or_else(|e| e.into_inner());
    let job = jobs
        .get(&id)
        .filter(|j| j.owner == window.label())
        .ok_or("batch.error.missing")?;
    job.cancel.send_replace(true);
    Ok(())
}

pub fn close_window(owner: &str) {
    let mut jobs = jobs().lock().unwrap_or_else(|e| e.into_inner());
    for job in jobs.values().filter(|j| j.owner == owner) {
        job.cancel.send_replace(true);
    }
    jobs.retain(|_, j| j.owner != owner);
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Template {
    pub id: String,
    pub name: String,
    pub command: String,
}

#[tauri::command]
pub fn batch_templates(ctx: State<'_, AppContext>) -> Result<Vec<Template>, String> {
    let storage = ctx.storage.lock().map_err(|_| "batch.error.storage")?;
    let path = storage.base_dir().join("batch_templates.json");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(path).map_err(|_| "batch.error.storage")?;
    serde_json::from_str(&text).map_err(|_| "batch.error.storage".into())
}

#[tauri::command]
pub fn batch_save_templates(
    ctx: State<'_, AppContext>,
    templates: Vec<Template>,
) -> Result<(), String> {
    if templates.len() > 100
        || templates.iter().any(|t| {
            t.name.trim().is_empty()
                || t.name.len() > 256
                || t.command.len() > 65536
                || t.command.trim().is_empty()
        })
    {
        return Err("batch.error.template".into());
    }
    let storage = ctx.storage.lock().map_err(|_| "batch.error.storage")?;
    let path = storage.base_dir().join("batch_templates.json");
    let temporary = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&templates).map_err(|_| "batch.error.storage")?;
    std::fs::write(&temporary, text)
        .and_then(|_| std::fs::rename(temporary, path))
        .map_err(|_| "batch.error.storage".into())
}

#[tauri::command]
pub fn batch_export(path: String, text: String) -> Result<(), String> {
    std::fs::write(path, text).map_err(|_| "batch.error.export".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_limits_and_duplicate_targets() {
        let target = Target {
            id: "saved:a".into(),
            label: "a".into(),
            endpoint: "u@a:22".into(),
            group: "".into(),
        };
        let mut request = Request {
            targets: vec![target.clone()],
            command: "uptime".into(),
            concurrency: 2,
            timeout_secs: 30,
        };
        assert!(validate(&request).is_ok());
        request.concurrency = 0;
        assert!(validate(&request).is_err());
        request.concurrency = 33;
        assert!(validate(&request).is_err());
        request.concurrency = 2;
        request.targets.push(target);
        assert!(validate(&request).is_err());
        request.targets.pop();
        request.timeout_secs = 0;
        assert!(validate(&request).is_err());
        request.timeout_secs = 30;
        request.command = "bad\0command".into();
        assert!(validate(&request).is_err());
    }

    #[test]
    fn output_is_bounded_and_authentication_secrets_are_redacted() {
        let mut output = Vec::new();
        let mut remaining = 5;
        let mut truncated = false;
        append_output(&mut output, b"123456", &mut remaining, &mut truncated);
        append_output(&mut output, b"more", &mut remaining, &mut truncated);
        assert_eq!(output, b"12345");
        assert!(truncated);
        assert_eq!(
            redact("abcsecret abc", &["abc".into(), "abcsecret".into()]),
            "[redacted] [redacted]"
        );
    }

    #[tokio::test]
    async fn cancellation_before_subscription_returns_immediately() {
        let (tx, mut rx) = watch::channel(false);
        tx.send_replace(true);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), cancelled(&mut rx))
                .await
                .is_ok()
        );
    }

    #[test]
    fn truncated_secret_prefix_is_never_returned() {
        assert_eq!(
            output_text(
                b"before sample-pa".to_vec(),
                &["sample-password".into()],
                true
            ),
            "before [redacted]"
        );
        assert_eq!(
            output_text(
                b"safe sample-pa".to_vec(),
                &["sample-password".into()],
                false
            ),
            "safe sample-pa"
        );
    }

    #[tokio::test]
    async fn queue_honors_concurrency_and_finishes_every_target() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let active = AtomicUsize::new(0);
        let maximum = AtomicUsize::new(0);
        let completed = AtomicUsize::new(0);
        run_queue((0..12).collect(), 3, |(_, _)| async {
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            maximum.fetch_max(count, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(5)).await;
            active.fetch_sub(1, Ordering::SeqCst);
            completed.fetch_add(1, Ordering::SeqCst);
        })
        .await;
        assert_eq!(maximum.load(Ordering::SeqCst), 3);
        assert_eq!(completed.load(Ordering::SeqCst), 12);
    }

    struct TestSink;

    impl TerminalSink for TestSink {
        fn emit_output(&self, _: &str, _: &[u8]) {}
        fn emit_state(&self, _: &str, _: &str, _: Option<String>) {}
        fn confirm_host_key(
            &self,
            _: &str,
            _: HostKeyPrompt,
        ) -> oneshot::Receiver<HostKeyDecision> {
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(HostKeyDecision::Reject);
            rx
        }
    }

    struct TestServer {
        events: tokio::sync::mpsc::UnboundedSender<&'static str>,
    }

    impl russh::server::Handler for TestServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            user: &str,
            password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            assert_eq!(user, "batch-test");
            assert_eq!(password, "sample-password");
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            let _ = self.events.send("started");
            session.data(channel, b"sample-pass".to_vec())?;
            session.data(channel, b"word stdout".to_vec())?;
            session.extended_data(channel, 1, b"stderr sample-password".to_vec())?;
            if data != b"stall" {
                if data != b"no-exit" {
                    session.exit_status_request(channel, if data == b"fail" { 17 } else { 0 })?;
                }
                session.eof(channel)?;
                session.close(channel)?;
            }
            Ok(())
        }

        async fn signal(
            &mut self,
            channel: russh::ChannelId,
            signal: Sig,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            assert!(matches!(signal, Sig::TERM));
            let _ = self.events.send("terminated");
            session.close(channel)?;
            Ok(())
        }
    }

    async fn mock_server() -> (
        SessionConfig,
        tokio::sync::mpsc::UnboundedReceiver<&'static str>,
        tokio::task::JoinHandle<()>,
    ) {
        use russh::keys::ssh_key::private::{Ed25519Keypair, KeypairData};
        let key = russh::keys::PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[7; 32])),
            "batch fixture",
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let (events, rx) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let config = Arc::new(russh::server::Config {
                keys: vec![key],
                ..Default::default()
            });
            let (stream, _) = listener.accept().await.unwrap();
            let running = russh::server::run_stream(config, stream, TestServer { events })
                .await
                .unwrap();
            let _ = running.await;
        });
        // The loopback fixture skips known_hosts to keep tests independent of user trust files.
        let session = SessionConfig {
            host: "127.0.0.1".into(),
            port,
            username: "batch-test".into(),
            password: Some("sample-password".into()),
            skip_host_key_check: true,
            ..Default::default()
        };
        (session, rx, task)
    }

    async fn mock_connection() -> (
        SshLink,
        tokio::sync::mpsc::UnboundedReceiver<&'static str>,
        tokio::task::JoinHandle<()>,
    ) {
        let (session, rx, task) = mock_server().await;
        let sink: Arc<dyn TerminalSink> = Arc::new(TestSink);
        let link = ssh_conn::connect_link("batch-fixture", &session, &sink)
            .await
            .unwrap();
        (link, rx, task)
    }

    fn mock_target(link: &SshLink) -> Prepared {
        Prepared {
            target: Target {
                id: "pane:fixture".into(),
                label: "Fixture".into(),
                endpoint: "loopback".into(),
                group: "test".into(),
            },
            session: None,
            link: Some(link.clone()),
            secrets: vec!["sample-password".into()],
        }
    }

    #[tokio::test]
    async fn exec_results_capture_both_streams_exit_codes_and_preserve_shared_connection() {
        let (link, _events, task) = mock_connection().await;
        let (_tx, rx) = watch::channel(false);
        for (command, status, exit_code) in [
            ("ok", "succeeded", Some(0)),
            ("fail", "failed", Some(17)),
            ("no-exit", "failed", None),
        ] {
            let result = execute(
                mock_target(&link),
                command,
                5,
                rx.clone(),
                Arc::new(TestSink),
                "fixture".into(),
            )
            .await;
            assert_eq!(result.status, status);
            assert_eq!(result.exit_code, exit_code);
            assert_eq!(result.stdout, "[redacted] stdout");
            assert_eq!(result.stderr, "stderr [redacted]");
            assert!(!link.is_closed());
        }
        task.abort();
    }

    #[tokio::test]
    async fn timeout_and_cancel_close_only_the_task_channel() {
        let (link, mut events, task) = mock_connection().await;
        let (tx, rx) = watch::channel(false);
        let result = execute(
            mock_target(&link),
            "stall",
            1,
            rx.clone(),
            Arc::new(TestSink),
            "fixture".into(),
        )
        .await;
        assert_eq!(result.status, "timedOut");
        assert_eq!(result.stdout, "[redacted] stdout");
        loop {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap()
                .unwrap();
            if event == "terminated" {
                break;
            }
        }
        let prepared = mock_target(&link);
        let execution = tokio::spawn(execute(
            prepared,
            "stall",
            5,
            rx,
            Arc::new(TestSink),
            "fixture".into(),
        ));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap(),
            Some("started")
        );
        tx.send_replace(true);
        let result = execution.await.unwrap();
        assert_eq!(result.status, "cancelled");
        assert!(!link.is_closed());
        task.abort();
    }

    #[tokio::test]
    async fn cancelled_targets_do_not_attempt_to_connect() {
        let (tx, rx) = watch::channel(false);
        tx.send_replace(true);
        let prepared = Prepared {
            target: Target {
                id: "saved:cancelled".into(),
                label: "Cancelled".into(),
                endpoint: "unused".into(),
                group: "".into(),
            },
            session: None,
            link: None,
            secrets: Vec::new(),
        };
        let result = execute(
            prepared,
            "unused",
            5,
            rx,
            Arc::new(TestSink),
            "fixture".into(),
        )
        .await;
        assert_eq!(result.status, "cancelled");
        assert!(result.stdout.is_empty());
    }

    struct TrustSink {
        prompts: tokio::sync::mpsc::UnboundedSender<oneshot::Sender<HostKeyDecision>>,
    }

    impl TerminalSink for TrustSink {
        fn emit_output(&self, _: &str, _: &[u8]) {}
        fn emit_state(&self, _: &str, _: &str, _: Option<String>) {}
        fn confirm_host_key(
            &self,
            _: &str,
            prompt: HostKeyPrompt,
        ) -> oneshot::Receiver<HostKeyDecision> {
            assert_eq!(prompt.host, "127.0.0.1");
            let (tx, rx) = oneshot::channel();
            self.prompts.send(tx).unwrap();
            rx
        }
    }

    #[tokio::test]
    async fn unknown_host_waits_for_explicit_trust_and_rejects_cleanly() {
        let (mut session, _events, task) = mock_server().await;
        session.skip_host_key_check = false;
        let (prompts, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: Arc<dyn TerminalSink> = Arc::new(TrustSink { prompts });
        let connection =
            tokio::spawn(
                async move { ssh_conn::connect_link("trust-fixture", &session, &sink).await },
            );
        let answer = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(!connection.is_finished());
        answer.send(HostKeyDecision::Reject).unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(3), connection)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        task.abort();
    }
}
