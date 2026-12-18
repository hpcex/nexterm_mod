//! An in-process gRPC server for the tests: tonic's server-side codec and its reflection
//! service, routed by hand on a hyper HTTP/2 connection so it can be mounted under a path
//! prefix, serve only one reflection version, and answer with non-gRPC responses.
//!
//! Every response carries `x-seen-*` headers with what the request looked like on the wire.
//!
//! `test-only-cert.pem` / `test-only-key.pem` are a self-signed certificate for `localhost` and
//! `127.0.0.1` made for these tests (valid until 2126); they protect nothing.

use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo};
use prost::Message;
use tonic::codec::CompressionEncoding;
use tonic::metadata::{KeyAndValueRef, MetadataMap, MetadataValue};
use tonic::server::Grpc;
use tonic::{Code, Request, Response, Status, Streaming};

use crate::grpc::status::RpcStatus;

pub const HELLO_PROTO: &str = r#"
syntax = "proto3";
package hello;
import "common/meta.proto";

// Greets people.
service HelloService {
  // One greeting.
  rpc SayHello(HelloRequest) returns (HelloResponse);
  rpc LotsOfReplies(HelloRequest) returns (stream HelloResponse);
  rpc LotsOfGreetings(stream HelloRequest) returns (HelloResponse);
  rpc BidiHello(stream HelloRequest) returns (stream HelloResponse);
  rpc Fail(HelloRequest) returns (HelloResponse);
  rpc Slow(HelloRequest) returns (HelloResponse);
  rpc Big(HelloRequest) returns (HelloResponse);
}

message HelloRequest {
  string greeting = 1;
  int32 count = 2;
  common.Meta meta = 3;
}

message HelloResponse {
  string reply = 1;
  common.Meta meta = 2;
}
"#;

pub const META_PROTO: &str = r#"
syntax = "proto3";
package common;
import "google/protobuf/timestamp.proto";

message Meta {
  string id = 1;
  google.protobuf.Timestamp at = 2;
  int64 big = 3;
}
"#;

#[derive(Clone, PartialEq, Message)]
pub struct HelloRequest {
    #[prost(string, tag = "1")]
    pub greeting: String,
    #[prost(int32, tag = "2")]
    pub count: i32,
    #[prost(message, optional, tag = "3")]
    pub meta: Option<Meta>,
}

#[derive(Clone, PartialEq, Message)]
pub struct HelloResponse {
    #[prost(string, tag = "1")]
    pub reply: String,
    #[prost(message, optional, tag = "2")]
    pub meta: Option<Meta>,
}

#[derive(Clone, PartialEq, Message)]
pub struct Meta {
    #[prost(string, tag = "1")]
    pub id: String,
    #[prost(message, optional, tag = "2")]
    pub at: Option<prost_types::Timestamp>,
    #[prost(int64, tag = "3")]
    pub big: i64,
}

#[derive(Clone, PartialEq, Message)]
struct BadRequest {
    #[prost(message, repeated, tag = "1")]
    field_violations: Vec<FieldViolation>,
}

#[derive(Clone, PartialEq, Message)]
struct FieldViolation {
    #[prost(string, tag = "1")]
    field: String,
    #[prost(string, tag = "2")]
    description: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Reflection {
    V1,
    V1alpha,
    None,
}

#[derive(Clone)]
pub struct Config {
    pub reflection: Reflection,
    /// Mount everything under this path (`/Hello.Api`).
    pub prefix: Option<&'static str>,
    /// Serve `google/protobuf/*.proto` through reflection.
    pub well_known_in_reflection: bool,
    /// Leave `common/meta.proto` out of reflection.
    pub omit_meta: bool,
    /// List a service reflection cannot describe before the real one.
    pub ghost_service: bool,
    /// TLS with the test certificate (no ALPN: SChannel's acceptor cannot offer it).
    pub tls: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config { reflection: Reflection::V1, prefix: None, well_known_in_reflection: true, omit_meta: false, ghost_service: false, tls: false }
    }
}

pub const TEST_CERT: &str = include_str!("test-only-cert.pem");
const TEST_KEY: &str = include_str!("test-only-key.pem");

/// The server side of TLS. SChannel imports the key into the user's key store, which some
/// machines refuse ("拒绝访问"); the TLS test is skipped there.
pub fn tls_acceptor() -> Result<tokio_native_tls::TlsAcceptor, String> {
    let identity = native_tls::Identity::from_pkcs8(TEST_CERT.as_bytes(), TEST_KEY.as_bytes()).map_err(|e| e.to_string())?;
    Ok(tokio_native_tls::TlsAcceptor::from(native_tls::TlsAcceptor::new(identity).map_err(|e| e.to_string())?))
}

pub struct TestServer {
    pub addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    pub fn url(&self) -> String {
        format!("grpc://{}", self.addr)
    }

    pub fn tls_url(&self) -> String {
        format!("grpcs://localhost:{}", self.addr.port())
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

type Handler = Arc<dyn Fn(http::Request<Incoming>) -> BoxFuture<'static, http::Response<tonic::body::Body>> + Send + Sync>;

fn handler<S>(svc: S) -> Handler
where
    S: tower_service::Service<http::Request<Incoming>, Response = http::Response<tonic::body::Body>, Error = Infallible> + Clone + Send + Sync + 'static,
    S::Future: Send + 'static,
{
    Arc::new(move |req| {
        let mut s = svc.clone();
        Box::pin(async move {
            match s.call(req).await {
                Ok(r) => r,
                Err(e) => match e {},
            }
        })
    })
}

struct State {
    prefix: Option<&'static str>,
    reflection: Option<Handler>,
}

/// The descriptors the server describes itself with.
pub fn hello_pool() -> prost_reflect::DescriptorPool {
    crate::grpc::protos::compile_sources(&[("hello/hello.proto", HELLO_PROTO), ("common/meta.proto", META_PROTO)]).unwrap()
}

pub async fn start(cfg: Config) -> TestServer {
    let pool = hello_pool();
    let files = pool
        .file_descriptor_protos()
        .filter(|f| cfg.well_known_in_reflection || !f.name().starts_with("google/"))
        .filter(|f| !cfg.omit_meta || f.name() != "common/meta.proto")
        .cloned()
        .collect();
    let mut builder = tonic_reflection::server::Builder::configure().register_file_descriptor_set(prost_types::FileDescriptorSet { file: files });
    if cfg.ghost_service {
        builder = builder.with_service_name("ghost.Missing").with_service_name("hello.HelloService");
    }
    let reflection = match cfg.reflection {
        Reflection::V1 => Some(handler(builder.build_v1().unwrap())),
        Reflection::V1alpha => Some(handler(builder.build_v1alpha().unwrap())),
        Reflection::None => None,
    };
    let tls = cfg.tls.then(|| tls_acceptor().expect("test certificate"));
    let state = Arc::new(State { prefix: cfg.prefix, reflection });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let state = state.clone();
            let tls = tls.clone();
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req| {
                    let state = state.clone();
                    async move { Ok::<_, Infallible>(route(state, req).await) }
                });
                let http2 = hyper::server::conn::http2::Builder::new(TokioExecutor::new());
                match tls {
                    Some(acceptor) => {
                        if let Ok(stream) = acceptor.accept(tcp).await {
                            let _ = http2.serve_connection(TokioIo::new(stream), svc).await;
                        }
                    }
                    None => {
                        let _ = http2.serve_connection(TokioIo::new(tcp), svc).await;
                    }
                }
            });
        }
    });
    TestServer { addr, task }
}

fn plain(status: u16, content_type: &str, body: &'static str) -> http::Response<tonic::body::Body> {
    http::Response::builder().status(status).header("content-type", content_type).body(tonic::body::Body::new(Full::new(Bytes::from_static(body.as_bytes())))).unwrap()
}

fn unimplemented() -> http::Response<tonic::body::Body> {
    Status::unimplemented("no such method").into_http()
}

async fn route(state: Arc<State>, req: http::Request<Incoming>) -> http::Response<tonic::body::Body> {
    let path = req.uri().path().to_string();
    if path.starts_with("/html/") {
        return plain(404, "text/html", "<html><body><h1>Not Found</h1></body></html>");
    }
    if path.starts_with("/plain/") {
        return plain(200, "text/plain", "just text");
    }
    let seen = seen_headers(&req);
    let (mut parts, body) = req.into_parts();
    let path = match state.prefix {
        Some(prefix) => match path.strip_prefix(prefix) {
            Some(rest) if rest.starts_with('/') => rest.to_string(),
            _ => return unimplemented(),
        },
        None => path,
    };
    parts.uri = http::Uri::builder().path_and_query(path.as_str()).build().unwrap();
    let req = http::Request::from_parts(parts, body);
    let gzip = req.headers().get("grpc-encoding").is_some_and(|v| v == "gzip");
    let mut resp = if path.starts_with("/grpc.reflection.") {
        match &state.reflection {
            Some(h) => h(req).await,
            None => unimplemented(),
        }
    } else {
        hello(&path, req, gzip, state.prefix).await
    };
    resp.headers_mut().extend(seen);
    resp
}

fn seen_headers(req: &http::Request<Incoming>) -> http::HeaderMap {
    let mut h = http::HeaderMap::new();
    for (from, to) in [
        ("grpc-timeout", "x-seen-timeout"),
        ("grpc-encoding", "x-seen-encoding"),
        ("grpc-accept-encoding", "x-seen-accept-encoding"),
        ("user-agent", "x-seen-user-agent"),
        ("te", "x-seen-te"),
        ("content-type", "x-seen-content-type"),
    ] {
        if let Some(v) = req.headers().get(from) {
            h.insert(to, v.clone());
        }
    }
    if let Some(a) = req.uri().authority() {
        h.insert("x-seen-authority", a.as_str().parse().unwrap());
    }
    h.insert("x-seen-path", req.uri().path().parse().unwrap());
    h
}

/// A tower service from a closure, which tonic's server helpers accept.
#[derive(Clone)]
struct Svc<F>(F);

impl<F, R, Fut, T> tower_service::Service<Request<R>> for Svc<F>
where
    F: FnMut(Request<R>) -> Fut,
    Fut: Future<Output = Result<Response<T>, Status>>,
{
    type Response = Response<T>;
    type Error = Status;
    type Future = Fut;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Status>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: Request<R>) -> Fut {
        (self.0)(req)
    }
}

type Replies = BoxStream<'static, Result<HelloResponse, Status>>;

async fn hello(path: &str, req: http::Request<Incoming>, gzip: bool, mount: Option<&'static str>) -> http::Response<tonic::body::Body> {
    let grpc = || {
        let g = Grpc::new(tonic_prost::ProstCodec::<HelloResponse, HelloRequest>::default()).accept_compressed(CompressionEncoding::Gzip);
        if gzip {
            g.send_compressed(CompressionEncoding::Gzip)
        } else {
            g
        }
    };
    let suffix = mount.map(|m| format!(" from mount {m}")).unwrap_or_default();
    match path {
        "/hello.HelloService/SayHello" => grpc().unary(Svc(move |r| say_hello(r, suffix.clone())), req).await,
        "/hello.HelloService/LotsOfReplies" => grpc().server_streaming(Svc(lots_of_replies), req).await,
        "/hello.HelloService/LotsOfGreetings" => grpc().client_streaming(Svc(lots_of_greetings), req).await,
        "/hello.HelloService/BidiHello" => grpc().streaming(Svc(bidi_hello), req).await,
        "/hello.HelloService/Fail" => grpc().unary(Svc(fail), req).await,
        "/hello.HelloService/Slow" => grpc().unary(Svc(slow), req).await,
        "/hello.HelloService/Big" => grpc().unary(Svc(big), req).await,
        _ => unimplemented(),
    }
}

/// Replies, echoes the `meta` back, and echoes `x-*` metadata (binary values also as hex).
async fn say_hello(req: Request<HelloRequest>, suffix: String) -> Result<Response<HelloResponse>, Status> {
    let md = req.metadata().clone();
    let msg = req.into_inner();
    let mut resp = Response::new(HelloResponse { reply: format!("hello {}{suffix}", msg.greeting), meta: msg.meta });
    for kv in md.iter() {
        match kv {
            KeyAndValueRef::Ascii(k, v) if k.as_str().starts_with("x-") => {
                resp.metadata_mut().append(k.clone(), v.clone());
            }
            KeyAndValueRef::Binary(k, v) if k.as_str().starts_with("x-") => {
                resp.metadata_mut().append_bin(k.clone(), v.clone());
                let hex: String = v.to_bytes().unwrap().iter().map(|b| format!("{b:02x}")).collect();
                let name = format!("{}-hex", k.as_str().trim_end_matches("-bin"));
                resp.metadata_mut().append(tonic::metadata::AsciiMetadataKey::from_bytes(name.as_bytes()).unwrap(), MetadataValue::try_from(hex.as_str()).unwrap());
            }
            _ => {}
        }
    }
    Ok(resp)
}

/// `count` replies (3 by default); greeting `fail-mid` aborts after two.
async fn lots_of_replies(req: Request<HelloRequest>) -> Result<Response<Replies>, Status> {
    let m = req.into_inner();
    let n = if m.count > 0 { m.count } else { 3 };
    let mut items: Vec<Result<HelloResponse, Status>> = (0..n).map(|i| Ok(HelloResponse { reply: format!("reply {i}: {}", m.greeting), meta: None })).collect();
    if m.greeting == "fail-mid" {
        items.truncate(2);
        items.push(Err(Status::aborted("stopped midway")));
    }
    Ok(Response::new(Box::pin(stream::iter(items))))
}

async fn lots_of_greetings(req: Request<Streaming<HelloRequest>>) -> Result<Response<HelloResponse>, Status> {
    let mut s = req.into_inner();
    let mut names = Vec::new();
    while let Some(m) = s.message().await? {
        names.push(m.greeting);
    }
    Ok(Response::new(HelloResponse { reply: format!("got {}: {}", names.len(), names.join(",")), meta: None }))
}

/// Answers each message as it arrives.
async fn bidi_hello(req: Request<Streaming<HelloRequest>>) -> Result<Response<Replies>, Status> {
    let out = stream::unfold(Some(req.into_inner()), |state| async move {
        let mut s = state?;
        match s.message().await {
            Ok(Some(m)) => Some((Ok(HelloResponse { reply: format!("echo {}", m.greeting), meta: None }), Some(s))),
            Ok(None) => None,
            Err(e) => Some((Err(e), None)),
        }
    });
    Ok(Response::new(Box::pin(out)))
}

/// INVALID_ARGUMENT with a percent-encoded message, a BadRequest detail and trailing metadata.
async fn fail(_: Request<HelloRequest>) -> Result<Response<HelloResponse>, Status> {
    let bad = BadRequest { field_violations: vec![FieldViolation { field: "greeting".into(), description: "must not be empty".into() }] };
    let details = RpcStatus {
        code: Code::InvalidArgument as i32,
        message: "invalid greeting".into(),
        details: vec![prost_types::Any { type_url: "type.googleapis.com/google.rpc.BadRequest".into(), value: bad.encode_to_vec() }],
    };
    let mut md = MetadataMap::new();
    md.insert("x-reason", "bad".parse().unwrap());
    Err(Status::with_details_and_metadata(Code::InvalidArgument, "名字无效: 100% wrong", Bytes::from(details.encode_to_vec()), md))
}

async fn slow(req: Request<HelloRequest>) -> Result<Response<HelloResponse>, Status> {
    tokio::time::sleep(Duration::from_secs(5)).await;
    Ok(Response::new(HelloResponse { reply: format!("slow {}", req.into_inner().greeting), meta: None }))
}

/// A reply of `count` bytes.
async fn big(req: Request<HelloRequest>) -> Result<Response<HelloResponse>, Status> {
    let n = req.into_inner().count.max(0) as usize;
    Ok(Response::new(HelloResponse { reply: "x".repeat(n), meta: None }))
}
