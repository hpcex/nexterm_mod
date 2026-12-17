use std::sync::Mutex;

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use super::*;

/// A route (an SSH jump host, say) that notes what it was asked to reach and connects to a
/// port on this machine instead.
struct FakeRoute {
    to: u16,
    asked: Mutex<Vec<(String, u16)>>,
    desc: String,
}

impl FakeRoute {
    fn new(to: u16) -> Arc<Self> {
        Arc::new(Self { to, asked: Mutex::new(Vec::new()), desc: json!({ "kind": "jump", "host": "bastion", "port": 22 }).to_string() })
    }

    fn asked(&self) -> Vec<(String, u16)> {
        self.asked.lock().unwrap().clone()
    }
}

impl Connector for FakeRoute {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            self.asked.lock().unwrap().push((host.to_string(), port));
            let tcp = TcpStream::connect(("127.0.0.1", self.to)).await?;
            Ok(Dialed { stream: Box::new(tcp), dns: None, connect: Duration::ZERO, remote_addr: None, route: None })
        })
    }

    fn describe(&self) -> String {
        self.desc.clone()
    }
}

fn spec(protocol: ProxyProtocol, user: Option<&str>, pass: Option<&str>) -> ProxySpec {
    ProxySpec { protocol, host: "proxy.internal".into(), port: 3128, username: user.map(str::to_string), password: pass.map(str::to_string), bypass: vec!["localhost".into(), "*.corp".into()] }
}

/// Echoes what the client sends once the tunnel is up.
async fn echo(mut c: TcpStream) {
    let mut buf = [0u8; 256];
    while let Ok(n) = c.read(&mut buf).await {
        if n == 0 || c.write_all(&buf[..n]).await.is_err() {
            break;
        }
    }
}

async fn round_trip(connector: &dyn Connector, host: &str, port: u16) -> Dialed {
    let mut d = connector.dial(host, port).await.unwrap();
    d.stream.write_all(b"ping").await.unwrap();
    let mut buf = [0u8; 4];
    d.stream.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"ping");
    d
}

#[test]
fn bruno_connection_configs() {
    let c = json!({ "protocol": "socks5", "hostname": " p.local ", "port": "1080", "auth": { "username": "u", "password": "" }, "bypassProxy": "localhost, *.corp;10.*" });
    let p = ProxySpec::from_config(&c).unwrap();
    assert_eq!((p.protocol, p.host.as_str(), p.port, p.username.as_deref(), p.password.as_deref()), (ProxyProtocol::Socks5, "p.local", 1080, Some("u"), None));
    assert_eq!(p.bypass, ["localhost", "*.corp", "10.*"]);
    // Authentication turned off keeps its fields in the file but sends none.
    let off = ProxySpec::from_config(&json!({ "protocol": "https", "hostname": "h", "port": 443, "auth": { "disabled": true, "username": "u", "password": "p" } })).unwrap();
    assert_eq!((off.protocol, off.username, off.password), (ProxyProtocol::Https, None, None));
    assert_eq!(ProxySpec::from_config(&json!({ "hostname": "h", "port": 8080 })).unwrap().protocol, ProxyProtocol::Http);
    for (bad, word) in [
        (json!({ "protocol": "http", "hostname": "", "port": 1 }), "主机名"),
        (json!({ "protocol": "http", "hostname": "h", "port": 0 }), "端口"),
        (json!({ "protocol": "http", "hostname": "h", "port": "x" }), "端口"),
        (json!({ "protocol": "http", "hostname": "h" }), "端口"),
        (json!({ "protocol": "ftp", "hostname": "h", "port": 1 }), "协议"),
        (Value::Null, "地址"),
    ] {
        let e = ProxySpec::from_config(&bad).unwrap_err().to_string();
        assert!(e.contains(word), "{bad}: {e}");
    }
}

#[test]
fn proxy_addresses() {
    let p = ProxySpec::from_url("socks5://u:p%40ss@127.0.0.1:1080").unwrap();
    assert_eq!((p.protocol, p.host.as_str(), p.port, p.username.as_deref(), p.password.as_deref()), (ProxyProtocol::Socks5, "127.0.0.1", 1080, Some("u"), Some("p@ss")));
    assert_eq!(ProxySpec::from_url("proxy.lan:3128").unwrap().protocol, ProxyProtocol::Http);
    assert_eq!(ProxySpec::from_url("http://proxy.lan").unwrap().port, 80);
    assert_eq!(ProxySpec::from_url("socks4://p").unwrap().port, 1080);
    assert_eq!(ProxySpec::from_url("https://p").unwrap().protocol, ProxyProtocol::Https);
    assert!(ProxySpec::from_url("ftp://x").is_none());
    // curl's form: remote name resolution, credentials encoded, IPv6 in brackets.
    let mut s = spec(ProxyProtocol::Socks5, Some("a b"), Some("p@ss:1"));
    assert_eq!(s.url(), "socks5h://a%20b:p%40ss%3A1@proxy.internal:3128");
    s.protocol = ProxyProtocol::Socks4;
    s.host = "::1".into();
    s.username = None;
    s.password = None;
    assert_eq!(s.url(), "socks4a://[::1]:3128");
    assert_eq!(ProxySpec::from_url(&spec(ProxyProtocol::Http, Some("u"), Some("p@ss")).url()).unwrap().password.as_deref(), Some("p@ss"));
}

#[test]
fn bypass_lists() {
    let list = parse_bypass("LOCALHOST, *.corp; .lan\n127.*, <local>, 10.0.0.1:8080, *example.org, [::1]:80");
    assert!(bypassed("localhost", &list) && bypassed("LocalHost", &list));
    assert!(bypassed("api.corp", &list) && bypassed("corp", &list) && !bypassed("corp.example", &list));
    assert!(bypassed("x.lan", &list) && bypassed("127.0.0.2", &list) && bypassed("intranet", &list));
    assert!(bypassed("10.0.0.1", &list) && bypassed("www.example.org", &list) && bypassed("[::1]", &list));
    assert!(!bypassed("example.com", &list) && !bypassed("10.0.0.2", &list));
    assert!(bypassed("anything", &["*".to_string()]));
    assert!(!bypassed("anything", &[]));
}

#[test]
fn collection_proxy_like_bruno() {
    let root = json!({ "config": { "proxy": { "inherit": false, "config": { "protocol": "socks5", "hostname": "p.local", "port": "1080", "auth": { "username": "u", "password": "" }, "bypassProxy": "localhost, *.corp" } } } });
    let p = collection_proxy(&root).unwrap();
    assert_eq!((p.protocol, p.host.as_str(), p.port), (ProxyProtocol::Socks5, "p.local", 1080));
    assert!(collection_proxy(&json!({ "config": { "proxy": { "inherit": true, "config": { "hostname": "x", "port": 1 } } } })).is_none());
    assert!(collection_proxy(&json!({ "config": { "proxy": { "disabled": true, "inherit": false, "config": { "hostname": "x", "port": 1 } } } })).is_none());
    assert!(collection_proxy(&json!({})).is_none());
}

#[test]
fn request_settings_from_nexterm_json() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(request_proxy(dir.path(), "a.yml"), RequestProxy::Inherit, "no nexterm.json");
    let config = json!({ "protocol": "http", "hostname": "p", "port": 8080 });
    std::fs::write(
        dir.path().join(NEXTERM_FILE),
        json!({ "requestProxies": { "a.yml": { "mode": "direct" }, "f/b.yml": { "mode": "custom", "config": config }, "c.yml": { "mode": "inherit" } } }).to_string(),
    )
    .unwrap();
    assert_eq!(request_proxy(dir.path(), "a.yml"), RequestProxy::Direct);
    assert_eq!(request_proxy(dir.path(), "/f/b.yml"), RequestProxy::Custom(config));
    assert_eq!(request_proxy(dir.path(), "c.yml"), RequestProxy::Inherit);
    assert_eq!(request_proxy(dir.path(), "other.yml"), RequestProxy::Inherit);
    assert_eq!(request_proxy(dir.path(), ""), RequestProxy::Inherit);
}

#[tokio::test]
async fn http_connect_through_the_route() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (tx, rx) = oneshot::channel::<Vec<u8>>();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut c, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            c.read_exact(&mut b).await.unwrap();
            head.push(b[0]);
        }
        tx.send(head).unwrap();
        c.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
        echo(c).await;
    });
    let route = FakeRoute::new(port);
    let proxy = ProxyConnector::new(route.clone(), spec(ProxyProtocol::Http, Some("user"), Some("pa:ss")), ProxySource::Request);
    let d = round_trip(&proxy, "api.example", 443).await;
    // The proxy is reached through the route; the target's name goes to the proxy.
    assert_eq!(route.asked(), [("proxy.internal".to_string(), 3128)]);
    assert_eq!(
        String::from_utf8(rx.await.unwrap()).unwrap(),
        "CONNECT api.example:443 HTTP/1.1\r\nHost: api.example:443\r\nProxy-Authorization: Basic dXNlcjpwYTpzcw==\r\n\r\n"
    );
    assert!(d.route.is_none());
    let desc: Value = serde_json::from_str(&proxy.describe()).unwrap();
    assert_eq!(desc, json!({ "kind": "requestProxy", "type": "http", "host": "proxy.internal", "port": 3128, "over": { "kind": "jump", "host": "bastion", "port": 22 } }));
}

#[tokio::test]
async fn socks5_with_a_password_through_the_route() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (tx, rx) = oneshot::channel::<Vec<u8>>();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut c, _) = listener.accept().await.unwrap();
        let mut seen = Vec::new();
        let mut greeting = [0u8; 4];
        c.read_exact(&mut greeting).await.unwrap();
        seen.extend_from_slice(&greeting);
        c.write_all(&[5, 2]).await.unwrap();
        let mut auth = [0u8; 2 + 4 + 1 + 6];
        c.read_exact(&mut auth).await.unwrap();
        seen.extend_from_slice(&auth);
        c.write_all(&[1, 0]).await.unwrap();
        let mut head = [0u8; 5];
        c.read_exact(&mut head).await.unwrap();
        seen.extend_from_slice(&head);
        let mut rest = vec![0u8; head[4] as usize + 2];
        c.read_exact(&mut rest).await.unwrap();
        seen.extend_from_slice(&rest);
        tx.send(seen).unwrap();
        c.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
        echo(c).await;
    });
    let route = FakeRoute::new(port);
    let proxy = ProxyConnector::new(route.clone(), spec(ProxyProtocol::Socks5, Some("user"), Some("secret")), ProxySource::Request);
    round_trip(&proxy, "db.example", 5432).await;
    assert_eq!(route.asked(), [("proxy.internal".to_string(), 3128)]);
    let mut want = vec![5, 2, 0, 2, 1, 4];
    want.extend_from_slice(b"user");
    want.push(6);
    want.extend_from_slice(b"secret");
    // CONNECT with the host name (the proxy resolves it), port 5432.
    want.extend_from_slice(&[5, 1, 0, 3, 10]);
    want.extend_from_slice(b"db.example");
    want.extend_from_slice(&5432u16.to_be_bytes());
    assert_eq!(rx.await.unwrap(), want);
}

#[tokio::test]
async fn socks4a_sends_the_name() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (tx, rx) = oneshot::channel::<Vec<u8>>();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut c, _) = listener.accept().await.unwrap();
        // VN CD PORT 0.0.0.1 "" NUL "h.io" NUL
        let mut req = [0u8; 8 + 1 + 5];
        c.read_exact(&mut req).await.unwrap();
        tx.send(req.to_vec()).unwrap();
        c.write_all(&[0, 0x5a, 0, 0, 0, 0, 0, 0]).await.unwrap();
        echo(c).await;
    });
    let proxy = ProxyConnector::new(FakeRoute::new(port), spec(ProxyProtocol::Socks4, None, None), ProxySource::Request);
    round_trip(&proxy, "h.io", 80).await;
    assert_eq!(rx.await.unwrap(), vec![4, 1, 0, 80, 0, 0, 0, 1, 0, b'h', b'.', b'i', b'o', 0]);
}

#[tokio::test]
async fn bypassed_hosts_take_the_route_without_the_proxy() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (c, _) = listener.accept().await.unwrap();
        echo(c).await;
    });
    let route = FakeRoute::new(port);
    let proxy = ProxyConnector::new(route.clone(), spec(ProxyProtocol::Http, None, None), ProxySource::Collection);
    let d = round_trip(&proxy, "svc.corp", 8443).await;
    assert_eq!(route.asked(), [("svc.corp".to_string(), 8443)]);
    let shown: Value = serde_json::from_str(d.route.as_deref().unwrap()).unwrap();
    assert_eq!(shown["kind"], "collectionProxy");
    assert_eq!(shown["bypassed"], true);
}

#[tokio::test]
async fn a_proxy_that_refuses_fails_the_dial() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut c, _) = listener.accept().await.unwrap();
        let mut b = [0u8; 256];
        let _ = c.read(&mut b).await;
        let _ = c.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await;
    });
    let proxy = ProxyConnector::new(FakeRoute::new(port), spec(ProxyProtocol::Http, None, None), ProxySource::Request);
    let e = format!("{:#}", proxy.dial("x.example", 80).await.err().unwrap());
    assert!(e.contains("407"), "{e}");
}

#[test]
fn request_settings_over_the_route() {
    let route = FakeRoute::new(1);
    let collection: Arc<dyn Connector> = Arc::new(ProxyConnector::new(route.clone(), spec(ProxyProtocol::Http, None, None), ProxySource::Collection));
    let mut scopes = Scopes::default();
    scopes.runtime.insert("ph".into(), json!("p.example"));
    let custom = RequestProxy::Custom(json!({ "protocol": "socks5", "hostname": "{{ph}}", "port": 1080, "bypassProxy": "" }));
    let desc = |c: &Arc<dyn Connector>| serde_json::from_str::<Value>(&c.describe()).unwrap();
    let jump = json!({ "kind": "jump", "host": "bastion", "port": 22 });

    // Inherit: the pane's connector itself (with the collection's proxy).
    let c = request_connector(&collection, &RequestProxy::Inherit, RequestProxyPolicy::Apply, &scopes).unwrap();
    assert!(Arc::ptr_eq(&c, &collection));
    // No proxy: the collection's proxy is left out, the route stays.
    let c = request_connector(&collection, &RequestProxy::Direct, RequestProxyPolicy::Apply, &scopes).unwrap();
    assert_eq!(desc(&c), json!({ "kind": "noProxy", "over": jump }));
    // Its own proxy replaces the collection's, over the route; variables filled in.
    let c = request_connector(&collection, &custom, RequestProxyPolicy::Apply, &scopes).unwrap();
    assert_eq!(desc(&c), json!({ "kind": "requestProxy", "type": "socks5", "host": "p.example", "port": 1080, "over": jump }));
    // A script's request run from it (`bru.runRequest`) with a proxy of its own: over the route
    // again, not over the first request's proxy.
    let nested = request_connector(&c, &custom, RequestProxyPolicy::Apply, &scopes).unwrap();
    assert_eq!(desc(&nested)["over"], jump);
    assert!(Arc::ptr_eq(&request_connector(&c, &RequestProxy::Inherit, RequestProxyPolicy::Apply, &scopes).unwrap(), &c));
    // Untrusted: ignored, and said so; "no proxy" still holds.
    let base: Arc<dyn Connector> = route.clone();
    let c = request_connector(&base, &custom, RequestProxyPolicy::Untrusted, &scopes).unwrap();
    assert_eq!(desc(&c), json!({ "kind": "proxyIgnored", "over": jump }));
    assert_eq!(desc(&request_connector(&base, &RequestProxy::Direct, RequestProxyPolicy::Untrusted, &scopes).unwrap())["kind"], "noProxy");
    // `--noproxy`: nothing.
    assert!(Arc::ptr_eq(&request_connector(&base, &custom, RequestProxyPolicy::Off, &scopes).unwrap(), &base));
    // Over a direct route there is no `over`.
    let direct: Arc<dyn Connector> = Arc::new(crate::net::DirectConnector::default());
    assert_eq!(desc(&request_connector(&direct, &RequestProxy::Direct, RequestProxyPolicy::Apply, &scopes).unwrap()), json!({ "kind": "noProxy" }));
    // An undefined variable or a broken setting fails the request.
    let e = request_connector(&base, &RequestProxy::Custom(json!({ "hostname": "{{nope}}", "port": 1 })), RequestProxyPolicy::Apply, &scopes).err().unwrap();
    assert!(format!("{e:#}").contains("nope"));
    let e = request_connector(&base, &RequestProxy::Custom(json!({ "hostname": "h" })), RequestProxyPolicy::Apply, &scopes).err().unwrap();
    assert!(format!("{e:#}").contains("端口"), "{e:#}");
}

#[tokio::test]
async fn a_request_without_proxy_is_noted_on_its_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (c, _) = listener.accept().await.unwrap();
        echo(c).await;
    });
    let base: Arc<dyn Connector> = FakeRoute::new(port);
    let c = request_connector(&base, &RequestProxy::Direct, RequestProxyPolicy::Apply, &Scopes::default()).unwrap();
    let d = round_trip(&*c, "a.example", 80).await;
    assert_eq!(serde_json::from_str::<Value>(d.route.as_deref().unwrap()).unwrap()["kind"], "noProxy");
}

/// Answers every request with `ok`.
async fn http_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if c.read_exact(&mut b).await.is_err() {
                        return;
                    }
                    head.push(b[0]);
                }
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
            });
        }
    });
    port
}

/// An HTTP CONNECT proxy that sends every tunnel to `to` on this machine, noting the targets.
pub(crate) async fn connect_proxy(to: u16) -> (u16, Arc<Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let noted = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            let noted = Arc::clone(&noted);
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if c.read_exact(&mut b).await.is_err() {
                        return;
                    }
                    head.push(b[0]);
                }
                let line = String::from_utf8_lossy(&head).lines().next().unwrap_or("").to_string();
                noted.lock().unwrap().push(line.split_whitespace().nth(1).unwrap_or("").to_string());
                let mut up = TcpStream::connect(("127.0.0.1", to)).await.unwrap();
                c.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
            });
        }
    });
    (port, seen)
}

#[tokio::test]
async fn a_request_is_sent_through_its_own_proxy() {
    use crate::collection::{Collection, ItemKind};
    use crate::run::{item_context, run_http, RunInput, ScriptSetup};
    let server = http_server().await;
    let (proxy_port, seen) = connect_proxy(server).await;
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("c"), "T").unwrap();
    let rel = c.create_request("", "r", ItemKind::Http).unwrap();
    let mut s = c.settings();
    s.extra.insert(REQUEST_PROXIES.into(), json!({ rel.clone(): { "mode": "custom", "config": { "protocol": "http", "hostname": "127.0.0.1", "port": "{{proxyPort}}" } } }));
    c.save_settings(&s).unwrap();
    let mut scopes = Scopes::default();
    scopes.environment.insert("proxyPort".into(), json!(proxy_port.to_string()));
    let send = |url: String, policy: RequestProxyPolicy| {
        c.write(&rel, &json!({ "http": { "url": url } }), None).unwrap();
        let mut client = ClientConfig::new(Arc::new(crate::net::DirectConnector::default()));
        client.request_proxy = policy;
        let input = RunInput { ctx: item_context(&c, &rel, None).unwrap(), scopes: scopes.clone(), client, auth: Default::default(), script: ScriptSetup { path: rel.clone(), ..Default::default() } };
        run_http(input)
    };
    // Trusted: through the proxy, which resolves the name (unknown to this machine).
    let out = send(format!("http://api.internal:{server}/ping"), RequestProxyPolicy::Apply).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().clone(), [format!("api.internal:{server}")]);
    let route: Value = serde_json::from_str(&out.summary.timeline[0].route).unwrap();
    assert_eq!(route, json!({ "kind": "requestProxy", "type": "http", "host": "127.0.0.1", "port": proxy_port }));
    // Untrusted: straight to the server, and the timeline says the proxy was ignored.
    let out = send(format!("http://127.0.0.1:{server}/ping"), RequestProxyPolicy::Untrusted).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(serde_json::from_str::<Value>(&out.summary.timeline[0].route).unwrap()["kind"], "proxyIgnored");
}

#[tokio::test]
async fn settings_given_with_the_request_win_over_nexterm_json() {
    use crate::collection::{Collection, ItemKind, RequestSettings};
    use crate::run::{item_context, run_http, RunInput, ScriptSetup};
    let server = http_server().await;
    let (proxy_port, seen) = connect_proxy(server).await;
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("c"), "T").unwrap();
    // nexterm.json has "no proxy" for the path (a saved request there, say).
    let rel = c.create_request("", "r", ItemKind::Http).unwrap();
    c.write(&rel, &json!({ "http": { "url": format!("http://127.0.0.1:{server}/ping") } }), None).unwrap();
    let mut s = c.settings();
    s.extra.insert(REQUEST_PROXIES.into(), json!({ rel.clone(): { "mode": "direct" } }));
    c.save_settings(&s).unwrap();
    let send = |own: Option<RequestSettings>| {
        let mut client = ClientConfig::new(Arc::new(crate::net::DirectConnector::default()));
        client.request_proxy = RequestProxyPolicy::Apply;
        let script = ScriptSetup { path: rel.clone(), request_settings: own, ..Default::default() };
        run_http(RunInput { ctx: item_context(&c, &rel, None).unwrap(), scopes: Scopes::default(), client, auth: Default::default(), script })
    };
    let route_of = |out: &crate::run::RunOutput| serde_json::from_str::<Value>(&out.summary.timeline[0].route).unwrap();
    // None given: nexterm.json's.
    let out = send(None).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(route_of(&out)["kind"], "noProxy");
    assert!(seen.lock().unwrap().is_empty());
    // Given with the request (an unsaved request's own): those, not nexterm.json's.
    let own = RequestSettings { proxy: Some(json!({ "mode": "custom", "config": { "protocol": "http", "hostname": "127.0.0.1", "port": proxy_port } })), insecure_tls: None };
    let out = send(Some(own)).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().clone(), [format!("127.0.0.1:{server}")]);
    assert_eq!(route_of(&out), json!({ "kind": "requestProxy", "type": "http", "host": "127.0.0.1", "port": proxy_port }));
    // Given as inherit: neither its proxy nor nexterm.json's "no proxy".
    let out = send(Some(RequestSettings::default())).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(out.summary.timeline[0].route, crate::net::DirectConnector::default().describe());
}

#[tokio::test]
async fn a_pre_request_script_may_set_the_proxy_variables() {
    use crate::collection::{Collection, ItemKind};
    use crate::run::{item_context, run_http, RunInput, ScriptSetup};
    let server = http_server().await;
    let (proxy_port, seen) = connect_proxy(server).await;
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("c"), "T").unwrap();
    let rel = c.create_request("", "r", ItemKind::Http).unwrap();
    let script = format!("bru.setVar('proxyPort', '{proxy_port}')");
    c.write(&rel, &json!({ "http": { "url": format!("http://api.internal:{server}/") }, "runtime": { "scripts": [{ "type": "before-request", "code": script }] } }), None).unwrap();
    let mut s = c.settings();
    s.extra.insert(REQUEST_PROXIES.into(), json!({ rel.clone(): { "mode": "custom", "config": { "protocol": "http", "hostname": "127.0.0.1", "port": "{{proxyPort}}" } } }));
    c.save_settings(&s).unwrap();
    let mut client = ClientConfig::new(Arc::new(crate::net::DirectConnector::default()));
    client.request_proxy = RequestProxyPolicy::Apply;
    let input = |client| RunInput { ctx: item_context(&c, &rel, None).unwrap(), scopes: Scopes::default(), client, auth: Default::default(), script: ScriptSetup { enabled: true, path: rel.clone(), ..Default::default() } };
    let out = run_http(input(client)).await;
    assert_eq!(out.summary.status, Some(200), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().len(), 1);
    // Without scripts the variable stays undefined: the request is not sent.
    let mut client = ClientConfig::new(Arc::new(crate::net::DirectConnector::default()));
    client.request_proxy = RequestProxyPolicy::Apply;
    let mut no_scripts = input(client);
    no_scripts.script.enabled = false;
    let out = run_http(no_scripts).await;
    assert!(out.summary.error.as_deref().is_some_and(|e| e.contains("proxyPort")), "{:?}", out.summary.error);
    assert_eq!(seen.lock().unwrap().len(), 1);
}
