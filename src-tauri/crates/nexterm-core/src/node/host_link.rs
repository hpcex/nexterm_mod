//! One controller link on the node (design 4.4 / 4.5 / 6 / 9): the handshake in the clear, then
//! the encrypted multiplexed link with the OPEN and RPC handlers.

use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::{timeout_at, Instant as TokioInstant};

use super::audit::AuditEvent;
use super::auth::{self, AuthError, RejectReason, SystemRng};
use super::devices::{device_id_hex, DeviceId};
use super::host_open;
use super::host::{
    host_log, unix_ms, unix_secs, ApprovalRequest, AuthKind, FailureRecord, Inner, SessionEntry, StreamEntry,
};
use super::mux::{Mux, MuxConfig, OpenContext, OpenHandler, Opened, RpcHandler};
use super::password::{self, PasswordKind, VERIFIER_LEN};
use super::policy::{Policy, ResolveError};
use super::proto::{Hello, OpenErr, OpenRequest, PROTO_VERSION};
use crate::models::ProxyConfig;
use crate::remote_crypto::Session;

/// Default connect timeout of a TCP OPEN without `timeoutMs`, and its upper bound.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT_MAX: Duration = Duration::from_secs(60);
/// Longest device name accepted by `device.trust`.
const MAX_DEVICE_NAME: usize = 64;
/// How often a waiting connection is told it still waits (AUTH_PENDING).
const PENDING_EVERY: Duration = Duration::from_secs(5);
/// Cap on sealed frames buffered while waiting for the owner's approval.
const MAX_EARLY_FRAMES: usize = 64;
const MAX_EARLY_BYTES: usize = 256 * 1024;

/// How a link ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkEnd {
    /// The transport should drop the client (relay: R_KICK).
    pub kick: bool,
    pub reason: String,
}

impl LinkEnd {
    fn kick(reason: impl Into<String>) -> Self {
        LinkEnd { kick: true, reason: reason.into() }
    }
}

type Tx = mpsc::UnboundedSender<Vec<u8>>;
type Rx = mpsc::UnboundedReceiver<Vec<u8>>;

/// Who is on the other end once the handshake succeeded.
struct Authed {
    session: Session,
    auth: AuthKind,
    device: Option<DeviceId>,
    device_name: String,
}

/// Counts a failed attempt everywhere it matters: lockout, one-time rotation, history, audit.
fn record_failure(inner: &Inner, kind: Option<PasswordKind>, auth: &str, peer: &str, reason: &str) {
    {
        let mut st = inner.lock();
        if let Some(kind) = kind {
            if let Some(lock) = st.lockouts.get(kind).on_failure(inner.mono_ms()) {
                host_log(&format!("{} 连续失败，锁定 {} 秒", kind_label(kind), lock.as_secs()));
            }
            if kind == PasswordKind::OneTime && st.otp.on_failure(unix_secs()) {
                st.otp_changed();
                host_log("一次性密码连续失败 3 次，已更换");
            }
        }
        st.push_failure(FailureRecord { time: unix_ms(), auth: auth.into(), peer: peer.into(), reason: reason.into() });
    }
    inner.audit.record(&AuditEvent::handshake_failed("", auth, peer, reason));
}

fn kind_label(kind: PasswordKind) -> &'static str {
    match kind {
        PasswordKind::OneTime => "一次性密码",
        PasswordKind::Permanent => "永久密码",
    }
}

fn auth_label(kind: PasswordKind) -> &'static str {
    AuthKind::from(kind).as_str()
}

/// `w` of the current one-time password (cached per generation; PBKDF2 runs off the runtime).
async fn one_time_verifier(inner: &Arc<Inner>) -> Option<(u64, [u8; VERIFIER_LEN])> {
    let (gen, code, node_id) = {
        let st = inner.lock();
        if let Some((gen, w)) = st.otp_w {
            if gen == st.otp_gen {
                return Some((gen, w));
            }
        }
        (st.otp_gen, st.otp.code()?.to_string(), st.node_id?)
    };
    let w = tokio::task::spawn_blocking(move || password::verifier(&code, &node_id)).await.ok()?;
    let mut st = inner.lock();
    if st.otp_gen == gen {
        st.otp_w = Some((gen, w));
    }
    Some((gen, w))
}

/// Password handshake after HELLO_PW. `Err` carries the AUTH_REJECT to send (if any) and the reason.
async fn password_handshake(
    inner: &Arc<Inner>,
    hello: &[u8],
    rx: &mut Rx,
    tx: &Tx,
    deadline: TokioInstant,
    peer: &str,
) -> Result<Authed, String> {
    let kind = auth::hello_pw_kind(hello).map_err(|e| e.to_string())?;
    let label = auth_label(kind);
    let reject = |reason: RejectReason, secs: u32| {
        let _ = tx.send(auth::reject_frame(reason, secs));
    };
    // Lockout first: a locked kind does not even learn whether it is enabled.
    let locked = inner.lock().lockouts.get(kind).check(inner.mono_ms());
    if let Some(left) = locked {
        let secs = left.as_millis().div_ceil(1000).min(u32::MAX as u128) as u32;
        reject(RejectReason::Locked, secs);
        let reason = format!("{}已锁定，还剩 {secs} 秒", kind_label(kind));
        inner.audit.record(&AuditEvent::handshake_failed("", label, peer, &reason));
        return Err(reason);
    }
    let (identity, node_id, permanent) = {
        let st = inner.lock();
        (st.identity.clone(), st.node_id, st.permanent)
    };
    let Some(node_id) = node_id else {
        reject(RejectReason::Other, 0);
        return Err("节点还没有 ID".into());
    };
    let (w, otp_gen) = match kind {
        PasswordKind::Permanent => match permanent {
            Some(w) => (w, None),
            None => {
                reject(RejectReason::KindDisabled, 0);
                let reason = "未设置永久密码".to_string();
                inner.audit.record(&AuditEvent::handshake_failed("", label, peer, &reason));
                return Err(reason);
            }
        },
        PasswordKind::OneTime => match one_time_verifier(inner).await {
            Some((gen, w)) => (w, Some(gen)),
            None => {
                reject(RejectReason::KindDisabled, 0);
                let reason = "一次性密码已关闭".to_string();
                inner.audit.record(&AuditEvent::handshake_failed("", label, peer, &reason));
                return Err(reason);
            }
        },
    };
    let (pw_node, reply) = match auth::PwNode::respond(hello, &w, &node_id, &identity, &mut SystemRng) {
        Ok(v) => v,
        Err(e) => {
            reject(RejectReason::Malformed, 0);
            return Err(e.to_string());
        }
    };
    let _ = tx.send(reply);
    inner.pending_pw.fetch_add(1, Ordering::Relaxed);
    let done = timeout_at(deadline, rx.recv()).await;
    inner.pending_pw.fetch_sub(1, Ordering::Relaxed);
    let session = match done {
        Err(_) => {
            let reason = "握手超时（没有收到 PW_DONE）".to_string();
            record_failure(inner, Some(kind), label, peer, &reason);
            return Err(reason);
        }
        Ok(None) => {
            let reason = "握手未完成就断开（没有收到 PW_DONE）".to_string();
            record_failure(inner, Some(kind), label, peer, &reason);
            return Err(reason);
        }
        Ok(Some(frame)) => match pw_node.on_done(&frame) {
            Ok(s) => s,
            Err(e) => {
                let reason = if e == AuthError::BadPassword { "密码错误".to_string() } else { e.to_string() };
                record_failure(inner, Some(kind), label, peer, &reason);
                reject(RejectReason::BadPassword, 0);
                return Err(reason);
            }
        },
    };
    {
        let mut st = inner.lock();
        if let Some(gen) = otp_gen {
            // Another controller used the same code first; the code is single-use.
            if st.otp_gen != gen {
                drop(st);
                reject(RejectReason::BadPassword, 0);
                let reason = "一次性密码已被使用".to_string();
                inner.audit.record(&AuditEvent::handshake_failed("", label, peer, &reason));
                return Err(reason);
            }
            if st.otp.on_success(unix_secs()) {
                st.otp_changed();
            }
        }
        st.lockouts.get(kind).on_success();
    }
    Ok(Authed { session, auth: kind.into(), device: None, device_name: String::new() })
}

/// Trusted-device handshake after HELLO_DEV.
fn device_handshake(inner: &Arc<Inner>, hello: &[u8], tx: &Tx, peer: &str) -> Result<Authed, String> {
    let (identity, device) = {
        let st = inner.lock();
        let device = auth::hello_dev_device(hello).ok().and_then(|id| st.devices.get(&id).cloned());
        (st.identity.clone(), device)
    };
    let res = auth::dev_respond(hello, |_| device.as_ref().map(|d| d.key), &identity, &mut SystemRng);
    match res {
        Ok((session, accept)) => {
            let _ = tx.send(accept);
            let d = device.expect("found above");
            Ok(Authed { session, auth: AuthKind::Device, device: Some(d.device_id), device_name: d.name })
        }
        Err(e) => {
            let reason = match e {
                AuthError::UnknownDevice => RejectReason::UnknownDevice,
                _ => RejectReason::Malformed,
            };
            let _ = tx.send(auth::reject_frame(reason, 0));
            let dev = auth::hello_dev_device(hello).map(|d| device_id_hex(&d)).unwrap_or_default();
            let msg = e.to_string();
            {
                let mut st = inner.lock();
                st.push_failure(FailureRecord { time: unix_ms(), auth: "device".into(), peer: peer.into(), reason: msg.clone() });
            }
            inner.audit.record(&AuditEvent::handshake_failed(&dev, "device", peer, &msg));
            Err(msg)
        }
    }
}

/// Whether `[auth]` wants the owner to confirm this connection. Trusted devices skip it unless
/// `confirm_trusted` is on, so their silent reconnects keep working.
fn needs_confirmation(inner: &Inner, auth: AuthKind) -> bool {
    let st = inner.lock();
    let a = &st.cfg.auth;
    a.require_confirm && (auth != AuthKind::Device || a.confirm_trusted)
}

/// Waits for the owner (GUI dialog, CLI prompt, or `nexterm-node approve`), telling the controller
/// every few seconds that it still waits. `Err` is the AUTH_REJECT reason to send.
async fn wait_for_owner(
    inner: &Arc<Inner>,
    rx: &mut Rx,
    early: &mut Vec<Vec<u8>>,
    tx: &Tx,
    auth: AuthKind,
    device: Option<&DeviceId>,
    device_name: &str,
    peer: &str,
) -> Result<(), RejectReason> {
    let wait = inner.approval_timeout();
    let req = ApprovalRequest {
        id: 0,
        auth,
        device: device.map(device_id_hex),
        device_name: device_name.to_string(),
        peer: peer.to_string(),
        expires_at: unix_ms() + wait.as_millis() as u64,
    };
    let (req, mut answer) = inner.add_approval(req);
    host_log(&format!(
        "{peer} 等待确认（{}{}），用 nexterm-node approve {} 允许或 deny {} 拒绝",
        auth.as_str(),
        if device_name.is_empty() { String::new() } else { format!("，{device_name}") },
        req.id,
        req.id
    ));
    if let Some(hook) = inner.approval() {
        hook(req.clone());
    }
    let deadline = TokioInstant::now() + wait;
    let mut tick = tokio::time::interval(PENDING_EVERY);
    let mut early_bytes: usize = 0;
    let result = loop {
        tokio::select! {
            a = &mut answer => break if a.unwrap_or(false) { Ok(()) } else { Err(RejectReason::Declined) },
            _ = tokio::time::sleep_until(deadline) => break Err(RejectReason::ConfirmTimeout),
            _ = tick.tick() => {
                let left = deadline.saturating_duration_since(TokioInstant::now()).as_secs() as u32;
                let _ = tx.send(auth::pending_frame(left));
            }
            // Sealed frames (keepalives) are kept for the session; the controller gone means
            // there is nothing left to confirm.
            frame = rx.recv() => match frame {
                Some(f) => {
                    if early.len() >= MAX_EARLY_FRAMES || early_bytes.saturating_add(f.len()) > MAX_EARLY_BYTES {
                        break Err(RejectReason::Malformed);
                    }
                    early_bytes += f.len();
                    early.push(f);
                }
                None => break Err(RejectReason::Declined),
            },
        }
    };
    inner.remove_approval(req.id);
    result
}

/// Runs the handshake; `Err` means kick the client.
async fn handshake(inner: &Arc<Inner>, rx: &mut Rx, tx: &Tx, peer: &str) -> Result<Authed, String> {
    let deadline = TokioInstant::now() + inner.handshake_timeout();
    let first = match timeout_at(deadline, rx.recv()).await {
        Err(_) => {
            inner.audit.record(&AuditEvent::handshake_failed("", "", peer, "握手超时"));
            return Err("握手超时".into());
        }
        Ok(None) => return Err("对方已断开".into()),
        Ok(Some(f)) => f,
    };
    match first.first().copied() {
        Some(auth::HELLO_PW) if first.len() == auth::HELLO_PW_LEN => {
            password_handshake(inner, &first, rx, tx, deadline, peer).await
        }
        Some(auth::HELLO_DEV) if first.len() == auth::HELLO_DEV_LEN => device_handshake(inner, &first, tx, peer),
        _ => {
            let _ = tx.send(auth::reject_frame(RejectReason::Malformed, 0));
            inner.audit.record(&AuditEvent::handshake_failed("", "", peer, "握手消息格式无效"));
            Err("握手消息格式无效".into())
        }
    }
}

pub(super) async fn serve(inner: Arc<Inner>, peer: &str, mut rx: Rx, tx: Tx) -> LinkEnd {
    let authed = match handshake(&inner, &mut rx, &tx, peer).await {
        Ok(a) => a,
        Err(reason) => {
            host_log(&format!("{peer} 握手失败：{reason}"));
            return LinkEnd::kick(reason);
        }
    };
    let Authed { session, auth, device, device_name } = authed;
    let dev_hex = device.as_ref().map(device_id_hex).unwrap_or_default();
    let mut early: Vec<Vec<u8>> = Vec::new();
    if needs_confirmation(&inner, auth) {
        if let Err(reject) = wait_for_owner(&inner, &mut rx, &mut early, &tx, auth, device.as_ref(), &device_name, peer).await {
            let reason = reject.message().to_string();
            let _ = tx.send(auth::reject_frame(reject, 0));
            inner.lock().push_failure(FailureRecord {
                time: unix_ms(),
                auth: auth.as_str().into(),
                peer: peer.into(),
                reason: reason.clone(),
            });
            inner.audit.record(&AuditEvent::handshake_failed(&dev_hex, auth.as_str(), peer, &reason));
            host_log(&format!("{peer} {reason}"));
            return LinkEnd::kick(reason);
        }
    }
    inner.audit.record(&AuditEvent::handshake(&dev_hex, auth.as_str(), peer));
    host_log(&format!(
        "{peer} 已连接（{}{}）",
        auth.as_str(),
        if device_name.is_empty() { String::new() } else { format!("，{device_name}") }
    ));

    let (kill_tx, mut kill_rx) = watch::channel(None::<String>);
    let (sid, node_label) = {
        let mut st = inner.lock();
        let sid = st.next_session;
        st.next_session += 1;
        st.sessions.insert(
            sid,
            SessionEntry {
                auth,
                device,
                device_name,
                peer: peer.to_string(),
                since: unix_ms(),
                kill: kill_tx,
                mux: None,
                streams: Default::default(),
            },
        );
        (sid, st.node_id.map(|id| id.display()).unwrap_or_default())
    };

    // Encrypted transport <-> plaintext mux frames.
    let session = Arc::new(Mutex::new(session));
    let (mux_tx, mut mux_out) = mpsc::channel::<Vec<u8>>(64);
    let (mux_in, mux_rx) = mpsc::channel::<Vec<u8>>(64);
    let seal = {
        let session = session.clone();
        let tx = tx.clone();
        tokio::spawn(async move {
            while let Some(plain) = mux_out.recv().await {
                let frame = session.lock().unwrap_or_else(|e| e.into_inner()).seal(&plain);
                if tx.send(frame).is_err() {
                    return;
                }
            }
        })
    };
    let (bad_tx, mut bad_rx) = watch::channel(false);
    let open = {
        let inner = inner.clone();
        tokio::spawn(async move {
            let mut first = true;
            let mut early = early.into_iter();
            loop {
                let frame = match early.next() {
                    Some(f) => f,
                    None => match rx.recv().await {
                        Some(f) => f,
                        None => break,
                    },
                };
                let plain = session.lock().unwrap_or_else(|e| e.into_inner()).open(&frame);
                let Some(plain) = plain else {
                    let _ = bad_tx.send(true);
                    return;
                };
                if first {
                    first = false;
                    if let (AuthKind::Device, Some(id)) = (auth, device) {
                        touch_device(&inner, &id);
                    }
                }
                if mux_in.send(plain).await.is_err() {
                    return;
                }
            }
        })
    };

    let cfg = MuxConfig { lost_message: format!("节点 {node_label} 连接中断"), ..MuxConfig::default() };
    let opener = Arc::new(HostOpener { inner: inner.clone(), sid });
    let rpc = Arc::new(HostRpc { inner: inner.clone(), sid });
    let (mux, _events) = Mux::node(mux_tx, mux_rx, cfg, opener, Some(rpc));
    let hello = {
        let mut st = inner.lock();
        let policy = st.sessions.get(&sid).map(|s| st.policy_for(s)).unwrap_or_default();
        let name = st.display_name();
        if let Some(s) = st.sessions.get_mut(&sid) {
            s.mux = Some(mux.clone());
        }
        hello_for(&policy, name)
    };
    let _ = mux.send_event(&super::mux::ControlEvent::Hello(hello));

    let mut shutdown = inner.shutdown.subscribe();
    let end = tokio::select! {
        reason = mux.closed() => LinkEnd { kick: false, reason },
        // `Ok(..)` patterns: a dropped sender is not a signal (the branch is then disabled).
        Ok(reason) = kill_rx.wait_for(|k| k.is_some()) => LinkEnd::kick(reason.clone().unwrap_or_default()),
        Ok(_) = bad_rx.wait_for(|b| *b) => LinkEnd::kick("收到无法解密的帧"),
        Ok(_) = shutdown.wait_for(|s| *s) => LinkEnd::kick("节点已停止"),
    };
    mux.close(&end.reason);
    open.abort();
    // Let queued frames (CLOSE etc.) drain before the transport drops the client.
    tokio::time::sleep(Duration::from_millis(50)).await;
    seal.abort();
    inner.lock().sessions.remove(&sid);
    host_log(&format!("{peer} 已断开：{}", end.reason));
    end
}

/// HELLO for a session's policy (contract item 3).
pub(super) fn hello_for(policy: &Policy, hostname: String) -> Hello {
    Hello {
        proto: PROTO_VERSION,
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        hostname,
        caps: policy.caps().into_iter().map(String::from).collect(),
        policy: policy.summary(),
    }
}

fn touch_device(inner: &Arc<Inner>, id: &DeviceId) {
    let snapshot = {
        let mut st = inner.lock();
        if !st.devices.touch(id, unix_ms()) {
            return;
        }
        st.devices.clone()
    };
    if let Err(e) = inner.store.save_devices(&snapshot) {
        host_log(&format!("保存信任设备失败：{e}"));
    }
}

// ---------------------------------------------------------------------------------------------
// OPEN

struct HostOpener {
    inner: Arc<Inner>,
    sid: u64,
}

/// Removes the stream from the status table and writes the close audit line once the bridge is done.
struct StreamGuard {
    inner: Arc<Inner>,
    sid: u64,
    stream: u32,
    started: Instant,
    bytes_in: Arc<AtomicU64>,
    bytes_out: Arc<AtomicU64>,
    audit: Option<(String, String, String)>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        let entry = {
            let mut st = self.inner.lock();
            st.sessions.get_mut(&self.sid).and_then(|s| s.streams.remove(&self.stream))
        };
        if let (Some((dev, auth, target)), Some(e)) = (self.audit.take(), entry) {
            self.inner.audit.record(&AuditEvent::close(
                &dev,
                &auth,
                e.kind,
                &target,
                self.bytes_in.load(Ordering::Relaxed),
                self.bytes_out.load(Ordering::Relaxed),
                self.started.elapsed(),
            ));
        }
    }
}

/// The local stream with byte counters; dropping it ends the stream's bookkeeping.
struct Counted {
    inner: crate::net::BoxedStream,
    guard: StreamGuard,
}

impl AsyncRead for Counted {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let res = Pin::new(&mut self.inner).poll_read(cx, buf);
        let n = buf.filled().len() - before;
        self.guard.bytes_in.fetch_add(n as u64, Ordering::Relaxed);
        res
    }
}

impl AsyncWrite for Counted {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let res = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &res {
            self.guard.bytes_out.fetch_add(*n as u64, Ordering::Relaxed);
        }
        res
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

fn resolve_err(e: ResolveError) -> OpenErr {
    match e {
        ResolveError::Denied(d) => d.into(),
        ResolveError::Resolve(e) => OpenErr::new(OpenErr::CONNECT_FAILED, format!("解析地址失败：{e}")),
    }
}

fn fmt_target(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// Connects a TCP OPEN exactly as the policy allows (design 9.1): the target (or the proxy)
/// is resolved and checked once, and only the checked addresses are dialed. ProxyCommand is
/// refused. Public so the full client acting as a node can reuse it.
pub async fn connect_checked(
    policy: &Policy,
    host: &str,
    port: u16,
    proxy: Option<&ProxyConfig>,
    timeout: Duration,
) -> Result<TcpStream, OpenErr> {
    let proxy = proxy.filter(|p| crate::net::is_enabled(p) || p.kind.eq_ignore_ascii_case("command"));
    let work = async {
        match proxy {
            None => {
                let addrs = policy.resolve_and_check(host, port).await.map_err(resolve_err)?;
                dial_any(&addrs, host, port).await
            }
            Some(p) if p.kind.eq_ignore_ascii_case("command") => {
                Err(OpenErr::new(OpenErr::BAD_REQUEST, "经节点连接时不能使用 ProxyCommand"))
            }
            Some(p) => {
                policy.check_tcp_via_proxy(host, port)?;
                let proxy_addrs = policy.resolve_and_check(p.host.trim(), p.port).await.map_err(resolve_err)?;
                let mut last = None;
                for addr in proxy_addrs {
                    // The proxy host is replaced by the checked address so nothing resolves it again.
                    let pinned = ProxyConfig { host: addr.ip().to_string(), port: addr.port(), ..p.clone() };
                    match crate::net::connect_tcp(host, port, Some(&pinned), timeout).await {
                        Ok(s) => return Ok(s),
                        Err(e) => last = Some(format!("{e:#}")),
                    }
                }
                Err(OpenErr::new(OpenErr::CONNECT_FAILED, last.unwrap_or_else(|| "代理没有可用的地址".into())))
            }
        }
    };
    let stream = tokio::time::timeout(timeout, work)
        .await
        .map_err(|_| OpenErr::new(OpenErr::TIMEOUT, format!("连接超时（{}）", fmt_target(host, port))))??;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

async fn dial_any(addrs: &[SocketAddr], host: &str, port: u16) -> Result<TcpStream, OpenErr> {
    let mut last = None;
    for addr in addrs {
        match TcpStream::connect(addr).await {
            Ok(s) => return Ok(s),
            Err(e) => last = Some(e),
        }
    }
    Err(OpenErr::new(
        OpenErr::CONNECT_FAILED,
        match last {
            Some(e) => format!("无法连接到 {}：{e}", fmt_target(host, port)),
            None => format!("{} 没有可用的地址", fmt_target(host, port)),
        },
    ))
}

/// Type and target of an OPEN, as the status table and the audit log show it.
fn describe_open(req: &OpenRequest) -> (&'static str, String) {
    match req {
        OpenRequest::Tcp { host, port, .. } => ("tcp", fmt_target(host, *port)),
        OpenRequest::Serial { port, serial } => ("serial", format!("{} @{}", port.trim(), serial.baud_rate)),
        OpenRequest::Files { request } => ("files", format!("{request:?}")),
        OpenRequest::Adb => ("adb", "adb server".into()),
        OpenRequest::Pty { shell, command, .. } => (
            "pty",
            match command.as_deref().filter(|c| !c.trim().is_empty()) {
                Some(c) if shell == "custom" => c.trim().to_string(),
                _ => shell.clone(),
            },
        ),
    }
}

impl OpenHandler for HostOpener {
    fn open(&self, req: OpenRequest, ctx: OpenContext) -> BoxFuture<'static, Result<Opened, OpenErr>> {
        let inner = self.inner.clone();
        let sid = self.sid;
        Box::pin(async move {
            let (kind, target) = describe_open(&req);
            let bytes_in = Arc::new(AtomicU64::new(0));
            let bytes_out = Arc::new(AtomicU64::new(0));
            // Check the limit and reserve the slot in one step (pending opens count too).
            let (policy, dev, auth) = {
                let mut st = inner.lock();
                let Some(s) = st.sessions.get(&sid) else {
                    return Err(OpenErr::new(OpenErr::PROTOCOL, "连接已结束"));
                };
                let policy = st.policy_for(s);
                let dev = s.device.as_ref().map(device_id_hex).unwrap_or_default();
                let auth = s.auth.as_str().to_string();
                if let Err(d) = policy.check_streams(st.stream_count(sid)) {
                    drop(st);
                    inner.audit.record(&AuditEvent::open(&dev, &auth, kind, &target, Err(&d.message)));
                    return Err(d.into());
                }
                let s = st.sessions.get_mut(&sid).expect("checked above");
                s.streams.insert(
                    ctx.stream,
                    StreamEntry {
                        kind,
                        target: target.clone(),
                        since: unix_ms(),
                        bytes_in: bytes_in.clone(),
                        bytes_out: bytes_out.clone(),
                        ctrl: ctx.ctrl.clone(),
                    },
                );
                (policy, dev, auth)
            };
            let mut guard = StreamGuard {
                inner: inner.clone(),
                sid,
                stream: ctx.stream,
                started: Instant::now(),
                bytes_in,
                bytes_out,
                audit: None,
            };
            let opened: Result<(crate::net::BoxedStream, Value), OpenErr> = match req {
                OpenRequest::Tcp { host, port, proxy, timeout_ms } => {
                    let timeout = timeout_ms.map(Duration::from_millis).unwrap_or(CONNECT_TIMEOUT).min(CONNECT_TIMEOUT_MAX);
                    match connect_checked(&policy, &host, port, proxy.as_ref(), timeout).await {
                        Ok(stream) => {
                            let peer = stream.peer_addr().map(|a| a.to_string()).unwrap_or_default();
                            Ok((Box::new(stream), json!({ "peer": peer })))
                        }
                        Err(e) => Err(e),
                    }
                }
                OpenRequest::Serial { port, serial } => match policy.check_serial(&port) {
                    Ok(()) => host_open::open_serial(&port, &serial).await,
                    Err(d) => Err(d.into()),
                },
                #[cfg(windows)]
                OpenRequest::Files { request } => super::host_files::open(policy, request, inner.clone(), &dev, &auth).await,
                #[cfg(not(windows))]
                OpenRequest::Files { .. } => Err(OpenErr::new(OpenErr::UNSUPPORTED, "节点不支持文件通道")),
                OpenRequest::Adb => match policy.check_adb() {
                    Ok(()) => host_open::open_adb(inner.store.dir()).await,
                    Err(d) => Err(d.into()),
                },
                OpenRequest::Pty { shell, command, cwd, startup_command, env, cols, rows, .. } => {
                    let custom = shell == "custom";
                    match policy.check_pty(custom).map_err(OpenErr::from).and_then(|()| host_open::pty_shell(&shell, command.as_deref())) {
                        Ok(program) => host_open::open_pty(
                            host_open::PtyRequest {
                                shell: program,
                                cwd,
                                startup_command,
                                env,
                                cols,
                                rows,
                                instance: format!("node-{sid}-{}", ctx.stream),
                            },
                            ctx.ctrl_rx,
                        ),
                        Err(e) => Err(e),
                    }
                }
            };
            match opened {
                Ok((stream, info)) => {
                    inner.audit.record(&AuditEvent::open(&dev, &auth, kind, &target, Ok(())));
                    guard.started = Instant::now();
                    guard.audit = Some((dev, auth, target));
                    Ok(Opened { stream: Box::new(Counted { inner: stream, guard }), info, exit: None })
                }
                Err(e) => {
                    inner.audit.record(&AuditEvent::open(&dev, &auth, kind, &target, Err(&e.message)));
                    Err(e)
                }
            }
        })
    }
}

// ---------------------------------------------------------------------------------------------
// RPC

struct HostRpc {
    inner: Arc<Inner>,
    sid: u64,
}

impl RpcHandler for HostRpc {
    fn call(&self, op: String, args: Value) -> BoxFuture<'static, Result<Value, String>> {
        let inner = self.inner.clone();
        let sid = self.sid;
        Box::pin(async move {
            match op.as_str() {
                "node.info" => node_info(&inner, sid),
                "device.trust" => trust_device(&inner, sid, &args),
                "serial.list" => Ok(host_open::list_serial()),
                "shell.list" => Ok(host_open::list_shells()),
                #[cfg(windows)]
                "files" => {
                    let (policy, dev, auth) = {
                        let st = inner.lock();
                        let s = st.sessions.get(&sid).ok_or("连接已结束")?;
                        (st.policy_for(s), s.device.as_ref().map(device_id_hex).unwrap_or_default(), s.auth.as_str().to_string())
                    };
                    let req = serde_json::from_value(args).map_err(|e| e.to_string())?;
                    let target = format!("{req:?}");
                    let result = super::host_files::rpc(policy, req, inner.clone()).await.map_err(|e| format!("{e:#}"));
                    inner.audit.record(&AuditEvent::open(&dev, &auth, "files", &target, result.as_ref().map(|_| ()).map_err(String::as_str)));
                    result
                }
                "agent.history" => {
                    {
                        let st = inner.lock();
                        let s = st.sessions.get(&sid).ok_or("连接已结束")?;
                        st.policy_for(s).check_pty(false).map_err(|d| d.message)?;
                    }
                    crate::agent_access::transport_page(crate::agent_access::read(args).await?)
                }
                "adb.pair" => {
                    let policy = {
                        let st = inner.lock();
                        let s = st.sessions.get(&sid).ok_or("连接已结束")?;
                        st.policy_for(s)
                    };
                    policy.check_adb().map_err(|d| d.message)?;
                    host_open::adb_pair(inner.store.dir(), &args).await
                }
                other => Err(format!("节点不支持此操作：{other}")),
            }
        })
    }
}

fn node_info(inner: &Inner, sid: u64) -> Result<Value, String> {
    let st = inner.lock();
    let s = st.sessions.get(&sid).ok_or("连接已结束")?;
    let policy = st.policy_for(s);
    Ok(json!({
        "id": st.node_id.map(|id| id.as_str().to_string()),
        "name": st.display_name(),
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "caps": policy.caps(),
        "policy": policy.summary(),
        "auth": s.auth.as_str(),
        "trusted": s.device.is_some(),
        "trustWithOneTime": st.cfg.auth.trust_with_one_time,
    }))
}

fn trust_device(inner: &Inner, sid: u64, args: &Value) -> Result<Value, String> {
    let name = args.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let os = args.get("os").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if name.is_empty() {
        return Err("设备名称不能为空".into());
    }
    if name.chars().count() > MAX_DEVICE_NAME {
        return Err(format!("设备名称不能超过 {MAX_DEVICE_NAME} 个字符"));
    }
    let mut st = inner.lock();
    let s = st.sessions.get(&sid).ok_or("连接已结束")?;
    let kind = match s.auth {
        AuthKind::Device => return Err("此设备已是信任设备".into()),
        AuthKind::OneTime => PasswordKind::OneTime,
        AuthKind::Permanent => PasswordKind::Permanent,
    };
    if s.device.is_some() {
        return Err("此设备已是信任设备".into());
    }
    if kind == PasswordKind::OneTime && !st.cfg.auth.trust_with_one_time {
        return Err("节点只允许用永久密码登录的设备成为信任设备".into());
    }
    let mut next = st.devices.clone();
    let dev = next.add(&name, &os.chars().take(32).collect::<String>(), kind, unix_ms());
    inner.store.save_devices(&next)?;
    st.devices = next;
    if let Some(s) = st.sessions.get_mut(&sid) {
        s.device = Some(dev.device_id);
        s.device_name = name.clone();
    }
    drop(st);
    host_log(&format!("新的信任设备：{name}（{}）", device_id_hex(&dev.device_id)));
    Ok(json!({
        "deviceId": URL_SAFE_NO_PAD.encode(dev.device_id),
        "deviceKey": URL_SAFE_NO_PAD.encode(dev.key),
    }))
}
