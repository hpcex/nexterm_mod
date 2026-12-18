//! End-to-end tests against an in-process server ([`server`]) over local TCP.

pub(crate) mod server;

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;

use super::*;
use crate::net::{Connector, DirectConnector};
use server::{start, Config, Reflection, TestServer};

fn direct() -> Arc<dyn Connector> {
    Arc::new(DirectConnector::default())
}

fn target(url: &str) -> GrpcTarget {
    GrpcTarget::parse(url).unwrap()
}

async fn reflected(srv: &TestServer) -> DescriptorPool {
    reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap().pool
}

async fn events(mut call: GrpcCall) -> Vec<CallEvent> {
    let mut out = Vec::new();
    while let Some(e) = call.next_event().await {
        out.push(e);
    }
    out
}

fn status_of(events: &[CallEvent]) -> &GrpcStatus {
    match events.last() {
        Some(CallEvent::Trailers(st)) => st,
        other => panic!("expected trailers at the end, got {other:?}"),
    }
}

fn messages(events: &[CallEvent]) -> Vec<serde_json::Value> {
    events.iter().filter_map(|e| if let CallEvent::Message { json, .. } = e { Some(json.clone()) } else { None }).collect()
}

fn header<'a>(pairs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    pairs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

fn md(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

#[tokio::test]
async fn reflection_v1_resolves_dependencies() {
    let srv = start(Config::default()).await;
    let r = reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap();
    assert_eq!(r.version, ReflectionVersion::V1);
    assert_eq!(r.services, vec!["hello.HelloService".to_string()]);
    assert!(r.warnings.is_empty(), "{:?}", r.warnings);
    assert!(r.pool.get_message_by_name("common.Meta").is_some());
    assert!(r.pool.get_message_by_name("google.protobuf.Timestamp").is_some());
    assert_eq!(r.connection.as_ref().unwrap().route, "直连");
    let services = list_services(&r.pool);
    assert_eq!(services.len(), 1, "the reflection service is left out");
    assert_eq!(services[0].methods.len(), 7);
    assert_eq!(services[0].methods[1].kind, MethodKind::ServerStreaming);
}

#[tokio::test]
async fn reflection_falls_back_to_v1alpha() {
    let srv = start(Config { reflection: Reflection::V1alpha, ..Default::default() }).await;
    let r = reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap();
    assert_eq!(r.version, ReflectionVersion::V1alpha);
    assert_eq!(r.services, vec!["hello.HelloService".to_string()]);
}

#[tokio::test]
async fn reflection_fills_in_well_known_files() {
    let srv = start(Config { well_known_in_reflection: false, ..Default::default() }).await;
    let pool = reflected(&srv).await;
    assert!(pool.get_message_by_name("google.protobuf.Timestamp").is_some());
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/SayHello", vec![], r#"{"meta":{"at":"2024-01-02T03:04:05Z"}}"#, CallOptions::default()).await.unwrap();
    assert_eq!(r.messages[0].json["meta"]["at"], "2024-01-02T03:04:05Z");
}

#[tokio::test]
async fn reflection_reopens_the_stream_after_a_failed_lookup() {
    // tonic's reflection ends the stream with NOT_FOUND for the ghost service; the next lookup
    // goes on a new stream.
    let srv = start(Config { ghost_service: true, ..Default::default() }).await;
    let r = reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap();
    assert_eq!(r.services, vec!["hello.HelloService".to_string()]);
    assert_eq!(r.warnings.len(), 1, "{:?}", r.warnings);
    assert!(r.warnings[0].contains("ghost.Missing"));

    // A dependency nobody has.
    let srv = start(Config { omit_meta: true, ..Default::default() }).await;
    let err = reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap_err().to_string();
    assert!(err.contains("common/meta.proto"), "{err}");
}

#[tokio::test]
async fn reflection_unavailable() {
    let srv = start(Config { reflection: Reflection::None, ..Default::default() }).await;
    let err = reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.unwrap_err().to_string();
    assert!(err.contains("UNIMPLEMENTED"), "{err}");
}

#[tokio::test]
async fn proto_files_with_imports() {
    let srv = start(Config { reflection: Reflection::None, ..Default::default() }).await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("protos/hello")).unwrap();
    std::fs::create_dir_all(dir.path().join("shared/common")).unwrap();
    std::fs::write(dir.path().join("protos/hello/hello.proto"), server::HELLO_PROTO).unwrap();
    std::fs::write(dir.path().join("shared/common/meta.proto"), server::META_PROTO).unwrap();
    let cfg = spec::ProtobufConfig::from_json(&json!({
        "protoFiles": [{ "type": "file", "path": "protos/hello/hello.proto" }],
        "importPaths": [{ "path": "shared" }]
    }))
    .unwrap();
    let pool = compile_protos(&cfg.proto_files(dir.path()), &cfg.import_paths(dir.path())).unwrap();
    let services = list_services(&pool);
    assert_eq!(services[0].description.as_deref(), Some("Greets people."));
    assert_eq!(services[0].methods[0].description.as_deref(), Some("One greeting."));
    let r = unary(direct(), &target(&srv.url()), &pool, "hello.HelloService/SayHello", vec![], r#"{"greeting":"proto"}"#, CallOptions::default()).await.unwrap();
    assert_eq!(r.status.as_ref().unwrap().code, 0);
    assert_eq!(r.messages[0].json["reply"], "hello proto");
}

#[tokio::test]
async fn unary_with_metadata_and_json_mapping() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let opts = CallOptions { deadline: Some(Duration::from_secs(20)), ..Default::default() };
    let metadata = md(&[("x-token", "abc"), ("X-Trace-Bin", "AAEC/w=="), ("user-agent", "my-tool/1.0"), ("x-disabled-looking", "fine")]);
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/SayHello", metadata, opts).await.unwrap();
    let size = call.send(r#"{"greeting":"world","meta":{"id":"m1","at":"2024-01-02T03:04:05.5Z","big":"9007199254740993"}}"#).await.unwrap();
    assert!(size > 0);
    assert!(call.send("{}").await.is_err(), "a unary call takes one message");
    let ev = events(call).await;

    assert!(matches!(ev[0], CallEvent::Connected(_)), "{ev:?}");
    let CallEvent::Headers { metadata } = &ev[1] else { panic!("{ev:?}") };
    assert_eq!(header(metadata, "x-token"), Some("abc"));
    assert_eq!(header(metadata, "x-trace-hex"), Some("000102ff"), "binary metadata arrives as bytes");
    assert_eq!(header(metadata, "x-trace-bin"), Some("AAEC/w"));
    assert_eq!(header(metadata, "x-seen-te"), Some("trailers"));
    assert_eq!(header(metadata, "x-seen-content-type"), Some("application/grpc"));
    assert_eq!(header(metadata, "x-seen-path"), Some("/hello.HelloService/SayHello"));
    assert_eq!(header(metadata, "x-seen-authority"), Some(srv.addr.to_string().as_str()));
    assert!(header(metadata, "x-seen-user-agent").unwrap().starts_with("my-tool/1.0 nexterm-grpc/"));
    let timeout = header(metadata, "x-seen-timeout").unwrap();
    let left = super::frame::parse_timeout(timeout).unwrap();
    assert!(left > Duration::from_secs(15) && left <= Duration::from_secs(20), "{timeout}");
    assert_eq!(header(metadata, "x-seen-accept-encoding"), Some("gzip,deflate"));
    assert!(header(metadata, "x-seen-encoding").is_none());

    let msgs = messages(&ev);
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["reply"], "hello world");
    assert_eq!(msgs[0]["meta"]["big"], "9007199254740993", "int64 as a string");
    assert_eq!(msgs[0]["meta"]["at"], "2024-01-02T03:04:05.500Z");
    assert_eq!(msgs[0]["meta"]["id"], "m1");
    let st = status_of(&ev);
    assert_eq!((st.code, st.name), (0, "OK"));
}

#[tokio::test]
async fn server_streaming() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/LotsOfReplies", vec![], CallOptions::default()).await.unwrap();
    call.send(r#"{"greeting":"s","count":5}"#).await.unwrap();
    let ev = events(call).await;
    let msgs = messages(&ev);
    assert_eq!(msgs.len(), 5);
    assert_eq!(msgs[4]["reply"], "reply 4: s");
    assert_eq!(status_of(&ev).code, 0);

    // An error after some messages: the messages, then the status in the trailers.
    let r = invoke(direct(), &target(&srv.url()), &pool, "/hello.HelloService/LotsOfReplies", vec![], &[r#"{"greeting":"fail-mid","count":5}"#.to_string()], CallOptions::default()).await.unwrap();
    assert_eq!(r.messages.len(), 2);
    let st = r.status.unwrap();
    assert_eq!((st.code, st.name, st.message.as_str()), (10, "ABORTED", "stopped midway"));
    assert!(!r.headers.is_empty(), "headers came before the messages");
}

#[tokio::test]
async fn client_streaming() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/LotsOfGreetings", vec![], CallOptions::default()).await.unwrap();
    for g in ["a", "b", "c"] {
        call.send(&json!({ "greeting": g }).to_string()).await.unwrap();
    }
    call.close_send();
    assert!(call.send("{}").await.is_err(), "nothing after the half-close");
    let ev = events(call).await;
    assert_eq!(messages(&ev)[0]["reply"], "got 3: a,b,c");
    assert_eq!(status_of(&ev).code, 0);

    let r = invoke(direct(), &target(&srv.url()), &pool, "/hello.HelloService/LotsOfGreetings", vec![], &["{\"greeting\":\"x\"}".into(), "{\"greeting\":\"y\"}".into()], CallOptions::default())
        .await
        .unwrap();
    assert_eq!(r.sent, 2);
    assert_eq!(r.messages[0].json["reply"], "got 2: x,y");
}

#[tokio::test]
async fn bidi_streaming_interleaved() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let mut call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/BidiHello", vec![], CallOptions::default()).await.unwrap();
    // Each reply arrives before the next message is sent.
    for g in ["one", "two", "three"] {
        call.send(&json!({ "greeting": g }).to_string()).await.unwrap();
        loop {
            match call.next_event().await.unwrap() {
                CallEvent::Message { json, size } => {
                    assert_eq!(json["reply"], format!("echo {g}"));
                    assert!(size > 0);
                    break;
                }
                CallEvent::Connected(_) | CallEvent::Headers { .. } => {}
                other => panic!("{other:?}"),
            }
        }
    }
    call.close_send();
    let rest = events(call).await;
    assert_eq!(rest.len(), 1);
    assert_eq!(status_of(&rest).code, 0);
}

#[tokio::test]
async fn split_sender_and_events() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/BidiHello", vec![], CallOptions::default()).await.unwrap();
    let (sender, mut events) = call.split();
    let reader = tokio::spawn(async move {
        let mut replies = Vec::new();
        while let Some(e) = events.next().await {
            if let CallEvent::Message { json, .. } = e {
                replies.push(json["reply"].as_str().unwrap().to_string());
            }
        }
        replies
    });
    for i in 0..50 {
        sender.send(&json!({ "greeting": i.to_string() }).to_string()).await.unwrap();
    }
    sender.close_send();
    let replies = reader.await.unwrap();
    assert_eq!(replies.len(), 50);
    assert_eq!(replies[49], "echo 49");
}

#[tokio::test]
async fn error_status_with_details_is_trailers_only() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Fail", vec![], CallOptions::default()).await.unwrap();
    call.send("{}").await.unwrap();
    let ev = events(call).await;
    assert!(!ev.iter().any(|e| matches!(e, CallEvent::Headers { .. })), "trailers-only: no separate headers");
    assert!(messages(&ev).is_empty());
    let st = status_of(&ev);
    assert_eq!((st.code, st.name), (3, "INVALID_ARGUMENT"));
    assert_eq!(st.message, "名字无效: 100% wrong");
    assert_eq!(header(&st.metadata, "x-reason"), Some("bad"));
    assert!(header(&st.metadata, "grpc-status").is_none());
    let d = st.details.as_ref().unwrap();
    assert_eq!(d["message"], "invalid greeting");
    assert_eq!(d["details"][0]["@type"], "type.googleapis.com/google.rpc.BadRequest");
    assert_eq!(d["details"][0]["field_violations"][0]["field"], "greeting");
    assert_eq!(d["details"][0]["field_violations"][0]["description"], "must not be empty");

    // Serialized for the frontend.
    let v = serde_json::to_value(&ev[ev.len() - 1]).unwrap();
    assert_eq!(v["type"], "trailers");
    assert_eq!(v["code"], 3);
    assert_eq!(v["name"], "INVALID_ARGUMENT");
}

#[tokio::test]
async fn deadline_exceeded() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let started = Instant::now();
    let opts = CallOptions { deadline: Some(Duration::from_millis(300)), ..Default::default() };
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Slow", vec![], "{}", opts).await.unwrap();
    let st = r.status.unwrap();
    assert_eq!((st.code, st.name), (4, "DEADLINE_EXCEEDED"));
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(r.messages.is_empty());
}

#[tokio::test]
async fn gzip_both_ways() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let opts = CallOptions { compression: Compression::Gzip, ..Default::default() };
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"zipped"}"#, opts.clone()).await.unwrap();
    assert_eq!(header(&r.headers, "x-seen-encoding"), Some("gzip"));
    assert_eq!(header(&r.headers, "grpc-encoding"), Some("gzip"), "the server compressed its reply");
    assert_eq!(r.messages[0].json["reply"], "hello zipped");

    // A large, very compressible reply.
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Big", vec![], r#"{"count":1000000}"#, opts).await.unwrap();
    assert_eq!(r.messages[0].json["reply"].as_str().unwrap().len(), 1_000_000);
    assert!(r.messages[0].size > 1_000_000);
}

#[tokio::test]
async fn large_messages_and_limits() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    // Spans many DATA frames.
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Big", vec![], r#"{"count":3000000}"#, CallOptions::default()).await.unwrap();
    assert_eq!(r.messages[0].json["reply"].as_str().unwrap().len(), 3_000_000);
    assert_eq!(r.status.unwrap().code, 0);

    let opts = CallOptions { max_message_size: 1000, ..Default::default() };
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Big", vec![], r#"{"count":5000}"#, opts).await.unwrap();
    assert!(r.status.is_none());
    assert!(r.error.unwrap().contains("消息过大"));
}

#[tokio::test]
async fn subpath_prefix() {
    let srv = start(Config { prefix: Some("/Hello.Api"), ..Default::default() }).await;
    let url = format!("grpc://{}/Hello.Api", srv.addr);
    let r = reflect(direct(), &target(&url), vec![], CallOptions::default()).await.unwrap();
    let res = unary(direct(), &target(&url), &r.pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"amoveo"}"#, CallOptions::default()).await.unwrap();
    assert_eq!(res.messages[0].json["reply"], "hello amoveo from mount /Hello.Api");

    // The case of the prefix matters, and without it there is nothing.
    let lower = format!("grpc://{}/hello.api", srv.addr);
    let res = unary(direct(), &target(&lower), &r.pool, "/hello.HelloService/SayHello", vec![], "{}", CallOptions::default()).await.unwrap();
    assert_eq!(res.status.unwrap().name, "UNIMPLEMENTED");
    assert!(reflect(direct(), &target(&srv.url()), vec![], CallOptions::default()).await.is_err());
}

#[tokio::test]
async fn non_grpc_responses_map_to_status() {
    let srv = start(Config::default()).await;
    let pool = server::hello_pool();
    let html = format!("grpc://{}/html", srv.addr);
    let r = unary(direct(), &target(&html), &pool, "/hello.HelloService/SayHello", vec![], "{}", CallOptions::default()).await.unwrap();
    let st = r.status.unwrap();
    assert_eq!(st.code, 12, "HTTP 404 is UNIMPLEMENTED");
    assert!(st.message.contains("HTTP 404") && st.message.contains("Not Found"), "{}", st.message);

    let plain = format!("grpc://{}/plain", srv.addr);
    let r = unary(direct(), &target(&plain), &pool, "/hello.HelloService/SayHello", vec![], "{}", CallOptions::default()).await.unwrap();
    let st = r.status.unwrap();
    assert_eq!(st.code, 2);
    assert!(st.message.contains("text/plain"), "{}", st.message);

    // Unknown method on a real server: trailers-only UNIMPLEMENTED.
    let other = crate::grpc::protos::compile_sources(&[("x.proto", "syntax = \"proto3\";\npackage x;\nmessage M {}\nservice S { rpc Nope(M) returns (M); }\n")]).unwrap();
    let r = unary(direct(), &target(&srv.url()), &other, "/x.S/Nope", vec![], "{}", CallOptions::default()).await.unwrap();
    assert_eq!(r.status.unwrap().code, 12);
}

#[tokio::test]
async fn cancel_ends_the_call() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let mut call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/BidiHello", vec![], CallOptions::default()).await.unwrap();
    call.send(r#"{"greeting":"x"}"#).await.unwrap();
    loop {
        if let CallEvent::Message { .. } = call.next_event().await.unwrap() {
            break;
        }
    }
    call.cancel();
    let rest = events(call).await;
    let st = status_of(&rest);
    assert_eq!((st.code, st.name), (1, "CANCELLED"));

    // Cancelled before it even connects.
    let call = start_call(direct(), &target(&srv.url()), &pool, "/hello.HelloService/Slow", vec![], CallOptions::default()).await.unwrap();
    call.cancel();
    let ev = events(call).await;
    assert_eq!(status_of(&ev).code, 1);
}

#[tokio::test]
async fn connection_failures_are_events() {
    // A port nothing listens on.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let pool = server::hello_pool();
    let r = unary(direct(), &target(&format!("grpc://127.0.0.1:{port}")), &pool, "/hello.HelloService/SayHello", vec![], "{}", CallOptions::default()).await.unwrap();
    assert!(r.status.is_none());
    assert!(r.error.unwrap().contains("无法连接"));
    assert!(r.connection.is_none());

    let err = reflect(direct(), &target(&format!("grpc://127.0.0.1:{port}")), vec![], CallOptions::default()).await.unwrap_err().to_string();
    assert!(err.contains("无法连接"), "{err}");
}

#[tokio::test]
async fn tls() {
    if let Err(e) = server::tls_acceptor() {
        eprintln!("skipped: this machine cannot load the test server's TLS key ({e})");
        return;
    }
    let srv = start(Config { tls: true, ..Default::default() }).await;
    let t = target(&srv.tls_url());
    assert!(t.tls);

    // Self-signed: refused unless trusted.
    let err = reflect(direct(), &t, vec![], CallOptions::default()).await.unwrap_err().to_string();
    assert!(err.contains("TLS"), "{err}");

    let trusted = CallOptions {
        tls: crate::net::TlsOptions { roots: crate::net::TlsOptions::roots_from(server::TEST_CERT.as_bytes()).unwrap(), ..Default::default() },
        ..Default::default()
    };
    let r = reflect(direct(), &t, vec![], trusted.clone()).await.unwrap();
    let info = r.connection.unwrap();
    let tls = info.tls.unwrap();
    assert!(tls.certificate.unwrap().subject.contains("nexterm-grpc-test"));
    assert!(info.timing.tls_ms.is_some());
    let res = unary(direct(), &t, &r.pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"tls"}"#, trusted).await.unwrap();
    assert_eq!(res.messages[0].json["reply"], "hello tls");
    assert_eq!(header(&res.headers, "x-seen-authority"), Some(format!("localhost:{}", srv.addr.port()).as_str()));

    let insecure = CallOptions { tls: crate::net::TlsOptions { insecure: true, ..Default::default() }, ..Default::default() };
    let res = unary(direct(), &t, &r.pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"x"}"#, insecure).await.unwrap();
    assert_eq!(res.status.unwrap().code, 0);
    assert!(res.connection.unwrap().tls.unwrap().insecure);
}

#[tokio::test]
async fn local_errors_fail_early() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let t = target(&srv.url());
    assert!(start_call(direct(), &t, &pool, "/hello.HelloService/Nope", vec![], CallOptions::default()).await.is_err());
    assert!(start_call(direct(), &t, &pool, "/hello.HelloService/SayHello", md(&[("bad key", "v")]), CallOptions::default()).await.is_err());
    let call = start_call(direct(), &t, &pool, "/hello.HelloService/SayHello", vec![], CallOptions::default()).await.unwrap();
    let e = call.send(r#"{"greeting": 5}"#).await.unwrap_err().to_string();
    assert!(e.contains("hello.HelloRequest"), "{e}");
    let e = call.send("{").await.unwrap_err().to_string();
    assert!(e.contains("JSON"), "{e}");
    // A bad message is not "the one message" of a unary call.
    call.send(r#"{"greeting":"ok"}"#).await.unwrap();
    let ev = events(call).await;
    assert_eq!(messages(&ev)[0]["reply"], "hello ok");
    // invoke checks every message before connecting.
    assert!(invoke(direct(), &t, &pool, "/hello.HelloService/LotsOfGreetings", vec![], &["{}".into(), "nope".into()], CallOptions::default()).await.is_err());
}

#[tokio::test]
async fn proto_field_name_options() {
    let srv = start(Config::default()).await;
    let pool = reflected(&srv).await;
    let opts = CallOptions { json: JsonOptions { proto_field_names: false, emit_defaults: false }, ..Default::default() };
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"hi"}"#, opts).await.unwrap();
    assert_eq!(r.messages[0].json, json!({ "reply": "hello hi" }), "defaults left out");
    let r = unary(direct(), &target(&srv.url()), &pool, "/hello.HelloService/SayHello", vec![], r#"{"greeting":"hi"}"#, CallOptions::default()).await.unwrap();
    assert_eq!(r.messages[0].json, json!({ "reply": "hello hi" }), "unset messages are left out even with defaults");
}

#[test]
fn futures_are_send() {
    fn assert_send<T: Send>(_: &T) {}
    let pool = server::hello_pool();
    let t = target("grpc://127.0.0.1:1");
    let f = start_call(direct(), &t, &pool, "/hello.HelloService/SayHello", vec![], CallOptions::default());
    assert_send(&f);
    let f = unary(direct(), &t, &pool, "/hello.HelloService/SayHello", vec![], "{}", CallOptions::default());
    assert_send(&f);
    let f = reflect(direct(), &t, vec![], CallOptions::default());
    assert_send(&f);
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<CallSender>();
    assert_send::<Option<CallEvents>>(&None);

    // What the app does: borrow locals across awaits inside a spawned task.
    fn assert_spawnable<F: std::future::Future + Send + 'static>(_: F) {}
    assert_spawnable(async move {
        let t = target("grpc://127.0.0.1:1");
        let r = reflect(direct(), &t, vec![], CallOptions::default()).await.unwrap();
        let _ = unary(direct(), &t, &r.pool, "/a.B/C", vec![], "{}", CallOptions::default()).await;
        let call = start_call(direct(), &t, &r.pool, "/a.B/C", vec![], CallOptions::default()).await.unwrap();
        let (sender, mut events) = call.split();
        sender.send("{}").await.unwrap();
        while let Some(e) = events.next().await {
            drop(e);
        }
    });
}

/// Against a real server: `NEXTERM_GRPC_LIVE=grpcs://grpcb.in:9001 cargo test -p nexterm-api --lib
/// grpc::tests::live_server -- --ignored --nocapture`. Reflects, then calls every unary method
/// with its example message and prints the status.
#[tokio::test]
#[ignore]
async fn live_server() {
    let Ok(url) = std::env::var("NEXTERM_GRPC_LIVE") else {
        eprintln!("NEXTERM_GRPC_LIVE is not set");
        return;
    };
    let t = target(&url);
    let r = reflect(direct(), &t, vec![], CallOptions::default()).await.unwrap();
    eprintln!("reflection {:?}: {:?} (warnings {:?})", r.version, r.services, r.warnings);
    eprintln!("connection: {}", serde_json::to_string(&r.connection).unwrap());
    for svc in list_services(&r.pool) {
        for m in svc.methods.iter().filter(|m| m.kind == MethodKind::Unary) {
            let example = example_message(&r.pool, &m.input_type, &JsonOptions::default()).unwrap();
            let opts = CallOptions { deadline: Some(Duration::from_secs(10)), ..Default::default() };
            let res = unary(direct(), &t, &r.pool, &m.path, vec![], &example.to_string(), opts).await.unwrap();
            let st = res.status.as_ref().map(|s| format!("{} {}", s.name, s.message)).unwrap_or_default();
            eprintln!("{} -> {} {} {}", m.path, st, res.error.unwrap_or_default(), res.messages.first().map(|m| m.json.to_string()).unwrap_or_default().chars().take(120).collect::<String>());
        }
    }
}
