//! The real node ([`NodeHost::run`]) against the real controller ([`NodeClient::connect`]) through
//! an in-process relay that speaks the relay's framing for both roles (`role=node` challenge /
//! `ready` then JOIN / LEAVE / DATA / KICK, `role=client&node=<id>` payloads plus `host-up` /
//! `host-down`). Grown from the single-client fake relay in `host_tests.rs`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::{http, Message};

use super::auth::AuthError;
use super::client::{self, Auth, ClientConfig, ClientError, NodeClient};
use super::host::{NodeHost, RelayState};
use super::host_store::{NodeConfig, NodeStore};
use super::id::{self, Identity, NodeId};
use super::mux::{Mux, MuxError};
use super::proto::{OpenErr, OpenRequest};
use crate::relay_link::{envelope, R_DATA, R_JOIN, R_KICK, R_LEAVE};

const T: Duration = Duration::from_secs(30);
const NODE_ID: &str = "5550001111";

#[derive(Default)]
struct Room {
    node: Option<UnboundedSender<Message>>,
    clients: HashMap<u32, UnboundedSender<Message>>,
    next: u32,
}

/// Starts the relay; returns its base URL. Every node gets [`NODE_ID`].
async fn fake_relay() -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let room = Arc::new(Mutex::new(Room { next: 1, ..Default::default() }));
    tokio::spawn(async move {
        while let Ok((tcp, _)) = l.accept().await {
            let room = room.clone();
            tokio::spawn(async move {
                let query = Arc::new(Mutex::new(String::new()));
                let q2 = query.clone();
                let cb = move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                    let q = req.uri().query().unwrap_or("").to_string();
                    // Like the relay: an unknown node ID is a 404 on the upgrade.
                    if q.starts_with("role=client") && !q.contains(&format!("node={NODE_ID}")) {
                        return Err(http::Response::builder().status(404).body(Some("Not Found".into())).unwrap());
                    }
                    *q2.lock().unwrap() = q;
                    Ok(resp)
                };
                let Ok(ws) = tokio_tungstenite::accept_hdr_async(tcp, cb).await else { return };
                let q = query.lock().unwrap().clone();
                if q.starts_with("role=node") {
                    serve_node(ws, &q, room).await;
                } else {
                    serve_client(ws, room).await;
                }
            });
        }
    });
    url
}

type ServerWs = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

/// Writer task for one socket; a `Close` message closes it.
fn writer(mut sink: futures_util::stream::SplitSink<ServerWs, Message>) -> UnboundedSender<Message> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            let close = matches!(m, Message::Close(_));
            if sink.send(m).await.is_err() || close {
                return;
            }
        }
    });
    tx
}

async fn serve_node(ws: ServerWs, query: &str, room: Arc<Mutex<Room>>) {
    let (sink, mut stream) = ws.split();
    let out = writer(sink);
    let nonce: [u8; 32] = crate::remote_crypto::random();
    let _ = out.send(Message::Text(json!({"t": "challenge", "nonce": URL_SAFE_NO_PAD.encode(nonce)}).to_string().into()));
    let auth: Value = match stream.next().await {
        Some(Ok(Message::Text(t))) => serde_json::from_str(&t).unwrap(),
        _ => return,
    };
    let pub_b64 = auth["pub"].as_str().map(str::to_string).unwrap_or_else(|| {
        query.split('&').find_map(|kv| kv.strip_prefix("pub=")).unwrap_or("").to_string()
    });
    // A node coming online by ID signs with the key it registered; this relay keeps one node.
    static KEY: Mutex<Option<String>> = Mutex::new(None);
    let pub_b64 = if pub_b64.is_empty() { KEY.lock().unwrap().clone().unwrap_or_default() } else { pub_b64 };
    *KEY.lock().unwrap() = Some(pub_b64.clone());
    let pk: [u8; 32] = URL_SAFE_NO_PAD.decode(&pub_b64).unwrap().try_into().unwrap();
    let sig = URL_SAFE_NO_PAD.decode(auth["sig"].as_str().unwrap()).unwrap();
    assert!(id::verify(&pk, &id::relay_auth_message(&nonce), &sig), "node signature");
    let _ = out.send(Message::Text(json!({"t": "ready", "id": NODE_ID}).to_string().into()));
    {
        let mut r = room.lock().unwrap();
        r.node = Some(out.clone());
        for (cid, c) in &r.clients {
            let _ = out.send(Message::Binary(envelope(R_JOIN, *cid, &[]).into()));
            let _ = c.send(Message::Text(r#"{"t":"host-up"}"#.into()));
        }
    }
    while let Some(Ok(m)) = stream.next().await {
        let Message::Binary(b) = m else { continue };
        if b.len() < 5 {
            continue;
        }
        let cid = u32::from_be_bytes([b[1], b[2], b[3], b[4]]);
        let r = room.lock().unwrap();
        let Some(c) = r.clients.get(&cid) else { continue };
        match b[0] {
            R_DATA => {
                let _ = c.send(Message::Binary(b[5..].to_vec().into()));
            }
            R_KICK => {
                let _ = c.send(Message::Close(None));
            }
            _ => {}
        }
    }
    let mut r = room.lock().unwrap();
    r.node = None;
    for c in r.clients.values() {
        let _ = c.send(Message::Text(r#"{"t":"host-down"}"#.into()));
    }
}

async fn serve_client(ws: ServerWs, room: Arc<Mutex<Room>>) {
    let (sink, mut stream) = ws.split();
    let out = writer(sink);
    let cid = {
        let mut r = room.lock().unwrap();
        let cid = r.next;
        r.next += 1;
        r.clients.insert(cid, out.clone());
        match &r.node {
            Some(n) => {
                let _ = n.send(Message::Binary(envelope(R_JOIN, cid, &[]).into()));
            }
            None => {
                let _ = out.send(Message::Text(r#"{"t":"host-down"}"#.into()));
            }
        }
        cid
    };
    while let Some(Ok(m)) = stream.next().await {
        if let Message::Binary(b) = m {
            if let Some(n) = &room.lock().unwrap().node {
                let _ = n.send(Message::Binary(envelope(R_DATA, cid, &b).into()));
            }
        }
    }
    let mut r = room.lock().unwrap();
    r.clients.remove(&cid);
    if let Some(n) = &r.node {
        let _ = n.send(Message::Binary(envelope(R_LEAVE, cid, &[]).into()));
    }
}

async fn echo_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    port
}

fn tcp(host: &str, port: u16) -> OpenRequest {
    OpenRequest::Tcp { host: host.into(), port, proxy: None, timeout_ms: None }
}

async fn round_trip(mux: &Mux, port: u16, msg: &[u8]) {
    let (mut s, _) = tokio::time::timeout(T, mux.open(tcp("127.0.0.1", port))).await.unwrap().unwrap();
    s.write_all(msg).await.unwrap();
    let mut buf = vec![0u8; msg.len()];
    tokio::time::timeout(T, s.read_exact(&mut buf)).await.unwrap().unwrap();
    assert_eq!(buf, msg);
}

async fn wait_until(mut f: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + T;
    while !f() {
        assert!(tokio::time::Instant::now() < deadline, "condition not reached");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn real_node_and_real_controller_over_relay() {
    let relay = fake_relay().await;
    let dir = std::env::temp_dir().join(format!("nexterm-e2e-{}", hex(&crate::remote_crypto::random::<8>())));
    let store = NodeStore::new(&dir);
    store.ensure_dir().unwrap();
    // The old strict defaults, so the denial path is covered (the defaults allow everything now).
    let mut cfg = NodeConfig { relay: relay.clone(), name: "e2e-node".into(), ..Default::default() };
    cfg.default_policy = super::policy::Policy::legacy_default();
    cfg.auth.require_confirm = false;
    let host = NodeHost::from_parts(store, cfg, Identity::generate().unwrap(), None).unwrap();
    let run = tokio::spawn({
        let h = host.clone();
        async move { h.run().await }
    });
    wait_until(|| host.status().relay_state == RelayState::Online).await;
    let id = NodeId::parse(NODE_ID).unwrap();
    assert_eq!(host.node_id(), Some(id));
    host.set_permanent_password("correct horse", false).unwrap();
    let port = echo_server().await;
    let connect = |auth: Auth, pinned| NodeClient::connect(&relay, "", &id, auth, pinned, ClientConfig::default());

    // 1. Password login, HELLO first, TCP round trip, identity proven.
    let c = connect(Auth::Password("correct horse".into()), None).await.unwrap();
    assert_eq!(c.identity_pub, host.identity_public_key());
    assert_eq!(c.hello.hostname, "e2e-node");
    assert!(c.hello.caps.iter().any(|x| x == "tcp"), "{:?}", c.hello.caps);
    round_trip(&c.mux, port, b"hello through the node").await;

    // 2. Denied target (the strict policy denies cloud metadata) and an unsupported OPEN type.
    match c.mux.open(tcp("169.254.169.254", 80)).await {
        Err(MuxError::Open(e)) => assert_eq!(e.code, OpenErr::DENIED, "{e:?}"),
        other => panic!("{:?}", other.map(|_| ())),
    }
    // The strict policy has no remote shell.
    match c.mux.open(OpenRequest::Pty { shell: "cmd".into(), command: None, cwd: None, startup_command: None, env: vec![], cols: 80, rows: 24, shell_integration: false }).await {
        Err(MuxError::Open(e)) => assert_eq!(e.code, OpenErr::DENIED, "{e:?}"),
        other => panic!("{:?}", other.map(|_| ())),
    }

    // 3. device.trust, as the app calls it.
    let (dev_id, dev_key) = client::request_trust(&c.mux, "e2e-pc", "windows").await.unwrap();
    let devices = host.devices();
    assert_eq!(devices.len(), 1);
    assert_eq!((devices[0].name.as_str(), devices[0].os.as_str()), ("e2e-pc", "windows"));
    c.mux.close("done");

    // 4. Reconnect with the device key and the pinned identity.
    let d = connect(Auth::Device { id: dev_id, key: dev_key }, Some(c.identity_pub)).await.unwrap();
    round_trip(&d.mux, port, b"again, as a trusted device").await;
    let info = d.mux.rpc("node.info", json!({})).await.unwrap();
    assert_eq!(info["auth"], "device");
    assert_eq!(info["trusted"], true);
    // Trust is only for password logins.
    assert!(client::request_trust(&d.mux, "e2e-pc", "windows").await.is_err());

    // 5. A node-side kick ends the link with the contract's lost message.
    wait_until(|| host.status().sessions.iter().any(|s| s.device_name == "e2e-pc")).await;
    let sid = host.status().sessions.iter().find(|s| s.auth == super::host::AuthKind::Device).unwrap().id;
    assert!(host.kick_session(sid));
    let why = tokio::time::timeout(T, d.mux.closed()).await.unwrap();
    assert!(why.starts_with("节点 555 000 1111 连接中断"), "{why}");

    // 6. Wrong password, wrong pinned identity, unknown device.
    let e = connect(Auth::Password("wrong password".into()), None).await.err().unwrap();
    assert_eq!(e, ClientError::Auth(AuthError::BadPassword), "{e}");
    let e = connect(Auth::Password("correct horse".into()), Some([7; 32])).await.err().unwrap();
    assert!(matches!(e, ClientError::Auth(AuthError::IdentityChanged { .. })), "{e:?}");
    host.revoke_device(&dev_id).unwrap();
    let e = connect(Auth::Device { id: dev_id, key: dev_key }, Some(c.identity_pub)).await.err().unwrap();
    assert!(e.to_string().contains("不信任此设备"), "{e}");

    // 7. Unknown node ID (relay 404) and a node that is offline (host-down).
    let other = NodeId::parse("1234567890").unwrap();
    let e = NodeClient::connect(&relay, "", &other, Auth::Password("correct horse".into()), None, ClientConfig::default())
        .await
        .err()
        .unwrap();
    assert_eq!(e, ClientError::Relay("节点 ID 不存在".into()));
    host.shutdown();
    tokio::time::timeout(T, run).await.unwrap().unwrap();
    let e = connect(Auth::Password("correct horse".into()), None).await.err().unwrap();
    assert_eq!(e, ClientError::Offline(id.display()), "{e}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A node that never sees a relay: it listens on the LAN (`[direct]`), tells every controller
/// its ID and identity in the PROBE, and serves the same streams (password and device logins).
#[tokio::test]
async fn real_node_and_controller_direct_on_lan() {
    use super::host::DirectState;
    let dir = std::env::temp_dir().join(format!("nexterm-e2e-{}", hex(&crate::remote_crypto::random::<8>())));
    let store = NodeStore::new(&dir);
    store.ensure_dir().unwrap();
    let cfg = NodeConfig {
        direct: super::host_store::DirectConfig { enabled: true, port: 0, bind: "127.0.0.1".into() },
        ..Default::default()
    };
    let mut cfg = cfg;
    cfg.auth.require_confirm = false;
    let host = NodeHost::from_parts(store, cfg, Identity::generate().unwrap(), None).unwrap();
    let run = tokio::spawn({
        let h = host.clone();
        async move { h.run().await }
    });
    wait_until(|| matches!(host.status().direct, DirectState::Listening { .. })).await;
    let DirectState::Listening { addr, reach } = host.status().direct else { unreachable!() };
    assert_eq!(reach, vec![addr.clone()]);
    // No relay ever assigned an ID: it comes from the identity key.
    let expected = NodeId::from_public_key(&host.identity_public_key());
    wait_until(|| host.node_id() == Some(expected)).await;
    host.set_permanent_password("correct horse", false).unwrap();

    // The controller knows only the address; the PROBE supplies the ID for the handshake.
    let (probe, c) = NodeClient::connect_direct(&addr, Auth::Password("correct horse".into()), None, ClientConfig::default()).await.unwrap();
    assert_eq!(probe.node_id, expected);
    assert_eq!(probe.identity_pub, host.identity_public_key());
    let echo = echo_server().await;
    round_trip(&c.mux, echo, b"direct").await;
    let (dev_id, dev_key) = client::request_trust(&c.mux, "lan-pc", "windows").await.unwrap();
    let pinned = c.identity_pub;
    c.mux.close("done");
    wait_until(|| host.status().sessions.is_empty()).await;

    // A pinned identity is checked before the handshake; a trusted device needs no password.
    let e = NodeClient::connect_direct(&addr, Auth::Password("correct horse".into()), Some([7; 32]), ClientConfig::default())
        .await
        .err()
        .unwrap();
    assert!(matches!(e, ClientError::Auth(AuthError::IdentityChanged { .. })), "{e:?}");
    let (_, d) = NodeClient::connect_direct(&addr, Auth::Device { id: dev_id, key: dev_key }, Some(pinned), ClientConfig::default())
        .await
        .unwrap();
    round_trip(&d.mux, echo, b"device").await;
    d.mux.close("done");

    // Something that is not a node (a bare listener that closes): a clear error, not a hang.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let plain = l.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        while let Ok((s, _)) = l.accept().await {
            drop(s);
        }
    });
    let e = NodeClient::dial_direct(&plain, Duration::from_secs(5)).await.err().unwrap();
    assert!(e.to_string().contains("不是 Nexterm 节点"), "{e}");

    host.shutdown();
    tokio::time::timeout(T, run).await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// "新连接需要确认" (on by default): a password login waits (the controller hears AUTH_PENDING)
/// until the owner answers through the hook / control endpoint; denied and unanswered ones are
/// refused with their own reasons and never become sessions. Trusted devices skip the question
/// unless `confirm_trusted` is on. Also the local control endpoint as `nexterm-node` uses it.
#[tokio::test]
async fn confirmation_and_control_endpoint() {
    use super::control::{call, Request};
    use super::host::{ApprovalHook, ApprovalRequest, AuthKind};
    let relay = fake_relay().await;
    let dir = std::env::temp_dir().join(format!("nexterm-e2e-{}", hex(&crate::remote_crypto::random::<8>())));
    let store = NodeStore::new(&dir);
    store.ensure_dir().unwrap();
    let cfg = NodeConfig { relay: relay.clone(), ..Default::default() };
    assert!(cfg.auth.require_confirm && !cfg.auth.confirm_trusted, "confirmation is on by default, trusted devices skip it");
    let host = NodeHost::from_parts(store, cfg, Identity::generate().unwrap(), None).unwrap();
    let run = tokio::spawn({
        let h = host.clone();
        async move { h.run().await }
    });
    wait_until(|| host.status().relay_state == RelayState::Online).await;
    let ctl = super::control::serve(host.clone(), &dir).await.unwrap();
    let id = NodeId::parse(NODE_ID).unwrap();
    host.set_permanent_password("correct horse", false).unwrap();
    let seen: Arc<Mutex<Vec<ApprovalRequest>>> = Arc::default();
    let hook: ApprovalHook = {
        let seen = seen.clone();
        Arc::new(move |req| seen.lock().unwrap().push(req))
    };
    host.set_approval(Some(hook));
    let connect = |auth: Auth, pinned: Option<[u8; 32]>| {
        let relay = relay.clone();
        async move { NodeClient::connect(&relay, "", &id, auth, pinned, ClientConfig::default()).await }
    };
    let pw = || Auth::Password("correct horse".into());

    // Denied through the control endpoint (`nexterm-node deny <id>`).
    let attempt = tokio::spawn(connect(pw(), None));
    wait_until(|| !host.pending_approvals().is_empty()).await;
    let v = call(&dir, Request::new("status")).await.ok().unwrap();
    assert_eq!(v["pending"].as_array().unwrap().len(), 1);
    let pending = call(&dir, Request::new("pending")).await.ok().unwrap();
    let req_id = pending[0]["id"].as_u64().unwrap();
    assert_eq!(pending[0]["auth"], "permanent");
    assert_eq!(seen.lock().unwrap()[0].auth, AuthKind::Permanent);
    assert_eq!(seen.lock().unwrap()[0].id, req_id);
    let mut deny = Request::new("deny");
    deny.arg = Some(req_id.to_string());
    call(&dir, deny.clone()).await.ok().unwrap();
    let e = tokio::time::timeout(T, attempt).await.unwrap().unwrap().err().unwrap();
    assert_eq!(e.to_string(), "对方拒绝了连接请求");
    assert!(host.status().sessions.is_empty() && host.pending_approvals().is_empty());
    assert!(call(&dir, deny).await.is_err(), "answering twice fails");

    // Nobody answers: declined when the wait runs out (shortened here).
    host.set_approval_timeout(Duration::from_millis(400));
    let e = connect(pw(), None).await.err().unwrap();
    assert_eq!(e.to_string(), "对方未在 30 秒内确认");
    assert!(host.status().recent_failures.iter().any(|f| f.reason.contains("30 秒")));
    host.set_approval_timeout(super::host::APPROVAL_TIMEOUT);

    // Approved: the session starts and works; the controller waited past AUTH_PENDING.
    let attempt = tokio::spawn(connect(pw(), None));
    wait_until(|| !host.pending_approvals().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let req_id = host.pending_approvals()[0].id;
    let mut approve = Request::new("approve");
    approve.arg = Some(req_id.to_string());
    call(&dir, approve).await.ok().unwrap();
    let c = tokio::time::timeout(T, attempt).await.unwrap().unwrap().unwrap();
    let port = echo_server().await;
    round_trip(&c.mux, port, b"approved").await;
    let (dev_id, dev_key) = client::request_trust(&c.mux, "ctl", "linux").await.unwrap();
    let pinned = c.identity_pub;
    c.mux.close("done");
    wait_until(|| host.status().sessions.is_empty()).await;

    // Trusted device: no question by default ...
    let n = seen.lock().unwrap().len();
    let d = connect(Auth::Device { id: dev_id, key: dev_key }, Some(pinned)).await.unwrap();
    round_trip(&d.mux, port, b"trusted").await;
    assert_eq!(seen.lock().unwrap().len(), n, "trusted devices are not asked about");
    d.mux.close("done");
    wait_until(|| host.status().sessions.is_empty()).await;
    // ... and asked when confirm_trusted is on.
    let mut cfg = host.config();
    cfg.auth.confirm_trusted = true;
    host.apply_config(cfg);
    let attempt = tokio::spawn(connect(Auth::Device { id: dev_id, key: dev_key }, Some(pinned)));
    wait_until(|| !host.pending_approvals().is_empty()).await;
    let r = host.pending_approvals()[0].clone();
    assert_eq!(r.auth, AuthKind::Device);
    assert_eq!(r.device_name, "ctl");
    assert!(host.answer_approval(r.id, true));
    let d = tokio::time::timeout(T, attempt).await.unwrap().unwrap().unwrap();
    d.mux.close("done");

    // The rest of the control endpoint.
    let v = call(&dir, Request::new("status")).await.ok().unwrap();
    assert_eq!(v["nodeId"], NODE_ID);
    let v = call(&dir, Request::new("code")).await.ok().unwrap();
    assert_eq!(v["code"].as_str(), host.one_time_code().as_deref());
    let v = call(&dir, Request::new("revoke_all")).await.ok().unwrap();
    assert_eq!(v["count"], 1);
    ctl.abort();
    super::control::remove_endpoint(&dir);
    assert!(matches!(call(&dir, Request::new("status")).await, Err(super::control::CallError::NotRunning)));

    host.set_approval(None);
    host.shutdown();
    tokio::time::timeout(T, run).await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Manual run of [`NodeClient`] against a real relay and a running `nexterm-node run`:
/// `NEXTERM_NODE_RELAY=http://127.0.0.1:8080 NEXTERM_NODE_ID=<id> NEXTERM_NODE_PW=<code or password>
///  NEXTERM_NODE_TARGET=127.0.0.1:22 cargo test -p nexterm-core --lib live_client -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn live_client() {
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let relay = env("NEXTERM_NODE_RELAY");
    let id = NodeId::parse(&env("NEXTERM_NODE_ID")).unwrap();
    let target = env("NEXTERM_NODE_TARGET");
    let (th, tp) = target.rsplit_once(':').unwrap();
    let tp: u16 = tp.parse().unwrap();
    let connect = |auth: Auth, pinned| NodeClient::connect(&relay, "", &id, auth, pinned, ClientConfig::default());

    let started = std::time::Instant::now();
    let c = connect(Auth::Password(env("NEXTERM_NODE_PW")), None).await.unwrap();
    eprintln!("password login ok in {:?}; HELLO {:?}", started.elapsed(), c.hello);
    eprintln!("identity {}", URL_SAFE_NO_PAD.encode(c.identity_pub));
    let (mut s, ok) = c.mux.open(tcp(th, tp)).await.unwrap();
    eprintln!("OPEN_OK {target}: {}", ok.info);
    let mut banner = vec![0u8; 64];
    let n = tokio::time::timeout(T, s.read(&mut banner)).await.unwrap().unwrap();
    eprintln!("first bytes from {target}: {:?}", String::from_utf8_lossy(&banner[..n]).trim_end());
    drop(s);
    let denied = c.mux.open(tcp("169.254.169.254", 80)).await;
    eprintln!("169.254.169.254:80 -> {:?}", denied.map(|_| ()));
    let (dev_id, dev_key) = client::request_trust(&c.mux, "live-e2e", client::os_name()).await.unwrap();
    eprintln!("device.trust ok: deviceId={}", URL_SAFE_NO_PAD.encode(dev_id));
    c.mux.close("done");

    let started = std::time::Instant::now();
    let d = connect(Auth::Device { id: dev_id, key: dev_key }, Some(c.identity_pub)).await.unwrap();
    eprintln!("device login ok in {:?}", started.elapsed());
    eprintln!("node.info: {}", d.mux.rpc("node.info", json!({})).await.unwrap());
    let (mut s, _) = d.mux.open(tcp(th, tp)).await.unwrap();
    let n = tokio::time::timeout(T, s.read(&mut banner)).await.unwrap().unwrap();
    eprintln!("first bytes again: {:?}", String::from_utf8_lossy(&banner[..n]).trim_end());
    drop(s);
    let e = connect(Auth::Password("wrong password".into()), None).await.err().unwrap();
    eprintln!("wrong password -> {e}");
    d.mux.close("done");
}

/// Manual run of the device streams against a real relay and a running `nexterm-node run` on this
/// computer: `NEXTERM_NODE_RELAY=... NEXTERM_NODE_ID=... NEXTERM_NODE_PW=... [NEXTERM_NODE_SERIAL=COM3]
///  cargo test -p nexterm-core --lib live_protocols -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn live_protocols() {
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let id = NodeId::parse(&env("NEXTERM_NODE_ID")).unwrap();
    let c = NodeClient::connect(&env("NEXTERM_NODE_RELAY"), "", &id, Auth::Password(env("NEXTERM_NODE_PW")), None, ClientConfig::default())
        .await
        .unwrap();
    eprintln!("serial.list: {}", c.mux.rpc("serial.list", json!({})).await.unwrap());
    eprintln!("shell.list: {}", c.mux.rpc("shell.list", json!({})).await.unwrap());

    // ADB: the node's adb server answers host:version (NEXTERM_NODE_NO_ADB=1: the node has none).
    if std::env::var_os("NEXTERM_NODE_NO_ADB").is_none() {
        let (mut s, ok) = c.mux.open(OpenRequest::Adb).await.unwrap();
        eprintln!("OPEN adb: {}", ok.info);
        s.write_all(b"000chost:version").await.unwrap();
        let mut b = [0u8; 12];
        tokio::time::timeout(T, s.read_exact(&mut b)).await.unwrap().unwrap();
        eprintln!("adb host:version -> {:?}", String::from_utf8_lossy(&b));
        assert_eq!(&b[..4], b"OKAY");
    }

    // Serial: open and close a port of this computer.
    if let Ok(port) = std::env::var("NEXTERM_NODE_SERIAL") {
        let r = c.mux.open(OpenRequest::Serial { port: port.clone(), serial: Default::default() }).await;
        match r {
            Ok((mut s, ok)) => {
                eprintln!("OPEN serial {port}: {}", ok.info);
                s.write_all(b"AT\r").await.unwrap();
                let mut b = [0u8; 64];
                match tokio::time::timeout(Duration::from_secs(1), s.read(&mut b)).await {
                    Ok(r) => eprintln!("serial read -> {:?}", r.map(|n| String::from_utf8_lossy(&b[..n]).into_owned())),
                    Err(_) => eprintln!("serial: no data in 1 s (fine for an idle port)"),
                }
            }
            Err(e) => eprintln!("OPEN serial {port} -> {e}"),
        }
    }

    // Pseudo terminal: a command's output comes back, then EOF.
    let req = OpenRequest::Pty {
        shell: "custom".into(),
        command: Some(if cfg!(windows) { "cmd /c echo nexterm-live-pty" } else { "sh -c \"echo nexterm-live-pty\"" }.into()),
        cwd: None,
        startup_command: None,
        env: vec![],
        cols: 80,
        rows: 24,
        shell_integration: false,
    };
    let (mut s, ok) = c.mux.open(req).await.unwrap();
    eprintln!("OPEN pty: {}", ok.info);
    let mut all = Vec::new();
    let mut buf = [0u8; 4096];
    let res = tokio::time::timeout(T, async {
        loop {
            let n = s.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            if buf[..n].windows(4).any(|w| w == b"\x1b[6n") {
                s.write_all(b"\x1b[1;1R").await?;
            }
            all.extend_from_slice(&buf[..n]);
            if String::from_utf8_lossy(&all).contains("nexterm-live-pty") {
                break;
            }
        }
        std::io::Result::Ok(())
    })
    .await;
    eprintln!("pty output ({res:?}): {:?}", String::from_utf8_lossy(&all));
    assert!(String::from_utf8_lossy(&all).contains("nexterm-live-pty"));

    // The node's default shell with the shell integration: a command's start and exit code
    // come back as OSC 133 (on Windows: PowerShell's integration arguments).
    const OSC_133_D: &str = "\u{1b}]133;D";
    const DSR: &[u8] = b"\x1b[6n";
    const DSR_REPLY: &[u8] = b"\x1b[1;1R";
    let req = OpenRequest::Pty {
        shell: "default".into(),
        command: None,
        cwd: None,
        startup_command: Some("echo nexterm-live-default".into()),
        env: vec![],
        cols: 80,
        rows: 24,
        shell_integration: true,
    };
    let (mut s, ok) = c.mux.open(req).await.unwrap();
    eprintln!("OPEN pty default: {}", ok.info);
    let mut all = Vec::new();
    let res = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let n = s.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            if buf[..n].windows(4).any(|w| w == DSR) {
                s.write_all(DSR_REPLY).await?;
            }
            all.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&all);
            if text.contains("nexterm-live-default") && text.contains(OSC_133_D) {
                break;
            }
        }
        std::io::Result::Ok(())
    })
    .await;
    let text = String::from_utf8_lossy(&all);
    eprintln!("default shell output ({res:?}): {text:?}");
    assert!(text.contains("nexterm-live-default"));
    assert!(text.contains(OSC_133_D), "no OSC 133 from the shell integration");
    c.mux.close("done");
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}


#[cfg(windows)]
#[tokio::test]
async fn files_encrypted_relay_roundtrip_and_cancel() {
    use super::files::{FileStream, COMMIT};
    use ring::digest::{digest, SHA256};
    let relay = fake_relay().await;
    let storage = tempfile::tempdir().unwrap();
    let shared = tempfile::tempdir().unwrap();
    let mut cfg = NodeConfig { relay: relay.clone(), ..Default::default() };
    cfg.auth.require_confirm = false;
    cfg.default_policy.file_roots = vec![shared.path().display().to_string()];
    let host = NodeHost::from_parts(NodeStore::new(storage.path()), cfg, Identity::generate().unwrap(), None).unwrap();
    let h = host.clone();
    let run = tokio::spawn(async move { h.run().await });
    wait_until(|| host.status().relay_state == RelayState::Online).await;
    let id = NodeId::parse(NODE_ID).unwrap();
    let c = NodeClient::connect(&relay, "", &id, Auth::Password(host.one_time_code().unwrap()), None, ClientConfig::default()).await.unwrap();
    assert!(c.hello.caps.iter().any(|x| x == "files"));
    let mux = &c.mux;
    let home = mux.rpc("files", json!({"op":"home"})).await.unwrap();
    let path = format!("{}/数据 01.bin", home.as_str().unwrap());
    let target = shared.path().join("数据 01.bin");
    std::fs::write(&target, b"original").unwrap();
    let open = |request| mux.open(OpenRequest::Files { request });
    let (mut upload, _) = open(FileStream::Write { path: path.clone(), size: 3 }).await.unwrap();
    upload.write_all(b"abc").await.unwrap();
    upload.shutdown().await.unwrap();
    drop(upload);
    wait_until(|| shared.path().read_dir().unwrap().count() == 1).await;
    assert_eq!(std::fs::read(&target).unwrap(), b"original");
    let data: Vec<_> = (0..(5 * 1024 * 1024 + 77)).map(|n| (n % 251) as u8).collect();
    let (mut upload, _) = open(FileStream::Write { path: path.clone(), size: data.len() as u64 }).await.unwrap();
    tokio::time::timeout(T, async {
        upload.write_all(&data).await.unwrap();
        upload.write_u8(COMMIT).await.unwrap();
        upload.shutdown().await.unwrap();
        let n = upload.read_u32().await.unwrap();
        if n != 0 {
            let mut msg = vec![0; n as usize];
            upload.read_exact(&mut msg).await.unwrap();
            panic!("commit: {}", String::from_utf8_lossy(&msg));
        }
        let (mut download, info) = open(FileStream::Read { path: path.clone(), offset: 0, length: None }).await.unwrap();
        assert_eq!(info.info["size"], data.len());
        let mut out = Vec::new();
        download.read_to_end(&mut out).await.unwrap();
        assert_eq!(digest(&SHA256, &out).as_ref(), digest(&SHA256, &data).as_ref());
    }).await.unwrap();
    assert_eq!(shared.path().read_dir().unwrap().count(), 1);
    assert!(mux.rpc("files", json!({"op":"remove_tree", "path":home})).await.is_err());
    assert!(mux.rpc("files", json!({"op":"mkdir","path":format!("{}/../bad",home.as_str().unwrap())})).await.is_err());
    assert!(open(FileStream::Read { path: format!("{path}:stream"), offset: 0, length: None }).await.is_err());
    mux.close("done");
    host.shutdown();
    tokio::time::timeout(T, run).await.unwrap().unwrap();
}
