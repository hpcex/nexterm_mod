use serde_json::json;

use super::*;
use crate::vars::Scopes;

fn ctx(root: Value, folders: Vec<Option<Value>>, item: Value) -> ItemContext {
    ItemContext { collection_dir: PathBuf::from("."), root, folders, item }
}

fn run(c: &ItemContext, base: &Scopes) -> Prepared {
    let d = draft(c).unwrap();
    let mut i = Interpolator::new(&scopes(c, base));
    finalize(&d, &mut i, &c.collection_dir).unwrap()
}

fn header<'a>(p: &'a Prepared, name: &str) -> Option<&'a str> {
    p.request.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// Bruno's own `encodeUrl` cases (`bruno-common/src/utils/url/index.spec.ts`).
#[test]
fn encode_url_matches_bruno() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("../../tests/encode_url.json")).unwrap();
    let mut failures = Vec::new();
    for c in &cases {
        let url = c["url"].as_str().unwrap();
        let expected = c["expected"].as_str().unwrap();
        let got = encode_url(url);
        if got != expected {
            failures.push(format!("{}: {url} -> {got} (expected {expected})", c["name"]));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn headers_auth_and_vars_merge_like_bruno() {
    let root = json!({ "request": {
        "headers": [{ "name": "X-Team", "value": "a" }, { "name": "Content-Type", "value": "text/x-root" }],
        "auth": { "type": "bearer", "token": "{{token}}" },
        "variables": [{ "name": "host", "value": "collection.example" }, { "name": "v", "value": "1" }]
    }});
    let folder = json!({ "request": { "auth": "inherit", "headers": [{ "name": "X-Team", "value": "b" }], "variables": [{ "name": "v", "value": "2" }] } });
    let item = json!({
        "http": { "method": "post", "url": "{{host}}/v{{v}}/:id?q={{q}}", "params": [{ "name": "id", "value": "42", "type": "path" }],
                  "headers": [{ "name": "X-Req", "value": "{{v}}" }, { "name": "X-Off", "value": "x", "disabled": true }],
                  "body": { "type": "json", "data": "{ // comment\n \"n\": \"{{$randomInt}}\" }" }, "auth": "inherit" },
        "runtime": { "variables": [{ "name": "q", "value": "a b" }] },
        "settings": { "encodeUrl": true }
    });
    let mut base = Scopes::default();
    base.environment.insert("token".into(), json!("T"));
    let p = run(&ctx(root, vec![Some(folder)], item), &base);
    assert_eq!(p.request.method, "POST");
    assert_eq!(p.request.url, "http://collection.example/v2/42?q=a%20b");
    assert_eq!(header(&p, "x-team"), Some("b"));
    assert_eq!(header(&p, "x-req"), Some("2"));
    assert!(header(&p, "x-off").is_none());
    // A content-type from the collection wins over the body's default.
    assert_eq!(header(&p, "content-type"), Some("text/x-root"));
    assert_eq!(header(&p, "authorization"), Some("Bearer T"));
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    let body = String::from_utf8(b.to_vec()).unwrap();
    assert!(body.starts_with("{ \n \"n\": \""), "{body}");
    assert!(p.unresolved.is_empty());
}

#[test]
fn folder_without_auth_stops_inheritance() {
    let root = json!({ "request": { "auth": { "type": "basic", "username": "u", "password": "p" } } });
    let item = json!({ "http": { "method": "GET", "url": "https://x", "auth": "inherit" } });
    // folder.yml without auth: Bruno reads it as "none".
    let p = run(&ctx(root.clone(), vec![Some(json!({ "info": { "name": "f" } }))], item.clone()), &Scopes::default());
    assert!(header(&p, "authorization").is_none());
    // No folder.yml: transparent.
    let p = run(&ctx(root.clone(), vec![None], item.clone()), &Scopes::default());
    assert_eq!(header(&p, "authorization"), Some("Basic dTpw"));
    // A request without auth key has none.
    let p = run(&ctx(root, vec![], json!({ "http": { "method": "GET", "url": "https://x" } })), &Scopes::default());
    assert!(header(&p, "authorization").is_none());
}

#[test]
fn apikey_query_and_header() {
    let item = |placement: &str| json!({ "http": { "method": "GET", "url": "https://x/a?b=1", "auth": { "type": "apikey", "key": "api key", "value": "{{k}}", "placement": placement } } });
    let mut base = Scopes::default();
    base.environment.insert("k".into(), json!("s&t"));
    let p = run(&ctx(json!({}), vec![], item("query")), &base);
    assert_eq!(p.request.url, "https://x/a?b=1&api+key=s%26t");
    let p = run(&ctx(json!({}), vec![], item("header")), &base);
    assert_eq!(header(&p, "api key"), Some("s&t"));
}

#[test]
fn bodies() {
    let mk = |body: Value| json!({ "http": { "method": "POST", "url": "x.test", "body": body } });
    let p = run(&ctx(json!({}), vec![], mk(json!({ "type": "form-urlencoded", "data": [{ "name": "a b", "value": "1&2" }, { "name": "off", "value": "x", "disabled": true }] }))), &Scopes::default());
    assert_eq!(p.request.url, "http://x.test");
    assert_eq!(header(&p, "content-type"), Some("application/x-www-form-urlencoded"));
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    assert_eq!(&b[..], b"a+b=1%262");
    let p = run(&ctx(json!({}), vec![], mk(json!({ "type": "multipart-form", "data": [{ "name": "f", "type": "text", "value": "v" }] }))), &Scopes::default());
    let ct = header(&p, "content-type").unwrap().to_string();
    assert!(ct.starts_with("multipart/form-data; boundary="));
    let boundary = ct.split("boundary=").nth(1).unwrap();
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    assert_eq!(String::from_utf8(b.to_vec()).unwrap(), format!("--{boundary}\r\nContent-Disposition: form-data; name=\"f\"\r\n\r\nv\r\n--{boundary}--\r\n"));
    // Variants: the selected one.
    let p = run(&ctx(json!({}), vec![], mk(json!([{ "title": "a", "body": { "type": "text", "data": "A" } }, { "title": "b", "selected": true, "body": { "type": "text", "data": "B" } }]))), &Scopes::default());
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    assert_eq!(&b[..], b"B");
    assert_eq!(header(&p, "content-type"), Some("text/plain"));
    // None: no content type.
    let p = run(&ctx(json!({}), vec![], json!({ "http": { "method": "GET", "url": "https://x" } })), &Scopes::default());
    assert!(header(&p, "content-type").is_none());
}

#[test]
fn graphql() {
    let item = json!({ "info": { "type": "graphql" }, "graphql": { "url": "https://g/graphql", "body": { "query": "query { user(id: \"{{id}}\") { name } }", "variables": "{ \"x\": {{n}} } // c" } } });
    let mut base = Scopes::default();
    base.runtime.insert("id".into(), json!("7"));
    base.runtime.insert("n".into(), json!(3));
    let p = run(&ctx(json!({}), vec![], item), &base);
    assert_eq!(p.request.method, "POST");
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    let v: Value = serde_json::from_slice(b).unwrap();
    assert_eq!(v["query"], "query { user(id: \"7\") { name } }");
    assert_eq!(v["variables"], json!({ "x": 3 }));
}

#[test]
fn graphql_get_goes_in_the_query_string() {
    let item = json!({ "info": { "type": "graphql" }, "graphql": { "method": "GET", "url": "https://g/graphql?v=1&query=old", "body": { "query": "query Q { user(id: \"{{id}}\") { name } }", "variables": "{ \"x\": {{n}} }" } } });
    let mut base = Scopes::default();
    base.runtime.insert("id".into(), json!("7"));
    base.runtime.insert("n".into(), json!(3));
    let p = run(&ctx(json!({}), vec![], item.clone()), &base);
    assert_eq!(p.request.method, "GET");
    assert!(matches!(p.request.body, RequestBody::Empty));
    assert!(matches!(p.view.body, BodyView::None));
    assert!(header(&p, "content-type").is_none());
    let url = url::Url::parse(&p.request.url).unwrap();
    let q: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    assert_eq!(
        q,
        [("v".to_string(), "1".to_string()), ("query".into(), "query Q { user(id: \"7\") { name } }".into()), ("variables".into(), "{\"x\":3}".into())]
    );
    // No variables: no `variables` parameter.
    let mut no_vars = item;
    no_vars["graphql"]["body"]["variables"] = json!("");
    let p = run(&ctx(json!({}), vec![], no_vars), &base);
    assert!(!p.request.url.contains("variables="), "{}", p.request.url);
}

#[test]
fn remaining_auth_is_interpolated() {
    let item = json!({ "http": { "method": "GET", "url": "https://x", "auth": { "type": "digest", "username": "{{u}}", "password": "p" } } });
    let mut base = Scopes::default();
    base.environment.insert("u".into(), json!("me"));
    let p = run(&ctx(json!({}), vec![], item), &base);
    assert_eq!(p.auth["username"], "me");
    assert!(header(&p, "authorization").is_none());
}

#[test]
fn helpers() {
    assert_eq!(decomment_json("{\"a\": \"// not\", /* x */ \"b\": 1 // y\n}"), "{\"a\": \"// not\",  \"b\": 1 \n}");
    assert!(has_explicit_scheme("https://a"));
    assert!(!has_explicit_scheme("localhost:8080/x"));
    assert!(!has_explicit_scheme("1http://a"));
    assert_eq!(apply_path_params("https://h/users/:id/Items(:key)", &[
        Param { name: "id".into(), value: "5".into(), kind: "path".into(), disabled: false },
        Param { name: "key".into(), value: "'k'".into(), kind: "path".into(), disabled: false },
    ]).unwrap(), "https://h/users/5/Items('k')");
    assert_eq!(set_query_param("https://h/p?a=1&b=2#f", "a", "x y"), "https://h/p?b=2&a=x+y#f");
    let w = wsse_header("u", "p");
    assert!(w.starts_with("UsernameToken Username=\"u\", PasswordDigest=\""));
}

#[test]
fn untrusted_collections_upload_only_their_own_files() {
    let base = tempfile::tempdir().unwrap();
    let coll = base.path().join("coll");
    std::fs::create_dir_all(coll.join("data")).unwrap();
    std::fs::write(coll.join("data/a.txt"), b"inside").unwrap();
    std::fs::write(base.path().join("secret.txt"), b"outside").unwrap();
    let outside = base.path().join("secret.txt").to_string_lossy().into_owned();
    let file_body = |p: &str| json!({ "http": { "method": "POST", "url": "x.test", "body": { "type": "file", "data": [{ "filePath": p, "contentType": "", "selected": true }] } } });
    let part_body = |p: &str| json!({ "http": { "method": "POST", "url": "x.test", "body": { "type": "multipart-form", "data": [{ "name": "f", "type": "file", "value": [p] }] } } });
    let prepare = |item: Value, confine: bool| {
        let c = ItemContext { collection_dir: coll.clone(), root: json!({}), folders: vec![], item };
        let mut d = draft(&c).unwrap();
        d.confine_files = confine;
        let mut i = Interpolator::new(&scopes(&c, &Scopes::default()));
        finalize(&d, &mut i, &c.collection_dir)
    };
    // Trusted: any path, as Bruno does.
    assert!(prepare(file_body(&outside), false).is_ok());
    assert!(prepare(part_body("../secret.txt"), false).is_ok());
    // Untrusted: only files inside the collection folder.
    for item in [file_body(&outside), file_body("../secret.txt"), part_body(&outside), part_body("../secret.txt")] {
        let err = prepare(item, true).unwrap_err().to_string();
        assert!(err.contains("集合未受信任"), "{err}");
    }
    let p = prepare(part_body("data/a.txt"), true).unwrap();
    let RequestBody::Bytes(b) = &p.request.body else { panic!() };
    assert!(String::from_utf8_lossy(b).contains("inside"));
    assert!(prepare(file_body("data/a.txt"), true).is_ok());
}
