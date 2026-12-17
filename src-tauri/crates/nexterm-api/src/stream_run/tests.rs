//! Streams run to an end against in-process servers: WebSocket, server-sent events, a GraphQL
//! subscription (graphql-transport-ws) and gRPC (the server of `grpc/tests`); `bru.runRequest`
//! and the collection runner over them.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use super::*;
use crate::collection::Collection;
use crate::grpc::tests::server::{start, Config};
use crate::net::DirectConnector;
use crate::run::{self, ItemOptions, ScriptSetup};
use crate::runner::{self, RunnerOptions};

fn client() -> ClientConfig {
    ClientConfig::new(Arc::new(DirectConnector::default()))
}

fn collection() -> (tempfile::TempDir, Collection) {
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("c"), "T").unwrap();
    (dir, c)
}

fn input(c: &Collection, rel: &str) -> RunInput {
    let ctx = run::item_context(c, rel, None).unwrap();
    RunInput { ctx, scopes: Scopes::default(), client: client(), auth: AuthHooks::default(), script: ScriptSetup { enabled: true, path: rel.into(), ..Default::default() } }
}

async fn run_one(c: &Collection, rel: &str, item: Value, limits: StreamLimits) -> RunOutput {
    c.write(rel, &item, None).unwrap();
    run::run_item(input(c, rel), ItemOptions { limits, ..Default::default() }).await
}

fn limits(max: Option<usize>, ms: u64) -> StreamLimits {
    StreamLimits { max_messages: max, max_duration: Duration::from_millis(ms) }
}

fn body_of(out: &RunOutput) -> Value {
    serde_json::from_slice(out.response.as_ref().unwrap().bytes().unwrap()).unwrap()
}

fn assertion(expr: &str, op: &str, value: &str) -> Value {
    json!({ "expression": expr, "operator": op, "value": value })
}

fn all_passed(out: &RunOutput) -> bool {
    out.summary.assertions.iter().all(|a| a.passed) && out.summary.tests.iter().all(|t| t.passed)
}

// ---------------------------------------------------------------- servers

/// Says "welcome", then echoes text as `{"echo": text}` and binary as is.
async fn ws_server() -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(s, |req: &http::Request<()>, resp: http::Response<()>| {
                    assert_eq!(req.headers().get("x-who").map(|v| v.to_str().unwrap()), Some("bob"));
                    Ok(resp)
                })
                .await
                else {
                    return;
                };
                let _ = ws.send(Message::Text("welcome".into())).await;
                while let Some(Ok(m)) = ws.next().await {
                    let reply = match m {
                        Message::Text(t) => Message::Text(json!({ "echo": t.as_str() }).to_string().into()),
                        Message::Binary(b) => Message::Binary(b),
                        Message::Close(_) => break,
                        _ => continue,
                    };
                    if ws.send(reply).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    addr
}

/// `/sse`: an event every 20 ms, for ever. `/json`: `{"q": <query>}`.
async fn http_server() -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(|req: hyper::Request<hyper::body::Incoming>| async move {
                    type Body = http_body_util::combinators::UnsyncBoxBody<Bytes, Infallible>;
                    use http_body_util::BodyExt;
                    let resp: hyper::Response<Body> = if req.uri().path() == "/sse" {
                        let stream = futures_util::stream::unfold(0u32, |n| async move {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                            Some((Ok::<_, Infallible>(hyper::body::Frame::data(Bytes::from(format!("id: {n}\nevent: tick\ndata: {{\"n\":{n}}}\n\n")))), n + 1))
                        });
                        hyper::Response::builder().header("content-type", "text/event-stream").body(http_body_util::StreamBody::new(stream).boxed_unsync()).unwrap()
                    } else {
                        let q = req.uri().query().unwrap_or("").to_string();
                        hyper::Response::builder()
                            .header("content-type", "application/json")
                            .body(http_body_util::Full::new(Bytes::from(json!({ "q": q }).to_string())).boxed_unsync())
                            .unwrap()
                    };
                    Ok::<_, Infallible>(resp)
                });
                let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new()).serve_connection(TokioIo::new(s), svc).await;
            });
        }
    });
    addr
}

/// graphql-transport-ws: acks, then answers a subscription with three `next` and `complete`.
async fn gql_server() -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(s, |req: &http::Request<()>, mut resp: http::Response<()>| {
                    let offered = req.headers().get("sec-websocket-protocol").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
                    assert!(offered.contains("graphql-transport-ws"), "{offered}");
                    assert_eq!(req.headers().get("authorization").map(|v| v.to_str().unwrap()), Some("Bearer t0k"));
                    resp.headers_mut().insert("sec-websocket-protocol", "graphql-transport-ws".parse().unwrap());
                    Ok(resp)
                })
                .await
                else {
                    return;
                };
                while let Some(Ok(Message::Text(t))) = ws.next().await {
                    let m: Value = serde_json::from_str(t.as_str()).unwrap();
                    match m["type"].as_str().unwrap() {
                        "connection_init" => ws.send(Message::Text(json!({ "type": "connection_ack" }).to_string().into())).await.unwrap(),
                        "subscribe" => {
                            assert!(m["payload"]["query"].as_str().unwrap().starts_with("subscription"));
                            assert_eq!(m["payload"]["variables"]["room"], "lobby");
                            let id = m["id"].as_str().unwrap().to_string();
                            for i in 0..3 {
                                let msg = json!({ "id": id, "type": "next", "payload": { "data": { "tick": i } } });
                                if ws.send(Message::Text(msg.to_string().into())).await.is_err() {
                                    return;
                                }
                            }
                            let _ = ws.send(Message::Text(json!({ "id": id, "type": "complete" }).to_string().into())).await;
                        }
                        _ => {}
                    }
                }
            });
        }
    });
    addr
}

// ---------------------------------------------------------------- pure parts

#[test]
fn graphql_operations() {
    assert_eq!(graphql_operation("{ a }", None), Some("query"));
    assert_eq!(graphql_operation("# subscription x\nquery Q($a: Int = 1) { a(x: \"subscription\") }", None), Some("query"));
    assert_eq!(graphql_operation("subscription OnTick { tick }", None), Some("subscription"));
    assert_eq!(graphql_operation("fragment F on T { a }\nmutation M { m { ...F } }", None), Some("mutation"));
    let two = "query A { a }\nsubscription B @live { b }";
    assert_eq!(graphql_operation(two, None), Some("query"));
    assert_eq!(graphql_operation(two, Some("B")), Some("subscription"));
    assert_eq!(graphql_operation("\"\"\"doc { \"\"\" subscription S { s }", None), Some("subscription"));
    assert_eq!(graphql_operation("", None), None);
}

#[test]
fn saved_messages() {
    let list = json!([{ "title": "a", "message": { "type": "json", "data": "{}" } }, { "title": "b", "selected": true, "message": { "type": "binary", "data": "AQI=" } }]);
    let ws = ws_saved_messages(Some(&list));
    assert_eq!(ws.iter().map(|m| (m.kind.as_str(), m.data.as_str())).collect::<Vec<_>>(), [("json", "{}"), ("binary", "AQI=")]);
    assert_eq!(ws_saved_messages(Some(&json!({ "type": "text", "data": "" }))).len(), 0);
    assert_eq!(ws_saved_messages(Some(&json!("hi")))[0].data, "hi");

    let g = json!([{ "title": "1", "message": "{\"a\":1}" }, { "title": "2", "selected": true, "message": "{\"a\":2}" }]);
    assert_eq!(grpc_saved_messages(Some(&g), false), ["{\"a\":2}"]);
    assert_eq!(grpc_saved_messages(Some(&g), true).len(), 2);
    assert_eq!(grpc_saved_messages(None, false), ["{}"]);
    assert!(grpc_saved_messages(None, true).is_empty());

    let l = StreamLimits::default();
    assert_eq!((l.count_for(StreamKind::Grpc, 3), l.count_for(StreamKind::Websocket, 3), l.count_for(StreamKind::Websocket, 0), l.count_for(StreamKind::Sse, 0)), (None, Some(3), Some(1), Some(1)));
}

// ---------------------------------------------------------------- end to end

#[tokio::test]
async fn websocket_through_the_request_proxy() {
    let addr = ws_server().await;
    let (proxy_port, seen) = crate::proxy::tests::connect_proxy(addr.port()).await;
    let (_d, c) = collection();
    let mut s = c.settings();
    s.extra.insert(crate::proxy::REQUEST_PROXIES.into(), json!({ "ws.yml": { "mode": "custom", "config": { "protocol": "http", "hostname": "127.0.0.1", "port": proxy_port } } }));
    c.save_settings(&s).unwrap();
    let item = json!({ "info": { "name": "ws", "type": "websocket" }, "websocket": { "url": format!("ws://ws.internal:{}/s", addr.port()), "headers": [{ "name": "x-who", "value": "bob" }] } });
    c.write("ws.yml", &item, None).unwrap();
    let mut through = input(&c, "ws.yml");
    through.client.request_proxy = crate::proxy::RequestProxyPolicy::Apply;
    let out = run::run_item(through, ItemOptions { limits: limits(Some(1), 3000), ..Default::default() }).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert_eq!(out.stream.as_ref().unwrap().received.len(), 1);
    // The proxy resolved the name, not this machine.
    assert_eq!(seen.lock().unwrap().clone(), [format!("ws.internal:{}", addr.port())]);
}

#[tokio::test]
async fn websocket_sends_saved_messages_and_receives() {
    let addr = ws_server().await;
    let (_d, c) = collection();
    let item = json!({
        "info": { "name": "ws", "type": "websocket" },
        "websocket": {
            "url": format!("ws://{addr}/s"),
            "headers": [{ "name": "x-who", "value": "{{name}}" }],
            "message": [
                { "title": "a", "message": { "type": "json", "data": "{\"n\": 1}" } },
                { "title": "b", "message": { "type": "text", "data": "hi {{name}}" } }
            ]
        },
        "runtime": {
            "variables": [{ "name": "name", "value": "bob" }],
            "assertions": [assertion("res.status", "eq", "101"), assertion("res.body[0]", "eq", "\"welcome\""), assertion("res.body[2].echo", "eq", "\"hi bob\"")]
        }
    });
    let out = run_one(&c, "ws.yml", item.clone(), limits(Some(3), 5000)).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert!(all_passed(&out), "{:?}", out.summary.assertions);
    let info = out.stream.as_ref().unwrap();
    assert_eq!((info.kind, info.ended.as_str(), info.sent.len(), info.received.len()), (StreamKind::Websocket, "count", 2, 3));
    assert_eq!(info.sent[1], "hi bob");
    assert_eq!(body_of(&out)[1]["echo"], "{\"n\": 1}");

    // By default as many as it sent; a time limit ends a quiet stream without an error.
    let out = run_one(&c, "ws.yml", item.clone(), StreamLimits::default()).await;
    assert_eq!(out.stream.as_ref().unwrap().received.len(), 2);
    let started = std::time::Instant::now();
    let out = run_one(&c, "ws.yml", item, limits(Some(50), 300)).await;
    assert!(out.summary.error.is_none());
    assert_eq!(out.stream.as_ref().unwrap().ended, "time");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[tokio::test]
async fn event_stream_stops_at_the_limits() {
    let addr = http_server().await;
    let (_d, c) = collection();
    let item = json!({
        "info": { "name": "sse", "type": "http" },
        "http": { "method": "GET", "url": format!("http://{addr}/sse") },
        "runtime": { "assertions": [assertion("res.status", "eq", "200"), assertion("res.body.length", "eq", "3"), assertion("res.body[2].id", "eq", "\"2\"")] }
    });
    let out = run_one(&c, "sse.yml", item.clone(), limits(Some(3), 5000)).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert!(all_passed(&out), "{:?}", out.summary.assertions);
    let info = out.stream.as_ref().unwrap();
    assert_eq!((info.kind, info.ended.as_str(), info.received.len()), (StreamKind::Sse, "count", 3));
    assert_eq!(body_of(&out)[0]["event"], "tick");
    assert!(!out.summary.aborted);

    let out = run_one(&c, "sse.yml", item, limits(Some(10_000), 200)).await;
    assert!(out.summary.error.is_none());
    assert_eq!(out.stream.as_ref().unwrap().ended, "time");

    // Not a stream: no stream info, the body as it came.
    let plain = json!({ "info": { "name": "j", "type": "http" }, "http": { "method": "GET", "url": format!("http://{addr}/json?x=1") } });
    let out = run_one(&c, "j.yml", plain, StreamLimits::default()).await;
    assert!(out.stream.is_none());
    assert_eq!(body_of(&out)["q"], "x=1");
}

#[tokio::test]
async fn graphql_subscription_over_websocket() {
    let addr = gql_server().await;
    let (_d, c) = collection();
    let item = json!({
        "info": { "name": "sub", "type": "graphql" },
        "graphql": {
            "method": "POST",
            "url": format!("http://{addr}/graphql"),
            "auth": { "type": "bearer", "token": "t0k" },
            "body": { "query": "subscription OnTick($room: String) { tick(room: $room) }", "variables": "{ \"room\": \"{{room}}\" }" }
        },
        "runtime": {
            "variables": [{ "name": "room", "value": "lobby" }],
            "assertions": [assertion("res.status", "eq", "101"), assertion("res.body[0].data.tick", "eq", "0")]
        }
    });
    let out = run_one(&c, "sub.yml", item.clone(), StreamLimits::default()).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert!(all_passed(&out), "{:?}", out.summary.assertions);
    assert_eq!(out.stream.as_ref().unwrap().received.len(), 1);
    assert_eq!(out.summary.request.as_ref().unwrap().method, "SUBSCRIBE");

    let out = run_one(&c, "sub.yml", item, limits(Some(10), 5000)).await;
    let info = out.stream.as_ref().unwrap();
    assert_eq!((info.ended.as_str(), info.received.len()), ("complete", 3));
    assert_eq!(body_of(&out)[2]["data"]["tick"], 2);
}

#[tokio::test]
async fn grpc_calls_of_every_kind() {
    let srv = start(Config::default()).await;
    let (_d, c) = collection();
    let unary = json!({
        "info": { "name": "hello", "type": "grpc" },
        "grpc": { "url": srv.url(), "method": "/hello.HelloService/SayHello", "message": "{\"greeting\": \"{{who}}\"}" },
        "runtime": {
            "variables": [{ "name": "who", "value": "world" }],
            "assertions": [assertion("res.status", "eq", "0"), assertion("res.body.reply", "eq", "\"hello world\"")]
        }
    });
    let out = run_one(&c, "hello.yml", unary, StreamLimits::default()).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert!(all_passed(&out), "{:?}", out.summary.assertions);
    assert_eq!(out.summary.status_text, "OK");

    let replies = json!({
        "info": { "name": "replies", "type": "grpc" },
        "grpc": { "url": srv.url(), "method": "/hello.HelloService/LotsOfReplies", "message": "{\"greeting\": \"x\", \"count\": 5}" },
        "runtime": { "assertions": [assertion("res.body.length", "eq", "5")] }
    });
    let out = run_one(&c, "replies.yml", replies.clone(), StreamLimits::default()).await;
    assert!(all_passed(&out), "{:?}", out.summary.assertions);
    assert_eq!(out.stream.as_ref().unwrap().ended, "closed");
    // Stopped after two, not an error (CANCELLED, or OK when the server had already finished).
    let out = run_one(&c, "replies.yml", replies, limits(Some(2), 5000)).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    assert_eq!((out.stream.as_ref().unwrap().ended.as_str(), out.stream.as_ref().unwrap().received.len()), ("count", 2));
    assert!(matches!(out.summary.status, Some(0 | 1)), "{:?}", out.summary.status);
    assert_eq!(body_of(&out).as_array().map(Vec::len), Some(2));

    let greetings = json!({
        "info": { "name": "greetings", "type": "grpc" },
        "grpc": {
            "url": srv.url(),
            "method": "/hello.HelloService/LotsOfGreetings",
            "message": [{ "title": "1", "message": "{\"greeting\": \"a\"}" }, { "title": "2", "message": "{\"greeting\": \"b\"}" }]
        },
        "runtime": { "assertions": [assertion("res.body.reply", "eq", "\"got 2: a,b\"")] }
    });
    let out = run_one(&c, "greetings.yml", greetings, StreamLimits::default()).await;
    assert!(all_passed(&out), "{:?} {:?}", out.summary.assertions, out.summary.error);
    assert_eq!(out.stream.as_ref().unwrap().sent.len(), 2);

    // Hooks: Before Call Start sets a variable the message uses; tests after messages and the end.
    let hooked = json!({
        "info": { "name": "hooked", "type": "grpc" },
        "grpc": { "url": srv.url(), "method": "/hello.HelloService/SayHello", "message": "{\"greeting\": \"{{who2}}\"}" },
        "runtime": { "scripts": [
            { "type": "grpc:before-call-start", "code": "bru.setVar('who2', 'hooked')" },
            { "type": "grpc:after-message-receive", "code": "test('reply', () => expect(bru.grpc.response.message.data.reply).to.equal('hello hooked'))" },
            { "type": "grpc:after-call-end", "code": "test('status', () => expect(bru.grpc.response.statusCode).to.equal(0))" }
        ] }
    });
    let out = run_one(&c, "hooked.yml", hooked.clone(), StreamLimits::default()).await;
    assert_eq!(out.summary.tests.len(), 2, "{:?} {:?}", out.summary.tests, out.summary.script_errors);
    assert!(all_passed(&out), "{:?}", out.summary.tests);
    assert_eq!(out.changes.runtime.set.get("who2"), Some(&json!("hooked")));
    // Scripts off (an untrusted collection): no hooks.
    c.write("hooked.yml", &hooked, None).ok();
    let mut inp = input(&c, "hooked.yml");
    inp.script.enabled = false;
    let out = run::run_item(inp, ItemOptions::default()).await;
    assert!(out.summary.tests.is_empty());
}

#[tokio::test]
async fn run_request_runs_another_request() {
    let addr = http_server().await;
    let (_d, c) = collection();
    c.write(
        "auth/login.yml",
        &json!({
            "info": { "name": "login", "type": "http" },
            "http": { "method": "GET", "url": format!("http://{addr}/json?user={{{{user}}}}") },
            "runtime": { "scripts": [{ "type": "after-response", "code": "bru.setVar('token', res.body.q)" }] }
        }),
        None,
    )
    .unwrap();
    c.write("ws.yml", &json!({ "info": { "name": "ws", "type": "websocket" }, "websocket": { "url": "ws://127.0.0.1:1" } }), None).unwrap();
    c.write(
        "loop.yml",
        &json!({
            "info": { "name": "loop", "type": "http" },
            "http": { "method": "GET", "url": format!("http://{addr}/json") },
            "runtime": { "scripts": [{ "type": "before-request", "code": "const r = await bru.runRequest('loop'); bru.setVar('depth', (bru.getVar('depth') || 0) + 1); if (r.message) bru.setVar('stopped', r.message);" }] }
        }),
        None,
    )
    .unwrap();
    let main = json!({
        "info": { "name": "main", "type": "http" },
        "http": { "method": "GET", "url": format!("http://{addr}/json?t={{{{token}}}}") },
        "runtime": { "scripts": [{ "type": "before-request", "code": "bru.setVar('user', 'ann');\nconst r = await bru.runRequest('auth/login');\nbru.setVar('status', r.status);\nconst w = await bru.runRequest('ws.yml');\nbru.setVar('ws', w.status);" }] }
    });
    let out = run_one(&c, "main.yml", main, StreamLimits::default()).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    let rt = out.summary.runtime_after.clone().unwrap();
    // The run request saw the caller's variable, and its own change came back.
    assert_eq!(rt.get("token"), Some(&json!("user=ann")));
    assert_eq!(rt.get("status"), Some(&json!(200)));
    assert_eq!(rt.get("ws"), Some(&json!("skipped")));
    assert_eq!(body_of(&out)["q"], "t=user=ann");

    // A request running itself stops at the depth limit instead of for ever.
    let out = run::run_item(input(&c, "loop.yml"), ItemOptions::default()).await;
    assert!(out.summary.error.is_none(), "{:?}", out.summary.error);
    let rt = out.summary.runtime_after.unwrap();
    assert!(rt.get("stopped").and_then(Value::as_str).is_some_and(|m| m.contains("嵌套")), "{rt:?}");
}

#[tokio::test]
async fn runner_judges_assertions_and_runs_streams() {
    let addr = http_server().await;
    let ws = ws_server().await;
    let (_d, c) = collection();
    c.write(
        "a.yml",
        &json!({ "info": { "name": "a", "type": "http", "seq": 1 }, "http": { "method": "GET", "url": format!("http://{addr}/json") }, "runtime": { "assertions": [assertion("res.status", "eq", "201")] } }),
        None,
    )
    .unwrap();
    c.write(
        "b.yml",
        &json!({
            "info": { "name": "b", "type": "websocket", "seq": 2 },
            "websocket": { "url": format!("ws://{ws}/"), "headers": [{ "name": "x-who", "value": "bob" }] },
            "runtime": { "assertions": [assertion("res.body[0]", "eq", "\"welcome\"")] }
        }),
        None,
    )
    .unwrap();
    c.write(
        "c.yml",
        &json!({ "info": { "name": "c", "type": "http", "seq": 3 }, "http": { "method": "GET", "url": format!("http://{addr}/json") }, "runtime": { "scripts": [{ "type": "tests", "code": "throw new Error('boom')" }] } }),
        None,
    )
    .unwrap();
    let make = || client();
    let opts = RunnerOptions { iterations: 1, ..Default::default() };
    let r = runner::run_collection(&c, &opts, None, Scopes::default(), true, &make, AuthHooks::default(), &|| false, &|_| {}).await.unwrap();
    let by_name = |n: &str| r.items.iter().find(|i| i.name == n).unwrap();
    assert!(!by_name("a").passed, "a failed assertion fails the request");
    assert_eq!(by_name("a").assertions.len(), 1);
    assert!(by_name("b").passed, "{:?}", by_name("b"));
    assert_eq!((by_name("b").kind.as_str(), by_name("b").messages), ("websocket", Some(1)));
    assert!(!by_name("c").passed && !by_name("c").script_errors.is_empty(), "a script error fails the request");
    assert_eq!((r.passed, r.failed, r.assertions_failed), (1, 2, 1));
    assert!(r.any_failed());
}
