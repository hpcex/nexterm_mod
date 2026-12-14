use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio_tungstenite::tungstenite::Message;

use super::*;
use crate::models::ProxyConfig;
use crate::node::auth::{self, AuthError, DevController, PwController, RejectReason, SystemRng};
use crate::node::mux::{ControlEvent, ControlEvents, MuxConfig, MuxError};
use crate::node::policy::TcpMode;
use crate::node::proto::{OpenErr, OpenRequest};
use crate::remote_crypto::Session;

const T: Duration = Duration::from_secs(20);

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let n: [u8; 8] = crate::remote_crypto::random();
    let hex: String = n.iter().map(|b| format!("{b:02x}")).collect();
    std::env::temp_dir().join(format!("nexterm-host-{tag}-{hex}"))
}

fn nid() -> NodeId {
    NodeId::parse("4567890123").unwrap()
}

struct Fixture {
    host: NodeHost,
    dir: std::path::PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.host.shutdown();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Tests that are not about "新连接需要确认" let connections in without asking.
fn fixture(tag: &str, mut cfg: NodeConfig, permanent: Option<&str>) -> Fixture {
    cfg.auth.require_confirm = false;
    fixture_confirm(tag, cfg, permanent)
}

fn fixture_confirm(tag: &str, cfg: NodeConfig, permanent: Option<&str>) -> Fixture {
    let dir = temp_dir(tag);
    let store = NodeStore::new(&dir);
    store.ensure_dir().unwrap();
    if let Some(p) = permanent {
        store.save_permanent(Some(&password::verifier(p, &nid()))).unwrap();
    }
    let host = NodeHost::from_parts(store, cfg, Identity::generate().unwrap(), Some(nid())).unwrap();
    Fixture { host, dir }
}

/// Starts a link to the host; returns the controller's ends.
fn link(host: &NodeHost) -> (UnboundedSender<Vec<u8>>, UnboundedReceiver<Vec<u8>>, tokio::task::JoinHandle<LinkEnd>) {
    let (c_tx, n_rx) = mpsc::unbounded_channel();
    let (n_tx, c_rx) = mpsc::unbounded_channel();
    let h = host.clone();
    let task = tokio::spawn(async move { h.serve_link("test", n_rx, n_tx).await });
    (c_tx, c_rx, task)
}

async fn recv(rx: &mut UnboundedReceiver<Vec<u8>>) -> Vec<u8> {
    tokio::time::timeout(T, rx.recv()).await.expect("timeout").expect("link closed")
}

/// The controller's encrypted mux over a link (contract item 2).
fn controller_mux(session: Session, tx: UnboundedSender<Vec<u8>>, mut rx: UnboundedReceiver<Vec<u8>>) -> (Mux, ControlEvents) {
    let session = Arc::new(Mutex::new(session));
    let (mux_tx, mut mux_out) = mpsc::channel::<Vec<u8>>(64);
    let (mux_in, mux_rx) = mpsc::channel::<Vec<u8>>(64);
    let s = session.clone();
    tokio::spawn(async move {
        while let Some(p) = mux_out.recv().await {
            let f = s.lock().unwrap().seal(&p);
            if tx.send(f).is_err() {
                return;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(f) = rx.recv().await {
            let Some(p) = session.lock().unwrap().open(&f) else { return };
            if mux_in.send(p).await.is_err() {
                return;
            }
        }
    });
    Mux::controller(mux_tx, mux_rx, MuxConfig::default())
}

/// Password login with `w` (fast: no PBKDF2 on the controller).
async fn pw_login_w(
    host: &NodeHost,
    kind: PasswordKind,
    w: &[u8; 32],
) -> Result<(Mux, ControlEvents, tokio::task::JoinHandle<LinkEnd>), (AuthError, tokio::task::JoinHandle<LinkEnd>)> {
    let (tx, mut rx, task) = link(host);
    let (c, hello) = PwController::start_with_verifier(kind, w, &nid(), None, &mut SystemRng);
    tx.send(hello).unwrap();
    let reply = recv(&mut rx).await;
    let out = match c.on_reply(&reply) {
        Ok(o) => o,
        Err(e) => return Err((e, task)),
    };
    assert_eq!(out.identity_pub, host.identity_public_key());
    tx.send(out.done).unwrap();
    let (mux, ev) = controller_mux(out.session, tx, rx);
    Ok((mux, ev, task))
}

async fn pw_login(host: &NodeHost, password: &str) -> Result<(Mux, ControlEvents, tokio::task::JoinHandle<LinkEnd>), (AuthError, tokio::task::JoinHandle<LinkEnd>)> {
    let kind = PasswordKind::detect(password).unwrap();
    let w = password::verifier(&password.to_ascii_lowercase(), &nid());
    pw_login_w(host, kind, &w).await
}

async fn hello(ev: &mut ControlEvents) -> crate::node::proto::Hello {
    match tokio::time::timeout(T, ev.recv()).await.unwrap().unwrap() {
        ControlEvent::Hello(h) => h,
        other => panic!("expected HELLO, got {other:?}"),
    }
}

async fn echo_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    port
}

fn tcp(port: u16) -> OpenRequest {
    OpenRequest::Tcp { host: "127.0.0.1".into(), port, proxy: None, timeout_ms: None }
}

async fn round_trip(mux: &Mux, port: u16) {
    let (mut s, ok) = tokio::time::timeout(T, mux.open(tcp(port))).await.unwrap().unwrap();
    assert!(ok.info["peer"].as_str().unwrap().contains(&port.to_string()));
    s.write_all(b"hello node").await.unwrap();
    let mut buf = [0u8; 10];
    tokio::time::timeout(T, s.read_exact(&mut buf)).await.unwrap().unwrap();
    assert_eq!(&buf, b"hello node");
}

async fn wait_until(mut f: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + T;
    while !f() {
        assert!(tokio::time::Instant::now() < deadline, "condition not reached");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn audit_lines(f: &Fixture) -> Vec<Value> {
    std::fs::read_to_string(f.dir.join(crate::node::audit::FILE_NAME))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[tokio::test]
async fn history_rpc_requires_shell_access_and_is_read_only() {
    for enabled in [false, true] {
        let mut cfg = NodeConfig::default();
        cfg.default_policy.pty = enabled;
        let f = fixture("history-access", cfg, None);
        let code = f.host.one_time_code().unwrap();
        let (mux, mut ev, _task) = pw_login(&f.host, &code).await.map_err(|e| e.0).unwrap();
        hello(&mut ev).await;
        // Invalid requests must be denied before any local history is read.
        let err = mux.rpc("agent.history", json!({"op":"delete"})).await.unwrap_err();
        assert_eq!(err.to_string().contains("Invalid Agent history request"), enabled);
        mux.close("done");
    }
}

#[tokio::test]
async fn one_time_login_opens_tcp_and_rotates_code() {
    let f = fixture("otp", NodeConfig::default(), None);
    let port = echo_server().await;
    let code = f.host.one_time_code().unwrap();
    let (mux, mut ev, _task) = pw_login(&f.host, &code).await.map_err(|e| e.0).unwrap();
    let h = hello(&mut ev).await;
    let mut expected = vec!["tcp", "serial", "adb", "pty"];
    if cfg!(windows) {
        expected.push("files");
    }
    assert_eq!(h.caps, expected, "everything is allowed by default");
    round_trip(&mux, port).await;

    // Rotated after the successful connection; the old code no longer works.
    let next = f.host.one_time_code().unwrap();
    assert_ne!(next, code);
    let st = f.host.status();
    assert_eq!(st.sessions.len(), 1);
    assert_eq!(st.sessions[0].auth, AuthKind::OneTime);
    let (err, task) = pw_login(&f.host, &code).await.err().unwrap();
    assert_eq!(err, AuthError::BadPassword);
    assert!(task.await.unwrap().kick);

    let info = mux.rpc("node.info", json!({})).await.unwrap();
    assert_eq!(info["id"], "4567890123");
    assert_eq!(info["auth"], "one_time");

    mux.close("done");
    // The controller going away is a normal end, not a kick.
    let (tx, mut rx, task) = link(&f.host);
    let code = f.host.one_time_code().unwrap();
    let w = password::verifier(&code, &nid());
    let (c, hello_frame) = PwController::start_with_verifier(PasswordKind::OneTime, &w, &nid(), None, &mut SystemRng);
    tx.send(hello_frame).unwrap();
    let out = c.on_reply(&recv(&mut rx).await).unwrap();
    tx.send(out.done).unwrap();
    drop(tx);
    let end = tokio::time::timeout(T, task).await.unwrap().unwrap();
    assert!(!end.kick, "{end:?}");
    wait_until(|| f.host.status().sessions.is_empty()).await;
    let audit = audit_lines(&f);
    let kinds: Vec<&str> = audit.iter().map(|l| l["type"].as_str().unwrap()).collect();
    assert!(kinds.contains(&"handshake") && kinds.contains(&"open") && kinds.contains(&"handshake_failed"));
    wait_until(|| audit_lines(&f).iter().any(|l| l["type"] == "close" && l["bytesIn"] == 10 && l["bytesOut"] == 10)).await;
}

#[tokio::test]
async fn wrong_password_counts_and_locks_out() {
    let f = fixture("lock", NodeConfig::default(), Some("correct horse"));
    let wrong = [9u8; 32];
    for i in 1..=5 {
        let (err, task) = pw_login_w(&f.host, PasswordKind::Permanent, &wrong).await.err().unwrap();
        assert_eq!(err, AuthError::BadPassword, "attempt {i}");
        // The node sees the failure at PW_DONE and kicks.
        let end = task.await.unwrap();
        assert!(end.kick);
    }
    assert_eq!(f.host.status().recent_failure_count, 5);
    // Locked now, even with the right password; AUTH_REJECT carries the wait.
    let (err, _) = pw_login(&f.host, "correct horse").await.err().unwrap();
    match err {
        AuthError::Rejected { reason: RejectReason::Locked, retry_after_secs } => {
            assert!((25..=30).contains(&retry_after_secs), "{retry_after_secs}")
        }
        other => panic!("{other:?}"),
    }
    // The one-time password has its own counter.
    let code = f.host.one_time_code().unwrap();
    assert!(pw_login(&f.host, &code).await.is_ok());
}

#[tokio::test]
async fn missing_pw_done_is_a_failure() {
    let f = fixture("nodone", NodeConfig::default(), Some("correct horse"));
    f.host.set_handshake_timeout(Duration::from_millis(300));
    // 1: the controller stops after PW_REPLY (timeout).
    let (tx, mut rx, task) = link(&f.host);
    let w = password::verifier("correct horse", &nid());
    let (_c, hello) = PwController::start_with_verifier(PasswordKind::Permanent, &w, &nid(), None, &mut SystemRng);
    tx.send(hello).unwrap();
    assert_eq!(recv(&mut rx).await[0], auth::PW_REPLY);
    let end = tokio::time::timeout(T, task).await.unwrap().unwrap();
    assert!(end.kick);
    assert!(end.reason.contains("PW_DONE"), "{}", end.reason);
    // 2: the controller disconnects after PW_REPLY.
    let (tx, mut rx, task) = link(&f.host);
    let (_c, hello) = PwController::start_with_verifier(PasswordKind::Permanent, &w, &nid(), None, &mut SystemRng);
    tx.send(hello).unwrap();
    recv(&mut rx).await;
    drop(tx);
    assert!(task.await.unwrap().kick);
    let st = f.host.status();
    assert_eq!(st.recent_failures.len(), 2);
    assert!(st.recent_failures.iter().all(|r| r.auth == "permanent"));
    assert_eq!(f.host.inner.lock().lockouts.permanent.failures(), 2);
    // One-time: three missing PW_DONE rotate the code.
    let code = f.host.one_time_code().unwrap();
    for _ in 0..3 {
        let (tx, mut rx, task) = link(&f.host);
        let (_c, hello) = PwController::start_with_verifier(PasswordKind::OneTime, &[1; 32], &nid(), None, &mut SystemRng);
        tx.send(hello).unwrap();
        recv(&mut rx).await;
        drop(tx);
        task.await.unwrap();
    }
    assert_ne!(f.host.one_time_code().unwrap(), code);
}

#[tokio::test]
async fn trusted_device_flow_and_revocation() {
    let f = fixture("trust", NodeConfig::default(), Some("correct horse"));
    let port = echo_server().await;
    let (mux, mut ev, _t) = pw_login(&f.host, "correct horse").await.map_err(|e| e.0).unwrap();
    hello(&mut ev).await;
    assert!(mux.rpc("device.trust", json!({})).await.is_err());
    let data = mux.rpc("device.trust", json!({"name": "lab-pc", "os": "windows"})).await.unwrap();
    let device_id: [u8; 16] = URL_SAFE_NO_PAD.decode(data["deviceId"].as_str().unwrap()).unwrap().try_into().unwrap();
    let device_key: [u8; 32] = URL_SAFE_NO_PAD.decode(data["deviceKey"].as_str().unwrap()).unwrap().try_into().unwrap();
    // Trusting twice on one connection is refused.
    assert!(mux.rpc("device.trust", json!({"name": "again"})).await.is_err());
    assert_eq!(f.host.devices().len(), 1);
    assert_eq!(f.host.devices()[0].name, "lab-pc");
    // Persisted.
    assert!(f.host.store().load_devices().unwrap().get(&device_id).is_some());

    // Device handshake.
    let dev_login = |host: NodeHost| async move {
        let (tx, mut rx, task) = link(&host);
        let (c, hello) = DevController::start(&device_id, &device_key, &host.identity_public_key(), &mut SystemRng);
        tx.send(hello).unwrap();
        let accept = recv(&mut rx).await;
        match c.on_accept(&accept) {
            Ok(session) => {
                let (m, e) = controller_mux(session, tx, rx);
                Ok((m, e, task))
            }
            Err(e) => Err((e, task)),
        }
    };
    let (dmux, mut dev, dtask) = dev_login(f.host.clone()).await.map_err(|e| e.0).unwrap();
    hello(&mut dev).await;
    round_trip(&dmux, port).await;
    let st = f.host.status();
    let s = st.sessions.iter().find(|s| s.auth == AuthKind::Device).unwrap();
    assert_eq!(s.device_name, "lab-pc");
    assert_eq!(f.host.devices()[0].connections, 2); // the password session became this device too
    let info = dmux.rpc("node.info", json!({})).await.unwrap();
    assert_eq!(info["trusted"], true);

    // Revoking disconnects it and later handshakes fail.
    assert!(f.host.revoke_device(&device_id).unwrap());
    let end = tokio::time::timeout(T, dtask).await.unwrap().unwrap();
    assert!(end.kick);
    let (err, _) = dev_login(f.host.clone()).await.err().unwrap();
    assert!(matches!(err, AuthError::Rejected { reason: RejectReason::UnknownDevice, .. }), "{err:?}");
    assert!(f.host.store().load_devices().unwrap().devices.is_empty());
}

#[tokio::test]
async fn one_time_trust_respects_setting() {
    let mut cfg = NodeConfig::default();
    cfg.auth.trust_with_one_time = false;
    let f = fixture("trustotp", cfg, None);
    let code = f.host.one_time_code().unwrap();
    let (mux, _ev, _t) = pw_login(&f.host, &code).await.map_err(|e| e.0).unwrap();
    let err = mux.rpc("device.trust", json!({"name": "x", "os": "linux"})).await.unwrap_err();
    assert!(matches!(err, MuxError::Rpc(ref m) if m.contains("永久密码")), "{err:?}");
}

#[tokio::test]
async fn policy_denial_and_unsupported_reach_the_controller() {
    let mut cfg = NodeConfig::default();
    cfg.default_policy.tcp_deny.push("127.0.0.1:*".into());
    cfg.default_policy.max_streams = 1;
    let f = fixture("deny", cfg, Some("correct horse"));
    let (mux, _ev, _t) = pw_login(&f.host, "correct horse").await.map_err(|e| e.0).unwrap();
    let port = echo_server().await;
    match mux.open(tcp(port)).await {
        Err(MuxError::Open(e)) => assert_eq!(e.code, OpenErr::DENIED),
        other => panic!("{:?}", other.map(|_| ())),
    }
    // A serial port that does not exist fails on the node, not in the policy.
    let serial = OpenRequest::Serial { port: "NO_SUCH_PORT_9".into(), serial: Default::default() };
    match mux.open(serial).await {
        Err(MuxError::Open(e)) => assert_eq!(e.code, OpenErr::CONNECT_FAILED, "{e:?}"),
        other => panic!("{:?}", other.map(|_| ())),
    }
    let audit = audit_lines(&f);
    assert!(audit.iter().any(|l| l["type"] == "open" && l["result"].as_str().unwrap().contains("策略禁止")));

    // Stream limit and tcp = off, applied live from node.toml changes.
    let mut cfg = f.host.config();
    cfg.default_policy.tcp_deny.clear();
    f.host.apply_config(cfg.clone());
    let (_s1, _) = mux.open(tcp(port)).await.unwrap();
    match mux.open(tcp(port)).await {
        Err(MuxError::Open(e)) => assert!(e.code == OpenErr::DENIED && e.message.contains("上限"), "{e:?}"),
        other => panic!("{:?}", other.map(|_| ())),
    }
    cfg.default_policy.tcp = TcpMode::Off;
    cfg.default_policy.max_streams = 8;
    f.host.apply_config(cfg);
    match mux.open(tcp(port)).await {
        Err(MuxError::Open(e)) => assert_eq!(e.code, OpenErr::DENIED),
        other => panic!("{:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn proxy_command_is_rejected() {
    let p = ProxyConfig {
        kind: "command".into(),
        command: Some("nc %h %p".into()),
        ..serde_json::from_value(json!({})).unwrap()
    };
    let err = connect_checked(&Policy::default(), "127.0.0.1", 22, Some(&p), Duration::from_secs(2)).await.unwrap_err();
    assert_eq!(err.code, OpenErr::BAD_REQUEST);
    // A proxy outside the policy is refused before connecting.
    let socks = ProxyConfig { kind: "socks5".into(), host: "8.8.8.8".into(), port: 1080, ..p.clone() };
    let err = connect_checked(&Policy::legacy_default(), "10.0.0.1", 22, Some(&socks), Duration::from_secs(2)).await.unwrap_err();
    assert_eq!(err.code, OpenErr::DENIED);
    // And the controller's own validation refuses to send it.
    let f = fixture("pcmd", NodeConfig::default(), Some("correct horse"));
    let (mux, _ev, _t) = pw_login(&f.host, "correct horse").await.map_err(|e| e.0).unwrap();
    let req = OpenRequest::Tcp { host: "a".into(), port: 22, proxy: Some(p), timeout_ms: None };
    assert!(matches!(mux.open(req).await, Err(MuxError::Open(e)) if e.code == OpenErr::BAD_REQUEST));
}

#[tokio::test]
async fn malformed_hello_and_kill() {
    let f = fixture("kill", NodeConfig::default(), Some("correct horse"));
    let (tx, mut rx, task) = link(&f.host);
    tx.send(vec![0x99, 1, 2]).unwrap();
    assert_eq!(auth::parse_reject(&recv(&mut rx).await), Some(AuthError::Rejected { reason: RejectReason::Malformed, retry_after_secs: 0 }));
    assert!(task.await.unwrap().kick);

    let (mux, _ev, task) = pw_login(&f.host, "correct horse").await.map_err(|e| e.0).unwrap();
    let port = echo_server().await;
    let (mut s, _) = mux.open(tcp(port)).await.unwrap();
    let st = f.host.status();
    let key = st.sessions[0].streams[0].key.clone();
    assert!(f.host.kill(&key).is_ok());
    let mut buf = [0u8; 1];
    assert!(tokio::time::timeout(T, s.read(&mut buf)).await.unwrap().is_err());
    let sid = st.sessions[0].id.to_string();
    assert!(f.host.kill("999").is_err());
    assert!(f.host.kill(&sid).is_ok());
    assert!(tokio::time::timeout(T, task).await.unwrap().unwrap().kick);
}

#[tokio::test]
async fn permanent_password_set_and_clear() {
    let f = fixture("perm", NodeConfig::default(), None);
    assert!(!f.host.permanent_set());
    assert!(f.host.set_permanent_password("short", false).is_err());
    f.host.set_permanent_password("long enough", false).unwrap();
    assert!(f.host.permanent_set());
    assert!(pw_login(&f.host, "long enough").await.is_ok());
    // Reopening from disk keeps it.
    assert!(f.host.store().load_permanent().unwrap().is_some());
    f.host.clear_permanent_password().unwrap();
    let (err, _) = pw_login(&f.host, "long enough").await.err().unwrap();
    assert!(matches!(err, AuthError::Rejected { reason: RejectReason::KindDisabled, .. }));
}

#[tokio::test]
async fn host_reopens_from_disk() {
    let dir = temp_dir("reopen");
    let store = NodeStore::new(&dir);
    store.ensure_dir().unwrap();
    store.save_config(&NodeConfig { relay: "http://127.0.0.1:1".into(), name: "n1".into(), ..Default::default() }).unwrap();
    let a = NodeHost::open(store.clone()).unwrap();
    store.save_node_id(Some(&nid())).unwrap();
    let pk = a.identity_public_key();
    let b = NodeHost::open(store.clone()).unwrap();
    assert_eq!(b.identity_public_key(), pk);
    assert_eq!(b.node_id(), Some(nid()));
    assert_eq!(b.status().name, "n1");
    // node.toml edits are picked up by mtime.
    std::thread::sleep(Duration::from_millis(20));
    let mut cfg = store.load_config().unwrap();
    cfg.name = "n2".into();
    store.save_config(&cfg).unwrap();
    // Force a different mtime on coarse file systems.
    let _ = std::fs::File::options().write(true).open(store.path(crate::node::host_store::CONFIG_FILE)).and_then(|f| {
        f.set_modified(std::time::SystemTime::now() + Duration::from_secs(5))
    });
    assert!(b.reload_config_if_changed());
    assert_eq!(b.status().name, "n2");
    assert!(!b.reload_config_if_changed());
    // id --reset forgets everything bound to the old identity.
    b.reset_identity().unwrap();
    assert_ne!(b.identity_public_key(), pk);
    assert_eq!(b.node_id(), None);
    assert_eq!(store.load_node_id().unwrap(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- a fake relay speaking the real framing ----

/// Accepts one node socket: challenge, checks the signature, `ready` with `id`, then JOIN client 7
/// and bridges that client's payloads to the returned channels. Also returns the query string.
async fn fake_relay(id: &'static str) -> (String, tokio::sync::oneshot::Receiver<(String, UnboundedSender<Vec<u8>>, UnboundedReceiver<Vec<u8>>)>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (tcp, _) = l.accept().await.unwrap();
        let query = Arc::new(Mutex::new(String::new()));
        let q2 = query.clone();
        let mut ws = tokio_tungstenite::accept_hdr_async(tcp, move |req: &tokio_tungstenite::tungstenite::handshake::server::Request, resp| {
            *q2.lock().unwrap() = req.uri().query().unwrap_or("").to_string();
            Ok(resp)
        })
        .await
        .unwrap();
        let q = query.lock().unwrap().clone();
        let nonce: [u8; 32] = crate::remote_crypto::random();
        ws.send(Message::Text(json!({"t": "challenge", "nonce": URL_SAFE_NO_PAD.encode(nonce)}).to_string().into())).await.unwrap();
        let auth: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(&t).unwrap(),
            other => panic!("{other:?}"),
        };
        let pub_b64 = auth["pub"].as_str().map(str::to_string).unwrap_or_else(|| {
            q.split('&').find_map(|kv| kv.strip_prefix("pub=")).unwrap_or("").to_string()
        });
        let pk: [u8; 32] = URL_SAFE_NO_PAD.decode(&pub_b64).unwrap().try_into().unwrap();
        let sig = URL_SAFE_NO_PAD.decode(auth["sig"].as_str().unwrap()).unwrap();
        assert!(crate::node::id::verify(&pk, &crate::node::id::relay_auth_message(&nonce), &sig));
        ws.send(Message::Text(json!({"t": "ready", "id": id}).to_string().into())).await.unwrap();
        ws.send(Message::Binary(crate::relay_link::envelope(crate::relay_link::R_JOIN, 7, &[]).into())).await.unwrap();
        let (c_tx, mut c_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (n_tx, n_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let _ = done_tx.send((q, c_tx, n_rx));
        loop {
            tokio::select! {
                m = ws.next() => match m {
                    Some(Ok(Message::Binary(b))) if b.len() >= 5 => {
                        assert_eq!(u32::from_be_bytes([b[1], b[2], b[3], b[4]]), 7);
                        if b[0] == crate::relay_link::R_DATA {
                            let _ = n_tx.send(b[5..].to_vec());
                        }
                    }
                    Some(Ok(_)) => {}
                    _ => return,
                },
                p = c_rx.recv() => match p {
                    Some(p) => ws.send(Message::Binary(crate::relay_link::envelope(crate::relay_link::R_DATA, 7, &p).into())).await.unwrap(),
                    None => return,
                },
            }
        }
    });
    (url, done_rx)
}

#[tokio::test]
async fn relay_register_and_serve_a_client() {
    let (url, ready) = fake_relay("5550001111").await;
    let dir = temp_dir("relay");
    let store = NodeStore::new(&dir);
    let mut cfg = NodeConfig { relay: url, token: "t k".into(), ..Default::default() };
    cfg.auth.require_confirm = false;
    store.save_config(&cfg).unwrap();
    let host = NodeHost::open(store.clone()).unwrap();
    assert_eq!(host.node_id(), None);
    let run = tokio::spawn({
        let h = host.clone();
        async move { h.run().await }
    });
    let (query, c_tx, mut c_rx) = tokio::time::timeout(T, ready).await.unwrap().unwrap();
    assert!(query.starts_with("role=node&pub="), "{query}");
    assert!(query.ends_with("&token=t%20k"), "{query}");
    wait_until(|| host.status().relay_state == RelayState::Online).await;
    let id = NodeId::parse("5550001111").unwrap();
    assert_eq!(host.node_id(), Some(id));
    assert_eq!(store.load_node_id().unwrap(), Some(id));

    // A controller through the relay: one-time password, then a TCP round trip.
    let code = host.one_time_code().unwrap();
    let (c, hello_frame) = PwController::start(&code, &id, None, &mut SystemRng).unwrap();
    c_tx.send(hello_frame).unwrap();
    let reply = recv(&mut c_rx).await;
    let out = c.on_reply(&reply).unwrap();
    c_tx.send(out.done).unwrap();
    let (mux, mut ev) = controller_mux(out.session, c_tx, c_rx);
    let h = hello(&mut ev).await;
    assert!(h.caps.contains(&"tcp".to_string()));
    round_trip(&mux, echo_server().await).await;
    host.shutdown();
    tokio::time::timeout(T, run).await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Manual check against a real relay and a running `nexterm-node run`:
/// `NEXTERM_NODE_RELAY=http://127.0.0.1:8080 NEXTERM_NODE_ID=1234567890 NEXTERM_NODE_PW=<code or password>
///  NEXTERM_NODE_ECHO=127.0.0.1:7 cargo test -p nexterm-core --lib live_relay_controller -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn live_relay_controller() {
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let id = NodeId::parse(&env("NEXTERM_NODE_ID")).unwrap();
    let (ws_url, _) = crate::relay_link::relay_urls(&env("NEXTERM_NODE_RELAY")).unwrap();
    let (ws, _) = tokio_tungstenite::connect_async(format!("{ws_url}?role=client&node={}", id.as_str())).await.unwrap();
    let (mut sink, mut stream) = ws.split();
    let (c_tx, mut out) = mpsc::unbounded_channel::<Vec<u8>>();
    let (inb, mut c_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    tokio::spawn(async move {
        while let Some(p) = out.recv().await {
            if sink.send(Message::Binary(p.into())).await.is_err() {
                return;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(Ok(m)) = stream.next().await {
            match m {
                Message::Binary(b) => {
                    let _ = inb.send(b.to_vec());
                }
                Message::Text(t) => eprintln!("relay text: {t}"),
                Message::Close(f) => {
                    eprintln!("relay closed: {f:?}");
                    return;
                }
                _ => {}
            }
        }
    });
    let (c, hello_frame) = PwController::start(&env("NEXTERM_NODE_PW"), &id, None, &mut SystemRng).unwrap();
    c_tx.send(hello_frame).unwrap();
    let out = c.on_reply(&recv(&mut c_rx).await).unwrap();
    c_tx.send(out.done).unwrap();
    let (mux, mut ev) = controller_mux(out.session, c_tx, c_rx);
    eprintln!("HELLO: {:?}", hello(&mut ev).await);
    eprintln!("node.info: {}", mux.rpc("node.info", json!({})).await.unwrap());
    let trust = mux.rpc("device.trust", json!({"name": "live-test", "os": std::env::consts::OS})).await.unwrap();
    eprintln!("device.trust: deviceId={}", trust["deviceId"]);
    let echo = env("NEXTERM_NODE_ECHO");
    let (h, p) = echo.rsplit_once(':').unwrap();
    let req = OpenRequest::Tcp { host: h.into(), port: p.parse().unwrap(), proxy: None, timeout_ms: None };
    let (mut s, ok) = mux.open(req).await.unwrap();
    eprintln!("OPEN_OK {}", ok.info);
    s.write_all(b"ping through the node").await.unwrap();
    let mut buf = [0u8; 21];
    s.read_exact(&mut buf).await.unwrap();
    eprintln!("echo: {}", String::from_utf8_lossy(&buf));
    let denied = mux.open(OpenRequest::Tcp { host: "169.254.169.254".into(), port: 80, proxy: None, timeout_ms: None }).await;
    eprintln!("metadata address: {:?}", denied.map(|_| ()));
    tokio::time::sleep(Duration::from_secs(3)).await;
}


#[cfg(windows)]
#[tokio::test]
async fn native_files_policy_applies_to_rpc_and_streams() {
    use crate::node::{files::FileStream, policy::FileMode};
    let shared = tempfile::tempdir().unwrap();
    let root = format!("/{}", shared.path().display().to_string().replace('\\', "/"));
    let path = format!("{root}/readable.txt");
    std::fs::write(shared.path().join("readable.txt"), "keep").unwrap();
    for (shell, mode, read) in [(false, Some(FileMode::ReadWrite), false), (true, Some(FileMode::Off), false), (true, Some(FileMode::Read), true)] {
        let mut cfg = NodeConfig::default();
        cfg.default_policy.pty = shell;
        cfg.default_policy.files = mode;
        cfg.default_policy.file_roots = vec![shared.path().display().to_string()];
        let cfg = NodeConfig::parse(&cfg.to_toml()).unwrap();
        let f = fixture("files-policy", cfg, None);
        let code = f.host.one_time_code().unwrap();
        let (mux, mut ev, _task) = pw_login(&f.host, &code).await.map_err(|e| e.0).unwrap();
        let h = hello(&mut ev).await;
        assert_eq!(h.caps.iter().any(|x| x == "files"), read);
        assert_eq!(mux.rpc("files", json!({"op":"stat", "path":path})).await.is_ok(), read);
        let open = |request| mux.open(OpenRequest::Files { request });
        assert_eq!(open(FileStream::List { path: root.clone() }).await.is_ok(), read);
        assert_eq!(open(FileStream::Read { path: path.clone(), offset: 0, length: None }).await.is_ok(), read);
        assert!(open(FileStream::Write { path: path.clone(), size: 0 }).await.is_err());
        assert!(open(FileStream::RemoveTree { path: path.clone() }).await.is_err());
        assert!(mux.rpc("files", json!({"op":"remove_file", "path":path})).await.is_err());
        assert!(mux.rpc("files", json!({"op":"set_mtime", "path":path, "time":1})).await.is_err());
        assert_eq!(std::fs::read(shared.path().join("readable.txt")).unwrap(), b"keep");
        let log = std::fs::read_to_string(f.dir.join(crate::node::audit::FILE_NAME)).unwrap();
        assert!(log.contains("files") && log.contains("RemoveFile") && log.contains("Write"));
        mux.close("done");
    }
}
