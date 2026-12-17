//! End-to-end tests against an in-process server (HTTP/1.1 and h2c).

use std::convert::Infallible;
use std::io::Write;
use std::net::SocketAddr;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};

use super::*;
use crate::net::DirectConnector;

async fn handle(req: Request<hyper::body::Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let method = req.method().to_string();
    let version = format!("{:?}", req.version());
    let headers: serde_json::Map<String, Value> =
        req.headers().iter().map(|(k, v)| (k.as_str().to_string(), Value::String(v.to_str().unwrap_or("").to_string()))).collect();
    let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
    let json_resp = |status: u16, v: Value| {
        Response::builder().status(status).header("content-type", "application/json").body(Full::new(Bytes::from(v.to_string()))).unwrap()
    };
    let param = |name: &str| query.split('&').find_map(|kv| kv.strip_prefix(&format!("{name}="))).map(str::to_string);
    Ok(match path.as_str() {
        "/echo" => json_resp(200, json!({ "method": method, "query": query, "version": version, "headers": headers, "body": String::from_utf8_lossy(&body) })),
        "/redirect" => {
            let code: u16 = param("code").and_then(|c| c.parse().ok()).unwrap_or(302);
            let to = param("to").unwrap_or_else(|| "/echo".into());
            Response::builder().status(code).header("location", to.replace("%2F", "/")).body(Full::new(Bytes::new())).unwrap()
        }
        "/loop" => Response::builder().status(302).header("location", "/loop").body(Full::new(Bytes::new())).unwrap(),
        "/gzip" => {
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            gz.write_all(&b"compressed body ".repeat(100)).unwrap();
            Response::builder().header("content-encoding", "gzip").body(Full::new(Bytes::from(gz.finish().unwrap()))).unwrap()
        }
        "/cookie/set" => Response::builder().header("set-cookie", "sid=abc; Path=/").header("set-cookie", "other=1; Path=/cookie").body(Full::new(Bytes::new())).unwrap(),
        "/big" => Response::builder().body(Full::new(Bytes::from(vec![b'x'; 200_000]))).unwrap(),
        "/slow" => {
            tokio::time::sleep(Duration::from_secs(3)).await;
            Response::new(Full::new(Bytes::new()))
        }
        "/status" => Response::builder().status(418).body(Full::new(Bytes::from_static(b"teapot"))).unwrap(),
        _ => Response::builder().status(404).body(Full::new(Bytes::new())).unwrap(),
    })
}

async fn server() -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { break };
            tokio::spawn(async move {
                let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
                    .serve_connection(TokioIo::new(stream), hyper::service::service_fn(handle))
                    .await;
            });
        }
    });
    addr
}

fn cfg() -> ClientConfig {
    ClientConfig::new(Arc::new(DirectConnector::default()))
}

fn get(url: String) -> OutgoingRequest {
    OutgoingRequest { method: "GET".into(), url, headers: vec![], body: RequestBody::Empty }
}

fn json_of(r: &HttpResponse) -> Value {
    serde_json::from_slice(r.bytes().unwrap()).unwrap()
}

#[tokio::test]
async fn echo_with_body_and_timeline() {
    let addr = server().await;
    let req = OutgoingRequest {
        method: "POST".into(),
        url: format!("http://{addr}/echo?a=1"),
        headers: vec![("Content-Type".into(), "application/json".into()), ("X-Custom".into(), "v".into())],
        body: RequestBody::Bytes(Bytes::from_static(b"{\"x\":1}")),
    };
    let r = execute(&cfg(), req, None).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(r.status_text, "OK");
    let j = json_of(&r);
    assert_eq!(j["method"], "POST");
    assert_eq!(j["query"], "a=1");
    assert_eq!(j["body"], "{\"x\":1}");
    assert_eq!(j["headers"]["x-custom"], "v");
    assert_eq!(j["headers"]["host"], format!("{addr}"));
    assert_eq!(j["headers"]["content-length"], "7");
    assert!(j["headers"]["user-agent"].as_str().unwrap().starts_with("Nexterm/"));
    assert_eq!(r.exchanges.len(), 1);
    let ex = &r.exchanges[0];
    assert_eq!(ex.http_version, "HTTP/1.1");
    assert!(ex.timings.connect_ms.is_some());
    assert!(ex.timings.dns_ms.is_some());
    assert!(ex.request_headers.iter().any(|(k, _)| k == "Host"));
}

#[tokio::test]
async fn h2c_prior_knowledge() {
    let addr = server().await;
    let mut c = cfg();
    c.http_version = "2".into();
    let r = execute(&c, get(format!("http://{addr}/echo")), None).await.unwrap();
    assert_eq!(r.http_version, "HTTP/2");
    assert_eq!(json_of(&r)["version"], "HTTP/2.0");
}

#[tokio::test]
async fn redirects() {
    let addr = server().await;
    let mut req = get(format!("http://{addr}/redirect?code=303&to=%2Fecho"));
    req.method = "POST".into();
    req.body = RequestBody::Bytes(Bytes::from_static(b"data"));
    req.headers.push(("Content-Type".into(), "text/plain".into()));
    let r = execute(&cfg(), req.clone(), None).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(r.exchanges.len(), 2);
    assert_eq!(r.exchanges[0].followed_by.as_deref(), Some("redirect"));
    assert!(r.exchanges[1].reused_connection);
    let j = json_of(&r);
    assert_eq!(j["method"], "GET");
    assert_eq!(j["body"], "");
    // 307 keeps the method and body.
    let mut req307 = req.clone();
    req307.url = format!("http://{addr}/redirect?code=307&to=%2Fecho");
    let j = json_of(&execute(&cfg(), req307, None).await.unwrap());
    assert_eq!(j["method"], "POST");
    assert_eq!(j["body"], "data");
    // Not following.
    let mut c = cfg();
    c.follow_redirects = false;
    assert_eq!(execute(&c, req.clone(), None).await.unwrap().status, 303);
    // Too many.
    let err = execute(&cfg(), get(format!("http://{addr}/loop")), None).await.unwrap_err();
    assert!(err.to_string().contains("重定向"));
}

#[tokio::test]
async fn gzip_and_cookies() {
    let addr = server().await;
    let r = execute(&cfg(), get(format!("http://{addr}/gzip")), None).await.unwrap();
    assert_eq!(r.bytes().unwrap(), b"compressed body ".repeat(100).as_slice());
    assert!(r.wire_size < r.body_size);
    let mut c = cfg();
    let jar = Arc::new(Mutex::new(CookieJar::default()));
    c.cookies = Some(Arc::clone(&jar));
    execute(&c, get(format!("http://{addr}/cookie/set")), None).await.unwrap();
    let j = json_of(&execute(&c, get(format!("http://{addr}/echo")), None).await.unwrap());
    assert_eq!(j["headers"]["cookie"], "sid=abc");
    assert_eq!(jar.lock().unwrap().cookies.len(), 2);
}

#[tokio::test]
async fn spill_cancel_timeout() {
    let addr = server().await;
    let dir = tempfile::tempdir().unwrap();
    let mut c = cfg();
    c.max_memory_body = 1000;
    c.spill_dir = Some(dir.path().to_path_buf());
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let s2 = Arc::clone(&seen);
    c.on_chunk = Some(Arc::new(move |b: &[u8]| {
        s2.fetch_add(b.len(), std::sync::atomic::Ordering::SeqCst);
    }));
    let r = execute(&c, get(format!("http://{addr}/big")), None).await.unwrap();
    match &r.body {
        ResponseBody::File { path, size } => {
            assert_eq!(*size, 200_000);
            assert_eq!(std::fs::metadata(path).unwrap().len(), 200_000);
        }
        _ => panic!("not spilled"),
    }
    assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 200_000);
    let mut c = cfg();
    c.timeout = Some(Duration::from_millis(200));
    assert!(execute(&c, get(format!("http://{addr}/slow")), None).await.unwrap_err().to_string().starts_with("timeout:"));
    let c = cfg();
    let token = c.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        token.cancel();
    });
    assert!(execute(&c, get(format!("http://{addr}/slow")), None).await.unwrap_err().to_string().starts_with("cancelled:"));
}

#[tokio::test]
async fn omit_and_errors() {
    let addr = server().await;
    let mut c = cfg();
    c.omit_headers = vec!["user-agent".into()];
    let j = json_of(&execute(&c, get(format!("http://{addr}/echo")), None).await.unwrap());
    assert!(j["headers"].get("user-agent").is_none());
    let r = execute(&cfg(), get(format!("http://{addr}/status")), None).await.unwrap();
    assert_eq!((r.status, r.status_text.as_str()), (418, "I'm a teapot"));
    assert!(execute(&cfg(), get("http://127.0.0.1:1/".into()), None).await.is_err());
    assert!(execute(&cfg(), get("ftp://x/".into()), None).await.is_err());
}

/// Counts the connections it opens.
struct Counting {
    inner: DirectConnector,
    dials: std::sync::atomic::AtomicUsize,
}

impl crate::net::Connector for Counting {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> futures_util::future::BoxFuture<'a, anyhow::Result<crate::net::Dialed>> {
        self.dials.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.dial(host, port)
    }

    fn describe(&self) -> String {
        "直连".into()
    }
}

#[tokio::test]
async fn connections_are_reused_only_with_a_pool() {
    use std::sync::atomic::Ordering;
    let addr = server().await;
    let counting = Arc::new(Counting { inner: DirectConnector::default(), dials: Default::default() });
    let plain = ClientConfig::new(counting.clone());
    for _ in 0..2 {
        let r = execute(&plain, get(format!("http://{addr}/echo")), None).await.unwrap();
        assert!(!r.exchanges[0].reused_connection);
    }
    assert_eq!(counting.dials.load(Ordering::SeqCst), 2);

    let pool = Arc::new(ConnPool::new());
    let mut pooled = ClientConfig::new(counting.clone());
    pooled.pool = Some(Arc::clone(&pool));
    let first = execute(&pooled, get(format!("http://{addr}/echo")), None).await.unwrap();
    assert!(!first.exchanges[0].reused_connection);
    assert_eq!(pool.idle_count(), 1);
    // A redirect chain and a second request ride on the same connection.
    let second = execute(&pooled, get(format!("http://{addr}/redirect?to=/echo")), None).await.unwrap();
    assert_eq!(second.status, 200);
    assert!(second.exchanges.iter().all(|e| e.reused_connection));
    assert!(second.exchanges[0].timings.connect_ms.is_none());
    assert_eq!(counting.dials.load(Ordering::SeqCst), 3);
    // Other TLS settings never share a connection.
    let mut insecure = ClientConfig::new(counting.clone());
    insecure.pool = Some(Arc::clone(&pool));
    insecure.insecure = true;
    let r = execute(&insecure, get(format!("http://{addr}/echo")), None).await.unwrap();
    assert!(!r.exchanges[0].reused_connection);
    assert_eq!(counting.dials.load(Ordering::SeqCst), 4);
    assert_eq!(pool.idle_count(), 2);
    // A connection the server closed is replaced.
    pool.clear();
    assert_eq!(pool.idle_count(), 0);
    let r = execute(&pooled, get(format!("http://{addr}/echo")), None).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(counting.dials.load(Ordering::SeqCst), 5);
}
/// A server that answers one request with `response` and reports the head it got.
async fn raw_server(response: &'static [u8]) -> (SocketAddr, tokio::sync::oneshot::Receiver<Vec<u8>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = s.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            got.extend_from_slice(&buf[..n]);
        }
        let end = got.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let len: usize = String::from_utf8_lossy(&got[..end])
            .lines()
            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
            .unwrap_or(0);
        while got.len() < end + len {
            let n = s.read(&mut buf).await.unwrap();
            got.extend_from_slice(&buf[..n]);
        }
        s.write_all(response).await.unwrap();
        s.shutdown().await.ok();
        let _ = tx.send(got[..end].to_vec());
    });
    (addr, rx)
}

#[tokio::test]
async fn wire_sizes_of_http1() {
    const HEAD: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Note:  spaced \r\nContent-Length: 5\r\n\r\n";
    const RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Note:  spaced \r\nContent-Length: 5\r\n\r\nhello";
    let (addr, head) = raw_server(RESPONSE).await;
    let req = OutgoingRequest {
        method: "POST".into(),
        url: format!("http://{addr}/upload?x=1"),
        headers: vec![("X-Custom".into(), "value".into())],
        body: RequestBody::Bytes(Bytes::from_static(b"0123456789")),
    };
    let before = super::now_ms();
    let r = execute(&cfg(), req, None).await.unwrap();
    let sent_head = head.await.unwrap();
    let ex = &r.exchanges[0];
    assert_eq!(ex.request_header_bytes, Some(sent_head.len() as u64));
    assert_eq!(ex.response_header_bytes, Some(HEAD.len() as u64));
    assert_eq!(ex.sent_bytes, Some(sent_head.len() as u64 + 10));
    assert_eq!(ex.received_bytes, Some(RESPONSE.len() as u64));
    assert_eq!(ex.response_body_bytes, Some(5));
    assert!(ex.started_at >= before && r.started_at >= before);
    assert!(ex.start_ms < 100.0, "{}", ex.start_ms);
    // The hop's total covers its connection too.
    let t = &ex.timings;
    let phases = t.dns_ms.unwrap() + t.connect_ms.unwrap() + t.send_ms + t.wait_ms + t.download_ms;
    assert!(t.total_ms + 0.01 >= phases, "{t:?}");
    assert!(r.total_ms + 0.01 >= t.total_ms);
}

#[tokio::test]
async fn wire_sizes_of_chunked_and_informational_responses() {
    const FINAL_HEAD: &[u8] = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
    const RESPONSE: &[u8] = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n";
    let (addr, _) = raw_server(RESPONSE).await;
    let r = execute(&cfg(), get(format!("http://{addr}/")), None).await.unwrap();
    assert_eq!(r.bytes().unwrap(), b"abcde");
    let ex = &r.exchanges[0];
    assert_eq!(ex.response_header_bytes, Some(FINAL_HEAD.len() as u64));
    assert_eq!(ex.response_body_bytes, Some(5));
    assert_eq!(ex.received_bytes, Some(RESPONSE.len() as u64));
}

#[tokio::test]
async fn wire_sizes_of_http2_and_hops() {
    let addr = server().await;
    let mut c = cfg();
    c.http_version = "2".into();
    let r = execute(&c, get(format!("http://{addr}/gzip")), None).await.unwrap();
    let ex = &r.exchanges[0];
    assert_eq!(ex.http_version, "HTTP/2");
    // HEADERS frames: a 9 byte frame header and an HPACK block.
    assert!(ex.request_header_bytes.is_some_and(|n| n > 9), "{ex:?}");
    assert!(ex.response_header_bytes.is_some_and(|n| n > 9), "{ex:?}");
    assert_eq!(ex.response_body_bytes, Some(r.wire_size));
    assert!(r.wire_size < r.body_size);
    // The connection preface, settings and frames are all counted.
    assert!(ex.sent_bytes.unwrap() > 24 + ex.request_header_bytes.unwrap());
    assert!(ex.received_bytes.unwrap() > r.wire_size + ex.response_header_bytes.unwrap());

    // A redirect: both hops measured, the second after the first on the request's clock.
    let r = execute(&cfg(), get(format!("http://{addr}/redirect?to=/echo")), None).await.unwrap();
    let (first, second) = (&r.exchanges[0], &r.exchanges[1]);
    assert!(first.response_header_bytes.is_some() && second.response_header_bytes.is_some());
    assert_eq!(first.response_body_bytes, Some(0));
    assert!(second.reused_connection);
    assert!(second.start_ms >= first.start_ms + first.timings.total_ms - 0.01);
    assert!(r.total_ms + 0.01 >= second.start_ms + second.timings.total_ms);
    // On the reused connection only this exchange's bytes count.
    assert_eq!(second.sent_bytes, second.request_header_bytes);
}
