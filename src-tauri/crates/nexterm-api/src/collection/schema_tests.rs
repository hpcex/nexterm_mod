//! Files Nexterm writes, validated against the OpenCollection JSON Schema
//! (`tests/opencollection/opencollection.schema.json`, `@opencollection/schema` 0.16.1, MIT; see
//! the LICENSE.txt next to it). Each file on disk is one definition of the schema: the root file
//! the schema itself, `folder.yml` `Folder`, a request file `HttpRequest` / `GraphQLRequest` /
//! `GrpcRequest` / `WebSocketRequest`, an environment `Environment`.
//!
//! The schema only uses `type`, `properties`, `additionalProperties`, `required`, `enum`,
//! `const`, `oneOf`, `items` and local `$ref`s, so a small validator does (no new dependency).

use serde_json::{json, Value};

use super::*;

const SCHEMA: &str = include_str!("../../tests/opencollection/opencollection.schema.json");

fn type_ok(t: &str, v: &Value) -> bool {
    match t {
        "object" => v.is_object(),
        "array" => v.is_array(),
        "string" => v.is_string(),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        "number" => v.is_number(),
        "integer" => v.as_i64().is_some() || v.as_u64().is_some() || v.as_f64().is_some_and(|f| f.fract() == 0.0),
        _ => true,
    }
}

/// Errors of `v` against `schema` (empty: valid).
fn check(root: &Value, schema: &Value, v: &Value, at: &str, errs: &mut Vec<String>) {
    if let Some(r) = schema.get("$ref").and_then(Value::as_str) {
        let target = r.strip_prefix('#').and_then(|p| root.pointer(p)).unwrap_or_else(|| panic!("unknown $ref {r}"));
        check(root, target, v, at, errs);
    }
    match schema.get("type") {
        Some(Value::String(t)) if !type_ok(t, v) => errs.push(format!("{at}: not {t}: {v}")),
        Some(Value::Array(ts)) if !ts.iter().filter_map(Value::as_str).any(|t| type_ok(t, v)) => errs.push(format!("{at}: not any of {ts:?}")),
        _ => {}
    }
    if let Some(c) = schema.get("const") {
        if c != v {
            errs.push(format!("{at}: {v} is not {c}"));
        }
    }
    if let Some(Value::Array(e)) = schema.get("enum") {
        if !e.contains(v) {
            errs.push(format!("{at}: {v} not in {e:?}"));
        }
    }
    if let Some(o) = v.as_object() {
        let props = schema.get("properties").and_then(Value::as_object);
        if let Some(Value::Array(req)) = schema.get("required") {
            for r in req.iter().filter_map(Value::as_str) {
                if !o.contains_key(r) {
                    errs.push(format!("{at}: missing {r}"));
                }
            }
        }
        for (k, x) in o {
            match props.and_then(|p| p.get(k)) {
                Some(s) => check(root, s, x, &format!("{at}/{k}"), errs),
                None => match schema.get("additionalProperties") {
                    Some(Value::Bool(false)) => errs.push(format!("{at}: unexpected key {k}")),
                    Some(s @ Value::Object(_)) => check(root, s, x, &format!("{at}/{k}"), errs),
                    _ => {}
                },
            }
        }
    }
    if let (Some(a), Some(items)) = (v.as_array(), schema.get("items")) {
        for (i, x) in a.iter().enumerate() {
            check(root, items, x, &format!("{at}/{i}"), errs);
        }
    }
    if let Some(Value::Array(branches)) = schema.get("oneOf") {
        let results: Vec<Vec<String>> = branches
            .iter()
            .map(|b| {
                let mut e = Vec::new();
                check(root, b, v, at, &mut e);
                e
            })
            .collect();
        let ok = results.iter().filter(|e| e.is_empty()).count();
        if ok != 1 {
            let closest = results.iter().min_by_key(|e| e.len()).cloned().unwrap_or_default();
            errs.push(format!("{at}: matches {ok} of oneOf (closest branch: {})", closest.join("; ")));
        }
    }
    for key in ["anyOf", "allOf", "not", "if", "patternProperties"] {
        assert!(schema.get(key).is_none(), "the validator does not know `{key}` (used at {at})");
    }
}

fn validate(schema: &Value, def: Option<&str>, v: &Value) -> Vec<String> {
    let s = match def {
        Some(d) => schema.pointer(&format!("/$defs/{d}")).unwrap_or_else(|| panic!("no definition {d}")),
        None => schema,
    };
    let mut errs = Vec::new();
    check(schema, s, v, "", &mut errs);
    errs
}

fn definition_of(rel: &str, json: &Value) -> Option<&'static str> {
    match file_kind(rel) {
        FileKind::Collection => None,
        FileKind::Folder => Some("Folder"),
        FileKind::Environment => Some("Environment"),
        _ => Some(match json.pointer("/info/type").and_then(Value::as_str) {
            Some("graphql") => "GraphQLRequest",
            Some("grpc") => "GrpcRequest",
            Some("websocket") => "WebSocketRequest",
            _ => "HttpRequest",
        }),
    }
}

#[test]
fn the_validator_finds_problems() {
    let schema: Value = serde_json::from_str(SCHEMA).unwrap();
    assert!(validate(&schema, Some("Folder"), &json!({ "info": { "name": "f", "type": "folder", "seq": 1 } })).is_empty());
    assert!(!validate(&schema, Some("Folder"), &json!({ "info": { "name": "f", "type": "http" } })).is_empty());
    assert!(!validate(&schema, Some("Folder"), &json!({ "info": { "name": "f" }, "extra": 1 })).is_empty());
    assert!(!validate(&schema, Some("Environment"), &json!({ "variables": [] })).is_empty());
    assert!(!validate(&schema, Some("HttpRequest"), &json!({ "http": { "auth": "none?" } })).is_empty());
}

#[test]
fn written_files_follow_the_opencollection_schema() {
    let schema: Value = serde_json::from_str(SCHEMA).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("svc"), "订单服务").unwrap();

    // Collection: request defaults, proto files, proxy, client certificates, docs.
    c.write(
        ROOT_FILE,
        &json!({
            "config": {
                "protobuf": { "protoFiles": [{ "type": "file", "path": "protos/a.proto" }], "importPaths": [{ "path": "protos" }] },
                "proxy": { "inherit": false, "config": { "protocol": "socks5", "hostname": "proxy.local", "port": 1080, "auth": { "username": "u", "password": "p" }, "bypassProxy": "localhost" } },
                "clientCertificates": [{ "domain": "*.corp", "type": "pem", "certificateFilePath": "c.pem", "privateKeyFilePath": "k.pem" }]
            },
            "request": {
                "headers": [{ "name": "X-Team", "value": "a" }],
                "auth": { "type": "bearer", "token": "{{token}}" },
                "variables": [{ "name": "host", "value": "example.com" }, { "name": "region", "value": [{ "title": "eu", "value": "eu-1" }, { "title": "us", "selected": true, "value": "us-1" }] }],
                "scripts": [{ "type": "before-request", "code": "bru.setVar('a', 1)" }],
                "settings": { "http": { "httpVersion": "auto" } }
            },
            "docs": "# Orders"
        }),
        None,
    )
    .unwrap();

    let folder = c.create_folder("", "users").unwrap();
    let folder_file = join_rel(&folder, FOLDER_FILE);
    let mut fj = c.read(&folder_file).unwrap().node.to_json();
    fj["request"]["headers"] = json!([{ "name": "X-F", "value": "1" }]);
    fj["docs"] = json!("folder docs");
    c.write(&folder_file, &fj, None).unwrap();

    let http = c.create_request(&folder, "Create user", ItemKind::Http).unwrap();
    let mut j = c.read(&http).unwrap().node.to_json();
    j["info"]["tags"] = json!(["smoke"]);
    j["http"]["method"] = json!("POST");
    j["http"]["url"] = json!("{{host}}/users/:id?verbose=1");
    j["http"]["params"] = json!([{ "name": "verbose", "value": "1", "type": "query" }, { "name": "id", "value": "7", "type": "path" }]);
    j["http"]["headers"] = json!([{ "name": "Accept", "value": "application/json" }]);
    j["http"]["body"] = json!([{ "title": "Default", "body": { "type": "json", "data": "{\"a\":1}" } }, { "title": "Other", "selected": true, "body": { "type": "form-urlencoded", "data": [{ "name": "a", "value": "1" }] } }]);
    j["http"]["auth"] = json!({ "type": "basic", "username": "u", "password": "{{pw}}" });
    j["runtime"] = json!({
        "variables": [{ "name": "local", "value": { "type": "number", "data": "5" } }],
        "scripts": [{ "type": "tests", "code": "test('ok', () => expect(res.status).to.equal(200))" }],
        "assertions": [{ "expression": "res.status", "operator": "eq", "value": "200" }],
        "actions": [{ "type": "set-variable", "phase": "after-response", "selector": { "expression": "res.body.id", "method": "jsonq" }, "variable": { "name": "id", "scope": "runtime" } }]
    });
    j["settings"]["omitHeaders"] = json!(["User-Agent"]);
    j["docs"] = json!("Creates a user.");
    c.write(&http, &j, None).unwrap();

    let gql = c.create_request(&folder, "Me", ItemKind::Graphql).unwrap();
    let mut g = c.read(&gql).unwrap().node.to_json();
    g["graphql"]["url"] = json!("https://g/graphql");
    g["graphql"]["body"] = json!({ "query": "query { me { id } }", "variables": "{}" });
    c.write(&gql, &g, None).unwrap();

    let grpc = c.create_request("", "Get", ItemKind::Grpc).unwrap();
    let mut r = c.read(&grpc).unwrap().node.to_json();
    r["grpc"]["url"] = json!("grpc://localhost:50051");
    r["grpc"]["method"] = json!("/api.Svc/Get");
    r["grpc"]["protoFilePath"] = json!("protos/a.proto");
    r["grpc"]["metadata"] = json!([{ "name": "x-id", "value": "1" }]);
    r["grpc"]["message"] = json!([{ "title": "message 1", "message": "{}" }]);
    c.write(&grpc, &r, None).unwrap();

    let ws = c.create_request("", "Stream", ItemKind::Websocket).unwrap();
    let mut w = c.read(&ws).unwrap().node.to_json();
    w["websocket"]["url"] = json!("wss://echo.example/ws");
    w["websocket"]["headers"] = json!([{ "name": "Sec-WebSocket-Protocol", "value": "chat" }]);
    w["websocket"]["message"] = json!([{ "title": "hello", "selected": true, "message": { "type": "json", "data": "{}" } }]);
    c.write(&ws, &w, None).unwrap();
    let copy = c.duplicate(&ws).unwrap();

    let env = c.create_environment("dev").unwrap();
    c.write(
        &env,
        &json!({
            "name": "dev",
            "color": "#ff0000",
            "variables": [
                { "name": "host", "value": "dev.example.com" },
                { "name": "token", "secret": true },
                { "name": "tier", "value": [{ "title": "free", "value": "f" }, { "title": "paid", "selected": true, "value": { "type": "boolean", "data": "true" } }] }
            ],
            "dotEnvFilePath": ".env.dev"
        }),
        None,
    )
    .unwrap();
    let prod = c.create_environment("prod").unwrap();
    c.write(&prod, &json!({ "name": "prod", "extends": "dev" }), None).unwrap();

    let mut failures = Vec::new();
    for rel in [ROOT_FILE.to_string(), join_rel(&folder, FOLDER_FILE), http, gql, grpc, ws, copy, env, prod] {
        let json = c.read(&rel).unwrap().node.to_json();
        let errs = validate(&schema, definition_of(&rel, &json), &json);
        if !errs.is_empty() {
            failures.push(format!("{rel}:\n  {}", errs.join("\n  ")));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
