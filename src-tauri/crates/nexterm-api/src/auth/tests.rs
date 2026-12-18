//! End-to-end tests against an in-process server: Digest, the NTLM handshake on one connection,
//! and the OAuth 2 grants (token endpoint, authorization endpoint, protected resource).

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};

use super::*;
use crate::http::{execute, ClientConfig, HttpResponse, OutgoingRequest, RequestBody};
use crate::net::DirectConnector;

const NTLM_PASSWORD: &str = "Br!unoNtlm";
const CLIENT_ID: &str = "cid";
const CLIENT_SECRET: &str = "csecret";

/// code → (redirect_uri, PKCE challenge and method)
type Codes = HashMap<String, (String, Option<(String, String)>)>;

#[derive(Default)]
struct Server {
    counter: AtomicUsize,
    /// Access tokens the resource accepts.
    issued: Mutex<Vec<String>>,
    refresh_tokens: Mutex<Vec<String>>,
    codes: Mutex<Codes>,
    /// Bodies of token requests, in order.
    token_bodies: Mutex<Vec<String>>,
}

#[derive(Default)]
struct Conn {
    ntlm_challenge: Mutex<Option<[u8; 8]>>,
}

fn resp(status: u16, headers: &[(&str, String)], body: Value) -> Response<Full<Bytes>> {
    let mut b = Response::builder().status(status).header("content-type", "application/json");
    for (k, v) in headers {
        b = b.header(*k, v.as_str());
    }
    b.body(Full::new(Bytes::from(body.to_string()))).unwrap()
}

fn form(body: &[u8]) -> HashMap<String, String> {
    form_urlencoded::parse(body).into_owned().collect()
}

fn utf16(b: &[u8]) -> String {
    String::from_utf16_lossy(&b.chunks(2).map(|c| u16::from_le_bytes([c[0], *c.get(1).unwrap_or(&0)])).collect::<Vec<_>>())
}

fn ntlm(conn: &Conn, auth: Option<&str>) -> Response<Full<Bytes>> {
    let unauthorized = || resp(401, &[("www-authenticate", "NTLM".into())], json!({ "authenticated": false }));
    let Some(token) = auth.and_then(|a| a.strip_prefix("NTLM ")) else { return unauthorized() };
    let Ok(msg) = base64::engine::general_purpose::STANDARD.decode(token) else { return unauthorized() };
    if msg.len() < 12 || &msg[..8] != b"NTLMSSP\0" {
        return unauthorized();
    }
    match u32::from_le_bytes(msg[8..12].try_into().unwrap()) {
        1 => {
            let challenge = [1u8, 2, 3, 4, 5, 6, 7, 8];
            *conn.ntlm_challenge.lock().unwrap() = Some(challenge);
            let name: Vec<u8> = "TESTDOM".encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
            let mut info = Vec::new();
            info.extend_from_slice(&2u16.to_le_bytes());
            info.extend_from_slice(&(name.len() as u16).to_le_bytes());
            info.extend_from_slice(&name);
            info.extend_from_slice(&[0, 0, 0, 0]);
            let mut t2 = Vec::new();
            t2.extend_from_slice(b"NTLMSSP\0");
            t2.extend_from_slice(&2u32.to_le_bytes());
            t2.extend_from_slice(&(name.len() as u16).to_le_bytes());
            t2.extend_from_slice(&(name.len() as u16).to_le_bytes());
            t2.extend_from_slice(&48u32.to_le_bytes());
            let flags = ntlm::NEGOTIATE_UNICODE | ntlm::NEGOTIATE_NTLM | ntlm::NEGOTIATE_TARGET_INFO | ntlm::NEGOTIATE_EXTENDED_SESSIONSECURITY;
            t2.extend_from_slice(&flags.to_le_bytes());
            t2.extend_from_slice(&challenge);
            t2.extend_from_slice(&[0; 8]);
            t2.extend_from_slice(&(info.len() as u16).to_le_bytes());
            t2.extend_from_slice(&(info.len() as u16).to_le_bytes());
            t2.extend_from_slice(&((48 + name.len()) as u32).to_le_bytes());
            t2.extend_from_slice(&name);
            t2.extend_from_slice(&info);
            resp(401, &[("www-authenticate", format!("NTLM {}", base64::engine::general_purpose::STANDARD.encode(&t2)))], json!({}))
        }
        3 => {
            // Only the connection that negotiated holds the challenge.
            let Some(challenge) = conn.ntlm_challenge.lock().unwrap().take() else { return unauthorized() };
            let Some(f) = ntlm::parse_authenticate(&msg) else { return unauthorized() };
            let (user, domain) = (utf16(&f.user), utf16(&f.domain));
            let hash = ntlm::ntlmv2_hash(NTLM_PASSWORD, &user, &domain);
            if f.nt.len() < 16 || ntlm::hmac_md5(&hash, &[&challenge, &f.nt[16..]]) != f.nt[..16] {
                return unauthorized();
            }
            resp(200, &[], json!({ "authenticated": true, "user": user, "domain": domain }))
        }
        _ => unauthorized(),
    }
}

/// `target` is the request's path and query, which the answer's `uri` must name.
fn digest(path: &str, target: &str, method: &str, auth: Option<&str>) -> Response<Full<Bytes>> {
    let (challenge, password) = match path {
        "/digest/md5" => (r#"Digest realm="md5realm", nonce="nonce-md5", opaque="op1""#, "pw1"),
        _ => (r#"Digest realm="shareal", qop="auth-int,auth", nonce="nonce-sha", algorithm=SHA-256, opaque="op2""#, "pw2"),
    };
    let unauthorized = || resp(401, &[("www-authenticate", r#"Basic realm="other""#.into()), ("www-authenticate", challenge.into())], json!({}));
    let Some(a) = auth.filter(|a| a.starts_with("Digest ")) else { return unauthorized() };
    let parsed = challenge::parse(&[a.to_string()]);
    let p = |k: &str| parsed[0].param(k).unwrap_or("").to_string();
    let theirs = challenge::parse(&[challenge.to_string()]);
    let (algorithm, sess) = digest::Algorithm::parse(theirs[0].param("algorithm").unwrap_or("MD5")).unwrap();
    let qop = p("qop");
    let expected = digest::response(&digest::DigestInput {
        username: &p("username"),
        password,
        realm: theirs[0].param("realm").unwrap(),
        nonce: theirs[0].param("nonce").unwrap(),
        method,
        uri: &p("uri"),
        algorithm,
        sess,
        qop: if qop.is_empty() { None } else { Some(&qop) },
        nc: &p("nc"),
        cnonce: &p("cnonce"),
        body: b"",
    });
    if p("uri") != target || p("response") != expected || p("opaque") != theirs[0].param("opaque").unwrap() || p("username") != "digestuser" {
        return unauthorized();
    }
    resp(200, &[], json!({ "authenticated": true, "uri": p("uri") }))
}

fn token(srv: &Server, headers: &hyper::HeaderMap, body: &[u8]) -> Response<Full<Bytes>> {
    srv.token_bodies.lock().unwrap().push(String::from_utf8_lossy(body).into_owned());
    let f = form(body);
    let (mut id, mut secret) = (f.get("client_id").cloned(), f.get("client_secret").cloned());
    if let Some(basic) = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Basic ")) {
        let decoded = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(basic).unwrap()).unwrap();
        let (i, s) = decoded.split_once(':').unwrap();
        (id, secret) = (Some(i.to_string()), Some(s.to_string()));
    }
    if id.as_deref() != Some(CLIENT_ID) || secret.as_deref() != Some(CLIENT_SECRET) {
        return resp(401, &[], json!({ "error": "invalid_client", "error_description": "bad client credentials" }));
    }
    let n = srv.counter.fetch_add(1, Ordering::SeqCst);
    let issue = |prefix: &str, with_refresh: bool| {
        let at = format!("{prefix}-{n}");
        srv.issued.lock().unwrap().push(at.clone());
        let mut body = json!({ "access_token": at, "token_type": "Bearer", "expires_in": 3600 });
        if with_refresh {
            let rt = format!("rt-{n}");
            srv.refresh_tokens.lock().unwrap().push(rt.clone());
            body["refresh_token"] = json!(rt);
        }
        resp(200, &[], body)
    };
    match f.get("grant_type").map(String::as_str) {
        Some("client_credentials") => issue("cc", true),
        Some("password") if f.get("username").map(String::as_str) == Some("alice") && f.get("password").map(String::as_str) == Some("pw") => issue("pw", false),
        Some("authorization_code") => {
            let Some((redirect, pkce)) = srv.codes.lock().unwrap().remove(f.get("code").map(String::as_str).unwrap_or("")) else {
                return resp(400, &[], json!({ "error": "invalid_grant" }));
            };
            if f.get("redirect_uri") != Some(&redirect) {
                return resp(400, &[], json!({ "error": "invalid_grant", "error_description": "redirect_uri" }));
            }
            if let Some((challenge, method)) = pkce {
                let verifier = f.get("code_verifier").cloned().unwrap_or_default();
                let computed = if method == "S256" {
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()).as_ref())
                } else {
                    verifier
                };
                if computed != challenge {
                    return resp(400, &[], json!({ "error": "invalid_grant", "error_description": "pkce" }));
                }
            }
            issue("ac", true)
        }
        Some("refresh_token") => {
            let rt = f.get("refresh_token").cloned().unwrap_or_default();
            if !srv.refresh_tokens.lock().unwrap().contains(&rt) {
                return resp(400, &[], json!({ "error": "invalid_grant", "error_description": "unknown refresh token" }));
            }
            // No new refresh token: the client keeps the old one.
            issue("rf", false)
        }
        _ => resp(400, &[], json!({ "error": "unsupported_grant_type" })),
    }
}

fn authorize(srv: &Server, query: &str) -> Response<Full<Bytes>> {
    let q = form(query.as_bytes());
    let redirect = q.get("redirect_uri").cloned().unwrap_or_default();
    let state = q.get("state").cloned().unwrap_or_default();
    if q.get("client_id").map(String::as_str) != Some(CLIENT_ID) {
        return resp(302, &[("location", format!("{redirect}?error=unauthorized_client&state={state}"))], json!({}));
    }
    let n = srv.counter.fetch_add(1, Ordering::SeqCst);
    let location = match q.get("response_type").map(String::as_str) {
        Some("code") => {
            let code = format!("code-{n}");
            let pkce = q.get("code_challenge").map(|c| (c.clone(), q.get("code_challenge_method").cloned().unwrap_or_else(|| "plain".into())));
            srv.codes.lock().unwrap().insert(code.clone(), (redirect.clone(), pkce));
            format!("{redirect}?code={code}&state={state}")
        }
        _ => {
            let at = format!("imp-{n}");
            srv.issued.lock().unwrap().push(at.clone());
            format!("{redirect}#access_token={at}&token_type=Bearer&expires_in=120&state={state}")
        }
    };
    resp(302, &[("location", location)], json!({}))
}

async fn handle(srv: Arc<Server>, conn: Arc<Conn>, req: Request<hyper::body::Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let target = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default();
    let method = req.method().to_string();
    let headers = req.headers().clone();
    let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string);
    Ok(match path.as_str() {
        "/ntlm" => ntlm(&conn, auth.as_deref()),
        // Authenticated, then sent elsewhere on the same origin.
        "/ntlm/start" => match ntlm(&conn, auth.as_deref()) {
            r if r.status() == 200 => resp(302, &[("location", "/ntlm".into())], json!({})),
            r => r,
        },
        "/digest/md5" | "/digest/sha256" => digest(&path, &target, &method, auth.as_deref()),
        "/digest/redirect" => match digest("/digest/md5", &target, &method, auth.as_deref()) {
            r if r.status() == 200 => resp(302, &[("location", "/digest/md5".into())], json!({})),
            r => r,
        },
        "/oauth2/token" => token(&srv, &headers, &body),
        "/oauth2/authorize" => authorize(&srv, &query),
        "/resource" => {
            let from_query = form(query.as_bytes()).get("access_token").cloned();
            let t = auth.as_deref().and_then(|a| a.strip_prefix("Bearer ")).map(str::to_string).or(from_query);
            match t {
                Some(t) if srv.issued.lock().unwrap().contains(&t) => resp(200, &[], json!({ "ok": true, "token": t })),
                _ => resp(401, &[], json!({ "ok": false })),
            }
        }
        "/echo" => resp(200, &[], json!({ "authorization": auth, "query": query })),
        _ => resp(404, &[], json!({})),
    })
}

async fn server() -> (SocketAddr, Arc<Server>) {
    let srv = Arc::new(Server::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let s = Arc::clone(&srv);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { break };
            let conn = Arc::new(Conn::default());
            let s = Arc::clone(&s);
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req| handle(Arc::clone(&s), Arc::clone(&conn), req));
                let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new()).serve_connection(TokioIo::new(stream), svc).await;
            });
        }
    });
    (addr, srv)
}

fn client() -> ClientConfig {
    let mut c = ClientConfig::new(Arc::new(DirectConnector::default()));
    c.http_version = "1.1".into();
    c
}

fn get(url: String) -> OutgoingRequest {
    OutgoingRequest { method: "GET".into(), url, headers: vec![], body: RequestBody::Empty }
}

fn json_of(r: &HttpResponse) -> Value {
    serde_json::from_slice(r.bytes().unwrap()).unwrap()
}

/// Follows the authorization endpoint's redirect instead of opening a browser.
struct FakeBrowser {
    tamper_state: bool,
    calls: AtomicUsize,
}

impl FakeBrowser {
    fn new() -> Self {
        Self { tamper_state: false, calls: AtomicUsize::new(0) }
    }
}

impl OAuth2Interactive for FakeBrowser {
    fn authorize<'a>(&'a self, authorization_url: &'a str, callback_url: &'a str) -> BoxFuture<'a, anyhow::Result<String>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let mut c = client();
            c.follow_redirects = false;
            let r = execute(&c, get(authorization_url.to_string()), None).await?;
            let location = r.header("location").unwrap().to_string();
            assert!(location.starts_with(callback_url), "{location}");
            Ok(if self.tamper_state { location.replace("state=", "state=forged") } else { location })
        })
    }

    fn default_callback_url(&self) -> Option<String> {
        Some("http://127.0.0.1:1/callback".into())
    }
}

async fn send(auth: &Value, url: String, cx: &AuthContext<'_>) -> anyhow::Result<(HttpResponse, Applied)> {
    let mut req = get(url);
    let mut applied = apply_detailed(auth, &mut req, cx).await?;
    let r = execute(cx.client, req, applied.challenge.take()).await?;
    Ok((r, applied))
}

#[tokio::test]
async fn digest_end_to_end() {
    let (addr, _) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let auth = json!({ "type": "digest", "username": "digestuser", "password": "pw1" });
    let (r, _) = send(&auth, format!("http://{addr}/digest/md5?x=1&y=2"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(json_of(&r)["uri"], "/digest/md5?x=1&y=2");
    assert_eq!(r.exchanges.len(), 2);
    assert_eq!(r.exchanges[0].followed_by.as_deref(), Some("auth"));

    // SHA-256 with qop, offered after a Basic challenge.
    let auth = json!({ "type": "digest", "username": "digestuser", "password": "pw2" });
    let (r, _) = send(&auth, format!("http://{addr}/digest/sha256"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    let sent = r.exchanges[1].request_headers.iter().find(|(k, _)| k == "Authorization").unwrap().1.clone();
    assert!(sent.contains("algorithm=SHA-256") && sent.contains("qop=auth,") && sent.contains("nc=00000001"), "{sent}");

    // A redirect to another protected URL is answered again.
    let (r, _) = send(&json!({ "type": "digest", "username": "digestuser", "password": "pw1" }), format!("http://{addr}/digest/redirect"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(json_of(&r)["uri"], "/digest/md5");
    let statuses: Vec<u16> = r.exchanges.iter().map(|e| e.status).collect();
    assert_eq!(statuses, [401, 302, 401, 200]);

    // Wrong password: one answer, then the 401 comes back.
    let auth = json!({ "type": "digest", "username": "digestuser", "password": "nope" });
    let (r, _) = send(&auth, format!("http://{addr}/digest/md5"), &cx).await.unwrap();
    assert_eq!(r.status, 401);
    assert_eq!(r.exchanges.len(), 2);
}

#[tokio::test]
async fn ntlm_handshake_on_one_connection() {
    let (addr, _) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let auth = json!({ "type": "ntlm", "username": "ntlmtest", "password": NTLM_PASSWORD, "domain": "" });
    assert_eq!(required_http_version(&auth), Some("1.1"));
    let (r, _) = send(&auth, format!("http://{addr}/ntlm"), &cx).await.unwrap();
    assert_eq!(r.status, 200, "{:?}", r.exchanges.iter().map(|e| e.status).collect::<Vec<_>>());
    let j = json_of(&r);
    assert_eq!(j["user"], "ntlmtest");
    assert_eq!(j["domain"], "");
    assert_eq!(r.exchanges.len(), 2);
    assert!(r.exchanges[1].reused_connection);
    assert!(r.exchanges[0].request_headers.iter().any(|(k, v)| k == "Authorization" && v.starts_with("NTLM TlRMTVNTUAAB")));

    // DOMAIN\user.
    let auth = json!({ "type": "ntlm", "username": "CORP\\bob", "password": NTLM_PASSWORD });
    let (r, _) = send(&auth, format!("http://{addr}/ntlm"), &cx).await.unwrap();
    assert_eq!((json_of(&r)["user"].clone(), json_of(&r)["domain"].clone()), (json!("bob"), json!("CORP")));

    let auth = json!({ "type": "ntlm", "username": "ntlmtest", "password": "wrong" });
    let (r, _) = send(&auth, format!("http://{addr}/ntlm"), &cx).await.unwrap();
    assert_eq!(r.status, 401);
    assert_eq!(r.exchanges.len(), 2);

    // A redirect after authenticating: negotiate again for the new URL.
    let auth = json!({ "type": "ntlm", "username": "ntlmtest", "password": NTLM_PASSWORD });
    let (r, _) = send(&auth, format!("http://{addr}/ntlm/start"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    let statuses: Vec<u16> = r.exchanges.iter().map(|e| e.status).collect();
    assert_eq!(statuses, [401, 302, 401, 401, 200]);
}

#[tokio::test]
async fn ntlm_windows_logon_needs_permission() {
    // No user name and no password: the Windows logon, which the client must allow (trusted
    // collections only).
    let mut c = client();
    let store = MemoryOAuth2Store::default();
    let auth = json!({ "type": "ntlm", "username": "", "password": "", "domain": "" });
    let mut req = get("http://intranet.test/".into());
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let e = apply(&auth, &mut req, &cx).await.err().expect("refused");
    assert!(e.to_string().contains("受信任"), "{e}");
    // A password with no user name is not the Windows logon.
    let with_password = json!({ "type": "ntlm", "username": "", "password": "pw" });
    assert!(apply(&with_password, &mut req, &cx).await.unwrap().is_some());
    c.windows_logon = true;
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let r = apply(&auth, &mut req, &cx).await;
    if cfg!(windows) {
        // SSPI made the negotiate message up front.
        let mut ch = r.expect("SSPI credentials of the logged-on user").expect("a challenge handler");
        let (name, value) = ch.initial(&req).unwrap();
        assert_eq!(name, "Authorization");
        assert!(value.starts_with("NTLM TlRMTVNTUAAB"), "{value}");
    } else {
        assert!(r.is_err());
    }
}

fn oauth(addr: SocketAddr, flow: &str, extra: Value) -> Value {
    let mut a = json!({
        "type": "oauth2", "flow": flow,
        "accessTokenUrl": format!("http://{addr}/oauth2/token"),
        "authorizationUrl": format!("http://{addr}/oauth2/authorize"),
        "credentials": { "clientId": CLIENT_ID, "clientSecret": CLIENT_SECRET, "placement": "body" },
        "tokenConfig": { "id": "main", "placement": { "header": "Bearer" } },
    });
    for (k, v) in extra.as_object().unwrap() {
        a[k] = v.clone();
    }
    a
}

#[tokio::test]
async fn oauth2_client_credentials_cache_and_variables() {
    let (addr, srv) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let auth = oauth(addr, "client_credentials", json!({ "scope": "read write" }));
    let (r, applied) = send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(json_of(&r)["token"], "cc-0");
    assert_eq!(applied.exchanges.len(), 1);
    assert_eq!(applied.oauth2.as_ref().unwrap().credentials_id, "main");
    assert_eq!(srv.token_bodies.lock().unwrap()[0], "grant_type=client_credentials&client_id=cid&client_secret=csecret&scope=read%20write");
    // Cached: no second token request.
    let (r, applied) = send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["token"], "cc-0");
    assert!(applied.exchanges.is_empty());
    assert_eq!(srv.token_bodies.lock().unwrap().len(), 1);
    let vars = oauth2_variables(&store);
    assert_eq!(vars["$oauth2.main.access_token"], "cc-0");
    assert_eq!(vars["$oauth2.main.refresh_token"], "rt-0");
    assert!(vars["$oauth2.main.created_at"].is_i64());
    // Fetch again on demand, then clear.
    let fetched = oauth2_fetch_token(&auth, &cx).await.unwrap();
    assert_eq!(fetched.credentials.unwrap().credentials["access_token"], "cc-1");
    oauth2_clear(&auth, &store).unwrap();
    assert!(oauth2_variables(&store).is_empty());
}

#[tokio::test]
async fn oauth2_password_basic_header_query_token() {
    let (addr, srv) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let auth = oauth(
        addr,
        "resource_owner_password_credentials",
        json!({
            "resourceOwner": { "username": "alice", "password": "pw" },
            "credentials": { "clientId": CLIENT_ID, "clientSecret": CLIENT_SECRET, "placement": "basic_auth_header" },
            "tokenConfig": { "id": "pw", "placement": { "query": "access_token" } },
            "additionalParameters": { "accessTokenRequest": [{ "name": "audience", "value": "api", "placement": "body" }, { "name": "tenant", "value": "t1", "placement": "query" }] }
        }),
    );
    let (r, applied) = send(&auth, format!("http://{addr}/resource?a=1"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(json_of(&r)["token"], "pw-0");
    assert_eq!(r.url, format!("http://{addr}/resource?a=1&access_token=pw-0"));
    assert_eq!(srv.token_bodies.lock().unwrap()[0], "grant_type=password&username=alice&password=pw&audience=api");
    let ex = &applied.exchanges[0];
    assert!(ex.url.ends_with("/oauth2/token?tenant=t1"));
    assert!(ex.request_headers.iter().any(|(k, v)| k == "Authorization" && v.starts_with("Basic ")));

    // A bad secret is an error with the server's description.
    let bad = oauth(addr, "client_credentials", json!({ "credentials": { "clientId": CLIENT_ID, "clientSecret": "x" }, "tokenConfig": { "id": "bad" } }));
    let err = send(&bad, format!("http://{addr}/resource"), &cx).await.unwrap_err().to_string();
    assert!(err.contains("HTTP 401") && err.contains("invalid_client") && err.contains("bad client credentials"), "{err}");

    // Without autoFetchToken and nothing cached, the request goes without a token.
    let lazy = oauth(addr, "client_credentials", json!({ "tokenConfig": { "id": "lazy" }, "settings": { "autoFetchToken": false } }));
    let (r, applied) = send(&lazy, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(r.status, 401);
    assert!(applied.oauth2.is_none());
}

#[tokio::test]
async fn oauth2_refresh() {
    let (addr, srv) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    srv.refresh_tokens.lock().unwrap().push("rt-known".into());
    let url = format!("http://{addr}/oauth2/token");
    let expired = json!({ "access_token": "old", "refresh_token": "rt-known", "expires_in": 1, "created_at": 0 });
    store.put(&url, "main", expired.clone());
    let auth = oauth(addr, "client_credentials", json!({ "settings": { "autoRefreshToken": true } }));
    let (r, applied) = send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["token"], "rf-0");
    assert_eq!(srv.token_bodies.lock().unwrap()[0], "grant_type=refresh_token&refresh_token=rt-known&client_id=cid&client_secret=csecret");
    let stored = store.get(&url, "main").unwrap();
    assert_eq!(stored["refresh_token"], "rt-known");
    assert_eq!(applied.oauth2.unwrap().credentials["access_token"], "rf-0");

    // An unknown refresh token: fall back to a new token (autoFetchToken defaults to on).
    store.put(&url, "main", json!({ "access_token": "old", "refresh_token": "rt-unknown", "expires_in": 1, "created_at": 0 }));
    let (r, applied) = send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert!(json_of(&r)["token"].as_str().unwrap().starts_with("cc-"));
    assert_eq!(applied.exchanges.len(), 2);
    // Same, with autoFetchToken off: the expired token is used as is.
    store.put(&url, "main", json!({ "access_token": "old", "refresh_token": "rt-unknown", "expires_in": 1, "created_at": 0 }));
    let no_fetch = oauth(addr, "client_credentials", json!({ "settings": { "autoRefreshToken": true, "autoFetchToken": false } }));
    let (r, _) = send(&no_fetch, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(r.status, 401);
    assert_eq!(r.exchanges.last().unwrap().request_headers.iter().find(|(k, _)| k == "Authorization").unwrap().1, "Bearer old");
    // Explicit refresh.
    store.put(&url, "main", json!({ "access_token": "x", "refresh_token": "rt-known" }));
    let refreshed = oauth2_refresh_token(&auth, &cx).await.unwrap();
    assert!(refreshed.credentials.unwrap().credentials["access_token"].as_str().unwrap().starts_with("rf-"));
}

#[tokio::test]
async fn oauth2_authorization_code_and_implicit() {
    let (addr, srv) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let browser = FakeBrowser::new();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: Some(&browser), collection_dir: None };
    for (i, pkce) in [json!({}), json!({ "method": "plain" }), json!({ "disabled": true })].into_iter().enumerate() {
        let auth = oauth(
            addr,
            "authorization_code",
            json!({ "pkce": pkce, "callbackUrl": "http://127.0.0.1:7777/cb", "tokenConfig": { "id": format!("code{i}") }, "scope": "openid" }),
        );
        let (r, _) = send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
        assert_eq!(r.status, 200, "pkce {i}");
        assert!(json_of(&r)["token"].as_str().unwrap().starts_with("ac-"));
        let body = srv.token_bodies.lock().unwrap().last().unwrap().clone();
        assert!(body.starts_with("grant_type=authorization_code&code=code-"), "{body}");
        assert!(body.contains("&redirect_uri=http%3A%2F%2F127.0.0.1%3A7777%2Fcb&client_id=cid&client_secret=csecret"), "{body}");
        assert_eq!(body.contains("code_verifier="), i < 2);
    }
    assert_eq!(browser.calls.load(Ordering::SeqCst), 3);
    // Cached afterwards: no browser.
    let auth = oauth(addr, "authorization_code", json!({ "pkce": {}, "callbackUrl": "http://127.0.0.1:7777/cb", "tokenConfig": { "id": "code0" } }));
    send(&auth, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(browser.calls.load(Ordering::SeqCst), 3);

    // Implicit, with the app's default callback URL.
    let implicit = json!({
        "type": "oauth2", "flow": "implicit", "authorizationUrl": format!("http://{addr}/oauth2/authorize"),
        "credentials": { "clientId": CLIENT_ID }, "state": "  my-state  "
    });
    let (r, applied) = send(&implicit, format!("http://{addr}/resource"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    let creds = applied.oauth2.unwrap();
    assert_eq!(creds.url, format!("http://{addr}/oauth2/authorize"));
    assert_eq!(creds.credentials_id, "credentials");
    assert_eq!(creds.credentials["state"], "my-state");
    assert_eq!(creds.credentials["expires_in"], 120);

    // A forged state is refused; no browser at all is an error too.
    let forged = FakeBrowser { tamper_state: true, calls: AtomicUsize::new(0) };
    let cx2 = AuthContext { client: &c, oauth2: &store, interactive: Some(&forged), collection_dir: None };
    let auth = oauth(addr, "authorization_code", json!({ "callbackUrl": "http://127.0.0.1:7777/cb", "tokenConfig": { "id": "forged" } }));
    assert!(send(&auth, format!("http://{addr}/resource"), &cx2).await.unwrap_err().to_string().contains("state"));
    let cx3 = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    assert!(send(&auth, format!("http://{addr}/resource"), &cx3).await.unwrap_err().to_string().contains("浏览器"));
    // An error from the authorization server.
    let wrong_client = json!({
        "type": "oauth2", "flow": "implicit", "authorizationUrl": format!("http://{addr}/oauth2/authorize"),
        "credentials": { "clientId": "someone-else" }, "tokenConfig": { "id": "wrong" }
    });
    assert!(send(&wrong_client, format!("http://{addr}/resource"), &cx).await.unwrap_err().to_string().contains("unauthorized_client"));
}

#[tokio::test]
async fn simple_types_and_unknown() {
    let (addr, _) = server().await;
    let c = client();
    let store = MemoryOAuth2Store::default();
    let cx = AuthContext { client: &c, oauth2: &store, interactive: None, collection_dir: None };
    let (r, _) = send(&json!({ "type": "bearer", "token": "T" }), format!("http://{addr}/echo"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["authorization"], "Bearer T");
    let (r, _) = send(&json!({ "type": "apikey", "key": "k", "value": "v w", "placement": "query" }), format!("http://{addr}/echo"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["query"], "k=v+w");
    let (r, _) = send(&json!({ "type": "basic", "username": "u", "password": "p" }), format!("http://{addr}/echo"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["authorization"], "Basic dTpw");
    let (r, _) = send(&Value::Null, format!("http://{addr}/echo"), &cx).await.unwrap();
    assert_eq!(json_of(&r)["authorization"], Value::Null);
    let (r, _) = send(&json!("inherit"), format!("http://{addr}/echo"), &cx).await.unwrap();
    assert_eq!(r.status, 200);
    let err = send(&json!({ "type": "hawk" }), format!("http://{addr}/echo"), &cx).await.unwrap_err().to_string();
    assert_eq!(err, "不支持的认证方式：hawk");
    assert!(send(&json!({ "username": "x" }), format!("http://{addr}/echo"), &cx).await.is_err());
}
