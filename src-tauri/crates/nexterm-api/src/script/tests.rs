//! Real JavaScript through the QuickJS runtime. Most API checks are `test()` calls inside the
//! scripts themselves; [`all_pass`] reports the failing ones.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::*;
use crate::http::{CookieJar, HttpResponse, ResponseBody};
use crate::model::{ActionSelector, ActionVariable, Body};
use crate::prepare::{self, ItemContext};
use crate::vars::{Interpolator, Scopes};

fn env() -> ScriptEnv {
    ScriptEnv { collection_name: "Coll".into(), request_name: "Create user".into(), env_name: Some("dev".into()), ..Default::default() }
}

fn block(code: &str) -> Vec<(ScriptOrigin, String)> {
    vec![(ScriptOrigin::request("users/create.yml"), code.to_string())]
}

fn json_response(status: u16, body: Value) -> ResponseView {
    ResponseView {
        status,
        status_text: if status == 200 { "OK".into() } else { "Not Found".into() },
        headers: vec![("Content-Type".into(), "application/json; charset=utf-8".into()), ("X-Id".into(), "1".into())],
        body: body.to_string().into_bytes(),
        body_size: body.to_string().len() as u64,
        response_time_ms: 12.5,
        url: "https://api.test/users".into(),
        ..Default::default()
    }
}

fn all_pass(out: &ScriptOutcome) {
    assert!(out.error.is_none(), "script error: {}", out.error.as_ref().unwrap());
    let failed: Vec<String> = out.tests.iter().filter(|t| !t.passed).map(|t| format!("{}: {}", t.name, t.error.clone().unwrap_or_default())).collect();
    assert!(failed.is_empty(), "failed tests:\n{}", failed.join("\n"));
    assert!(!out.tests.is_empty(), "no tests ran");
}

async fn after(code: &str, resp: &ResponseView, env: &ScriptEnv, hooks: &ScriptHooks) -> ScriptOutcome {
    run_after_response(&block(code), &RequestInfo::default(), resp, env, hooks).await
}

fn item_ctx(item: Value) -> ItemContext {
    ItemContext { collection_dir: PathBuf::from("."), root: json!({}), folders: vec![], item }
}

// ---------------------------------------------------------------- res

#[tokio::test]
async fn response_api() {
    let body = json!({ "items": [{ "id": 1, "tags": [{ "id": "a" }] }, { "id": 2 }], "user": { "name": "x" } });
    let mut resp = json_response(200, body);
    resp.headers.push(("Set-Cookie".into(), "a=1".into()));
    resp.headers.push(("set-cookie".into(), "b=2".into()));
    let out = after(
        r#"
        test('fields', () => {
          expect(res.status).to.equal(200);
          expect(res.statusText).to.equal('OK');
          expect(res.responseTime).to.equal(12.5);
          expect(res.url).to.equal('https://api.test/users');
          expect(res.headers['content-type']).to.equal('application/json; charset=utf-8');
          expect(res.headers['set-cookie']).to.eql(['a=1', 'b=2']);
          expect(res.body.user.name).to.equal('x');
        });
        test('getters', () => {
          expect(res.getStatus()).to.equal(200);
          expect(res.getStatusText()).to.equal('OK');
          expect(res.getHeader('X-ID')).to.equal('1');
          expect(res.getHeader(5)).to.equal(null);
          expect(res.getHeaders()['x-id']).to.equal('1');
          expect(res.getBody().items).to.have.lengthOf(2);
          expect(res.getResponseTime()).to.equal(12.5);
          expect(res.getUrl()).to.equal('https://api.test/users');
        });
        test('query', () => {
          expect(res('user.name')).to.equal('x');
          expect(res('items.id')).to.eql([1, 2]);
          expect(res('..id')).to.eql([1, 'a', 2]);
          expect(res('items[0].id')).to.equal(1);
          expect(res('items[?].id', (i) => i.id > 1)).to.eql([2]);
          expect(res('items[?]', { id: 2 })).to.eql([{ id: 2 }]);
          expect(res('nope.deeper')).to.equal(undefined);
        });
        test('headerList', () => {
          expect(res.headerList.get('Content-Type')).to.equal('application/json; charset=utf-8');
          expect(res.headerList.has('x-id', '1')).to.equal(true);
          expect(res.headerList.count()).to.equal(3);
          expect(() => res.headerList.add('a', 'b')).to.throw('HeaderList is read-only');
        });
        test('size', () => {
          const s = res.getSize();
          expect(s.body).to.equal(JSON.stringify(res.getBody()).length);
          expect(s.total).to.equal(s.header + s.body);
        });
        test('setBody', () => {
          res.setBody({ replaced: true });
          expect(res.getBody()).to.eql({ replaced: true });
          expect(res.body.user.name).to.equal('x');
          expect(res.getSize().body).to.equal(17);
        });
        "#,
        &resp,
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    assert_eq!(out.response_body, Some(json!({ "replaced": true })));
}

#[tokio::test]
async fn response_text_and_json_parsing() {
    let mut resp = json_response(200, json!({ "a": 1 }));
    resp.parse_json = false;
    let out = after("test('text', () => expect(res.body).to.equal('{\"a\":1}'));", &resp, &env(), &ScriptHooks::default()).await;
    all_pass(&out);
    // A body that is not JSON stays text; GBK is decoded by charset.
    let gbk = ResponseView {
        status: 200,
        headers: vec![("Content-Type".into(), "text/plain; charset=gbk".into())],
        body: vec![0xC4, 0xE3, 0xBA, 0xC3],
        ..Default::default()
    };
    assert_eq!(gbk.text(), "你好");
    let out = after("test('gbk', () => expect(res.getBody()).to.equal('你好'));", &gbk, &env(), &ScriptHooks::default()).await;
    all_pass(&out);
    assert_eq!(json_response(200, json!({ "a": [1] })).to_json()["data"], json!({ "a": [1] }));
}

// ---------------------------------------------------------------- req

#[tokio::test]
async fn request_api_before_request() {
    let item = json!({
        "info": { "name": "Create user" },
        "http": {
            "method": "post",
            "url": "{{base}}/users/:id?x=1",
            "params": [{ "name": "id", "value": "42", "type": "path" }],
            "headers": [{ "name": "X-Remove", "value": "r" }, { "name": "X-Keep", "value": "k" }],
            "body": { "type": "json", "data": "{ // c\n \"name\": \"a\" }" },
            "auth": { "type": "bearer", "token": "{{token}}" }
        },
        "settings": { "timeout": 5000 }
    });
    let ctx = item_ctx(item);
    let mut draft = prepare::draft(&ctx).unwrap();
    let out = run_before_request(
        &block(
            r#"
            test('url', () => expect(req.getUrl()).to.equal('{{base}}/users/:id?x=1'));
            test('props', () => { expect(req.url).to.equal(req.getUrl()); expect(req.method).to.equal('POST'); expect(req.body).to.eql({ name: 'a' }); });
            test('method', () => expect(req.getMethod()).to.equal('POST'));
            test('auth header', () => expect(req.getHeader('Authorization')).to.equal('Bearer {{token}}'));
            test('auth mode', () => expect(req.getAuthMode()).to.equal('bearer'));
            test('content type', () => expect(req.getHeader('content-type')).to.equal('application/json'));
            test('body', () => { expect(req.getBody()).to.eql({ name: 'a' }); expect(req.getBody({ raw: true })).to.include('"name"'); });
            test('name', () => expect(req.getName()).to.equal('Create user'));
            test('path params', () => expect(req.getPathParams()).to.eql([{ name: 'id', value: '42', type: 'path' }]));
            test('url parts', () => { expect(req.getHost()).to.equal('{{base}}'); expect(req.getPath()).to.equal('/users/42'); expect(req.getQueryString()).to.equal('x=1'); });
            test('timeout', () => expect(req.getTimeout()).to.equal(5000));
            test('mode', () => expect(req.getExecutionMode()).to.equal('standalone'));
            test('headers copy', () => { const h = req.getHeaders(); h['X-Keep'] = 'changed'; expect(req.getHeader('X-Keep')).to.equal('k'); });
            test('headerList', () => { expect(req.headerList.get('x-keep')).to.equal('k'); expect(req.headerList.has('AUTHORIZATION')).to.equal(true); });
            req.setUrl('{{base}}/v2/users');
            req.setMethod('put');
            req.setHeader('X-Trace', 'abc');
            req.deleteHeader('X-Remove');
            req.headerList.upsert('x-up', '1');
            req.setBody({ name: 'b', n: 2 });
            req.setTimeout(1234);
            req.setMaxRedirects(0);
            req.disableParsingResponseJson();
            test('after set', () => { expect(req.getBody()).to.eql({ name: 'b', n: 2 }); expect(req.getHeader('x-up')).to.equal('1'); });
            "#,
        ),
        &mut draft,
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    assert_eq!(draft.url, "{{base}}/v2/users");
    assert_eq!(draft.method, "PUT");
    assert_eq!(draft.header("X-Trace"), Some("abc"));
    assert_eq!(draft.header("x-up"), Some("1"));
    assert_eq!(draft.header("X-Keep"), Some("k"));
    assert!(draft.header("X-Remove").is_none());
    assert!(draft.settings.omit_headers.contains(&"x-remove".to_string()));
    assert_eq!(draft.body, Body::Raw { kind: "json".into(), data: r#"{"name":"b","n":2}"#.into() });
    assert_eq!(draft.settings.timeout_ms, 1234);
    assert_eq!(draft.settings.max_redirects, 0);
    assert!(!draft.settings.follow_redirects);
    assert!(out.disable_response_json);
    // The bearer header moved onto the request; finalize interpolates it.
    assert_eq!(draft.auth, Value::Null);
    let mut scopes = Scopes::default();
    scopes.environment.insert("base".into(), json!("https://api.test"));
    scopes.environment.insert("token".into(), json!("T"));
    let p = prepare::finalize(&draft, &mut Interpolator::new(&scopes), &ctx.collection_dir).unwrap();
    assert_eq!(p.request.url, "https://api.test/v2/users");
    assert!(p.request.headers.contains(&("Authorization".into(), "Bearer T".into())));
}

#[tokio::test]
async fn request_form_graphql_and_binary_bodies() {
    let mut form = prepare::draft(&item_ctx(json!({ "http": { "method": "POST", "url": "http://h", "body": { "type": "form-urlencoded", "data": [{ "name": "a", "value": "1" }] } } }))).unwrap();
    let out = run_before_request(
        &block("test('form', () => expect(req.getBody()).to.eql([{ name: 'a', value: '1', enabled: true }])); req.setBody({ a: '2', b: ['x', 'y'] });"),
        &mut form,
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    let fields: Vec<(String, String)> = match &form.body {
        Body::FormUrlEncoded(f) => f.iter().map(|k| (k.name.clone(), k.value.clone())).collect(),
        other => panic!("{other:?}"),
    };
    assert_eq!(fields, [("a".into(), "2".into()), ("b".into(), "x".into()), ("b".into(), "y".into())]);

    let mut gql = prepare::draft(&item_ctx(json!({ "graphql": { "url": "http://h", "body": { "query": "{ a }", "variables": "" } } }))).unwrap();
    let out = run_before_request(
        &block("test('gql', () => expect(req.getBody()).to.eql({ query: '{ a }', variables: '{}' })); req.setBody({ query: '{ b }', variables: { id: 1 } });"),
        &mut gql,
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    assert_eq!(gql.body, Body::Graphql { query: "{ b }".into(), variables: r#"{"id":1}"#.into() });

    let mut raw = prepare::draft(&item_ctx(json!({ "http": { "method": "POST", "url": "http://h", "body": { "type": "text", "data": "x" } } }))).unwrap();
    let out = run_before_request(&block("req.setBody(Buffer.from('héllo'));"), &mut raw, &env(), &ScriptHooks::default()).await;
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(raw.body, Body::Raw { kind: "text".into(), data: "héllo".into() });

    // No code: nothing runs, nothing changes.
    let mut untouched = raw.clone();
    let out = run_before_request(&block("  \n "), &mut untouched, &env(), &ScriptHooks::default()).await;
    assert_eq!(out, ScriptOutcome::default());
    assert_eq!(untouched.headers, raw.headers);
}

#[tokio::test]
async fn request_after_response_sees_the_sent_request() {
    let ctx = item_ctx(json!({ "http": { "method": "POST", "url": "{{base}}/v2", "body": { "type": "json", "data": "{\"q\":\"{{v}}\"}" } } }));
    let draft = prepare::draft(&ctx).unwrap();
    let mut scopes = Scopes::default();
    scopes.runtime.insert("base".into(), json!("http://api.test"));
    scopes.runtime.insert("v".into(), json!("1"));
    let prepared = prepare::finalize(&draft, &mut Interpolator::new(&scopes), &ctx.collection_dir).unwrap();
    let info = RequestInfo::from_prepared(&prepared, &draft);
    let out = run_after_response(
        &block("test('sent', () => { expect(req.getUrl()).to.equal('http://api.test/v2'); expect(req.getBody()).to.eql({ q: '1' }); expect(req.getMethod()).to.equal('POST'); });"),
        &info,
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
}

// ---------------------------------------------------------------- bru

fn var_env() -> ScriptEnv {
    let mut e = env();
    let s = &mut e.scopes;
    s.global.insert("g".into(), json!("G"));
    s.collection.insert("c".into(), json!("C"));
    s.collection.insert("base".into(), json!("https://api.test"));
    s.environment.insert("e".into(), json!("E"));
    s.environment.insert("url".into(), json!("{{base}}/x"));
    s.folder.insert("f".into(), json!("F"));
    s.request.insert("r".into(), json!("R"));
    s.runtime.insert("rt".into(), json!("1"));
    s.runtime.insert("num".into(), json!(7.0));
    s.process_env.insert("TOKEN".into(), json!("secret"));
    e
}

#[tokio::test]
async fn bru_variables() {
    let out = after(
        r#"
        test('env', () => {
          expect(bru.getEnvName()).to.equal('dev');
          expect(bru.getEnvVar('e')).to.equal('E');
          expect(bru.getEnvVar('url')).to.equal('https://api.test/x');
          expect(bru.hasEnvVar('e')).to.equal(true);
          expect(bru.getAllEnvVars()).to.have.property('url', '{{base}}/x');
        });
        test('scopes', () => {
          expect(bru.getGlobalEnvVar('g')).to.equal('G');
          expect(bru.hasGlobalEnvVar('g')).to.equal(true);
          expect(bru.getCollectionVar('c')).to.equal('C');
          expect(bru.getFolderVar('f')).to.equal('F');
          expect(bru.getRequestVar('r')).to.equal('R');
          expect(bru.getVar('rt')).to.equal('1');
          expect(bru.getVar('num')).to.equal(7);
          expect(bru.getProcessEnv('TOKEN')).to.equal('secret');
        });
        test('interpolate', () => {
          expect(bru.interpolate('{{base}}/{{e}}-{{process.env.TOKEN}}')).to.equal('https://api.test/E-secret');
          expect(bru.interpolate({ a: '{{g}}', n: 1 })).to.eql({ a: 'G', n: 1 });
          expect(Number(bru.interpolate('{{$randomInt}}'))).to.be.a('number');
          expect(bru.interpolate('{{missingVar}}')).to.equal('{{missingVar}}');
        });
        test('names', () => {
          expect(bru.getCollectionName()).to.equal('Coll');
          expect(bru.isSafeMode()).to.equal(true);
        });
        bru.setVar('obj', { a: 1 });
        bru.setVar('n', 5);
        bru.setVar('lit', '{{$randomFirstName}}');
        bru.setEnvVar('token', 'T2', { persist: true });
        bru.setEnvVar('tmp', 'x');
        bru.deleteEnvVar('e');
        bru.setCollectionVar('c2', 'cc');
        bru.setGlobalEnvVar('g2', true);
        bru.deleteVar('rt');
        test('copies', () => { const o = bru.getVar('obj'); o.a = 2; expect(bru.getVar('obj').a).to.equal(1); });
        test('invalid name', () => {
          expect(() => bru.setVar('a b', 1)).to.throw('Variable name: "a b" contains invalid characters!');
          expect(() => bru.setVar('', 1)).to.throw('Creating a variable without specifying a name is not allowed.');
        });
        test('missing', () => { expect(bru.getVar('nope')).to.equal(undefined); expect(bru.hasVar('nope')).to.equal(false); });
        test('all vars', () => expect(Object.keys(bru.getAllVars()).sort()).to.eql(['lit', 'n', 'num', 'obj']));
        test('collection', () => { expect(bru.hasCollectionVar('c2')).to.equal(true); expect(bru.getAllCollectionVars().c2).to.equal('cc'); });
        "#,
        &json_response(200, json!({})),
        &var_env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    let c = &out.changes;
    assert_eq!(c.runtime.set.get("obj"), Some(&json!({ "a": 1 })));
    assert_eq!(c.runtime.set.get("n"), Some(&json!(5)));
    assert_eq!(c.runtime.set.get("lit"), Some(&json!("{{$randomFirstName}}")));
    assert!(!c.runtime.set.contains_key("num"), "7.0 and 7 are the same number");
    assert_eq!(c.runtime.deleted, ["rt"]);
    assert_eq!(c.environment.set.get("token"), Some(&json!("T2")));
    assert_eq!(c.environment.set.get("tmp"), Some(&json!("x")));
    assert_eq!(c.environment.deleted, ["e"]);
    assert_eq!(c.persist, ["token"]);
    assert_eq!(c.collection.set.get("c2"), Some(&json!("cc")));
    assert_eq!(c.global.set.get("g2"), Some(&json!(true)));
    assert!(out.unresolved.contains(&"missingVar".to_string()), "{:?}", out.unresolved);
    assert!(out.unresolved.contains(&"nope".to_string()), "{:?}", out.unresolved);
    // Applying the changes gives the scopes the script left.
    let mut scopes = var_env().scopes;
    c.apply_to(&mut scopes);
    assert_eq!(scopes.runtime.get("n"), Some(&json!(5)));
    assert!(!scopes.environment.contains_key("e"));
}

#[test]
fn var_changes_merge() {
    let mut a = VarChanges::default();
    a.runtime.set.insert("x".into(), json!(1));
    a.runtime.deleted.push("y".into());
    let mut b = VarChanges::default();
    b.runtime.deleted.push("x".into());
    b.runtime.set.insert("y".into(), json!(2));
    b.persist.push("t".into());
    a.merge(&b);
    assert_eq!(a.runtime.set.get("y"), Some(&json!(2)));
    assert_eq!(a.runtime.deleted, ["x"]);
    assert_eq!(a.persist, ["t"]);
    let mut s = Scopes::default();
    s.runtime.insert("x".into(), json!(0));
    a.apply_to(&mut s);
    assert_eq!(s.runtime.get("y"), Some(&json!(2)));
    assert!(!s.runtime.contains_key("x"));
}

#[tokio::test]
async fn flow_control() {
    let mut draft = prepare::draft(&item_ctx(json!({ "http": { "url": "http://h" } }))).unwrap();
    let out = run_before_request(&block("bru.runner.skipRequest(); bru.setNextRequest('Login');"), &mut draft, &env(), &ScriptHooks::default()).await;
    assert_eq!(out.flow, FlowControl { next_request: Some(NextRequest::Name("Login".into())), skip_request: true, stop_execution: false });
    let out = run_tests(&block("bru.runner.stopExecution(); bru.runner.setNextRequest(null);"), &RequestInfo::default(), &json_response(200, json!({})), &env(), &ScriptHooks::default(), &[]).await;
    assert_eq!(out.flow, FlowControl { next_request: Some(NextRequest::Stop), skip_request: false, stop_execution: true });
}

// ---------------------------------------------------------------- async

#[tokio::test]
async fn async_scripts_and_timers() {
    let out = after(
        r#"
        const start = Date.now();
        const slept = await bru.sleep(50);
        bru.setVar('slept', Date.now() - start >= 45 && slept === 'slept');
        setTimeout(() => bru.setVar('timer', 'fired'), 20);
        const t = setTimeout(() => bru.setVar('cleared', true), 10);
        clearTimeout(t);
        await setTimeout(() => bru.setVar('awaited', true), 5);
        bru.setVar('afterAwait', bru.getVar('awaited'));
        test('async test', async () => { await bru.sleep(10); expect(1).to.equal(1); });
        Promise.resolve().then(() => bru.setVar('micro', 1));
        "#,
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    let rt = &out.changes.runtime.set;
    assert_eq!(rt.get("slept"), Some(&json!(true)));
    assert_eq!(rt.get("timer"), Some(&json!("fired")));
    assert_eq!(rt.get("afterAwait"), Some(&json!(true)));
    assert_eq!(rt.get("micro"), Some(&json!(1)));
    assert!(!rt.contains_key("cleared"));
}

// ---------------------------------------------------------------- tests and chai

#[tokio::test]
async fn test_results() {
    let out = after(
        r#"
        test('passes', () => expect(res.status).to.equal(200));
        test('fails', () => expect(res.status).to.equal(201));
        test('throws', () => { throw new Error('boom'); });
        test('async fails', async () => { await bru.sleep(1); expect([1, 2]).to.include(3); });
        test('assert', () => assert.equal(1, 2));
        test('string throw', () => { throw 'x'; });
        "#,
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let by_name = |n: &str| out.tests.iter().find(|t| t.name == n).unwrap_or_else(|| panic!("no test {n}: {:?}", out.tests));
    assert!(by_name("passes").passed);
    let fails = by_name("fails");
    assert!(!fails.passed);
    assert_eq!(fails.error.as_deref(), Some("expected 200 to equal 201"));
    assert_eq!(fails.actual, Some(json!(200)));
    assert_eq!(fails.expected, Some(json!(201)));
    assert_eq!(by_name("throws").error.as_deref(), Some("boom"));
    assert_eq!(by_name("async fails").error.as_deref(), Some("expected [ 1, 2 ] to include 3"));
    assert_eq!(by_name("assert").error.as_deref(), Some("expected 1 to equal 2"));
    assert_eq!(by_name("string throw").error.as_deref(), Some("An unexpected error occurred."));
}

#[tokio::test]
async fn chai_and_bruno_assertions() {
    let resp = json_response(200, json!({ "id": 1, "name": "Nexterm", "list": [{ "a.b": 2 }] }));
    let out = after(
        r#"
        const schema = { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer' }, name: { type: 'string' } } };
        test('jsonSchema', () => expect(res.body).to.have.jsonSchema(schema));
        test('jsonSchema fails', () => {
          expect(() => expect({ id: 'x' }).to.have.jsonSchema(schema)).to.throw('to match JSON schema');
          expect(() => expect({}).to.have.jsonSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema' })).to.throw('Unsupported JSON Schema version');
        });
        test('json', () => { expect(res.body).to.be.json; expect(() => expect('x').to.be.json).to.throw(); });
        test('jsonBody', () => { expect(res.body).to.have.jsonBody('name', 'Nexterm'); expect(res.body).to.have.jsonBody('list[0]["a.b"]'); });
        test('chai', () => {
          expect(res.body).to.have.property('name').that.is.a('string');
          expect(res.body).to.deep.include({ id: 1 });
          expect([1, 2, 3]).to.have.members([3, 2, 1]);
          expect('Nexterm').to.startWith('Nex');
          assert.deepEqual({ a: [1] }, { a: [1] });
          assert.isTrue(true);
        });
        "#,
        &resp,
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
}

// ---------------------------------------------------------------- libraries

#[tokio::test]
async fn bundled_libraries() {
    let out = after(
        r#"
        test('moment', () => expect(require('moment')('2024-01-02').format('YYYY/MM/DD')).to.equal('2024/01/02'));
        test('crypto-js', () => {
          const CryptoJS = require('crypto-js');
          expect(CryptoJS.HmacSHA256('Message', 'secret').toString()).to.equal('aa747c502a898200f9e4fa21bac68136f886a0e27aec70ba06daf2e2a5cb5597');
          expect(CryptoJS.MD5('abc').toString()).to.equal('900150983cd24fb0d6963f7d28e17f72');
          expect(CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse('hi'))).to.equal('aGk=');
          expect(CryptoJS.AES.decrypt(CryptoJS.AES.encrypt('msg', 'k').toString(), 'k').toString(CryptoJS.enc.Utf8)).to.equal('msg');
        });
        test('uuid', () => {
          const { v4, validate, version } = require('uuid');
          const id = v4();
          expect(validate(id)).to.equal(true);
          expect(version(id)).to.equal(4);
          expect(uuid.validate(crypto.randomUUID())).to.equal(true);
        });
        test('nanoid', () => {
          expect(nanoid.nanoid()).to.have.lengthOf(21);
          expect(require('nanoid').nanoid(10)).to.have.lengthOf(10);
        });
        test('buffer', () => {
          expect(Buffer.from('hello').toString('base64')).to.equal('aGVsbG8=');
          expect(require('buffer').Buffer.from('aGk=', 'base64').toString()).to.equal('hi');
          expect(Buffer.from('ff00', 'hex')).to.have.lengthOf(2);
        });
        test('btoa', () => {
          expect(btoa('hello')).to.equal('aGVsbG8=');
          expect(atob('aGVsbG8=')).to.equal('hello');
          expect(require('btoa')('a')).to.equal('YQ==');
        });
        test('tv4', () => expect(tv4.validate({ a: 1 }, { type: 'object', properties: { a: { type: 'string' } } })).to.equal(false));
        test('ajv', () => {
          const Ajv = require('ajv');
          const addFormats = require('ajv-formats');
          const ajv = new Ajv();
          addFormats(ajv);
          expect(ajv.validate({ type: 'string', format: 'email' }, 'a@b.c')).to.equal(true);
          expect(ajv.validate({ type: 'string', format: 'email' }, 'nope')).to.equal(false);
        });
        test('crypto', () => {
          expect(crypto.randomBytes(8)).to.have.lengthOf(8);
          const a = new Uint8Array(32);
          crypto.getRandomValues(a);
          expect(a.some((b) => b !== 0)).to.equal(true);
          expect(() => crypto.randomBytes(70000)).to.throw('too large');
        });
        test('path', () => {
          expect(path.resolve('/a/b', '../c')).to.equal('/a/c');
          expect(require('path').basename('/x/y.js', '.js')).to.equal('y');
        });
        test('chai module', () => expect(require('chai').expect).to.equal(expect));
        test('unknown module', () => expect(() => require('fs')).to.throw('Cannot find module fs'));
        test('jwt hs256', () => {
          const jsonwebtoken = require('jsonwebtoken');
          const token = jsonwebtoken.sign({ sub: '1234567890', name: 'John Doe', iat: 1516239022 }, 'your-256-bit-secret');
          expect(token).to.equal('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
          expect(jwt.verify(token, 'your-256-bit-secret').name).to.equal('John Doe');
          expect(() => jwt.verify(token, 'wrong')).to.throw('invalid signature');
          expect(jwt.decode(token).sub).to.equal('1234567890');
          expect(jwt.decode(token, { complete: true }).header.alg).to.equal('HS256');
        });
        test('jwt claims', () => {
          const t = jwt.sign({ a: 1 }, 's', { expiresIn: '1h', issuer: 'me' });
          const p = jwt.decode(t);
          expect(p.exp - p.iat).to.equal(3600);
          expect(jwt.verify(t, 's', { issuer: 'me' }).a).to.equal(1);
          expect(() => jwt.verify(t, 's', { issuer: 'other' })).to.throw('jwt issuer invalid');
          expect(() => jwt.verify(jwt.sign({ a: 1, exp: 1 }, 's'), 's')).to.throw('jwt expired');
        });
        test('jwt callback', async () => {
          const token = await new Promise((resolve, reject) => jwt.sign({ a: 1 }, 's', (err, t) => (err ? reject(err) : resolve(t))));
          expect(jwt.verify(token, 's').a).to.equal(1);
        });
        "#,
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
}

#[tokio::test]
async fn jwt_with_rsa_and_ec_keys() {
    let mut e = env();
    e.scopes.runtime.insert("rsa".into(), json!(include_str!("testdata/rsa.pem")));
    e.scopes.runtime.insert("rsaPub".into(), json!(include_str!("testdata/rsa.pub")));
    e.scopes.runtime.insert("ec".into(), json!(include_str!("testdata/ec.pem")));
    e.scopes.runtime.insert("ecPub".into(), json!(include_str!("testdata/ec.pub")));
    // Signed by Node's crypto: PKCS#1 v1.5 signatures are deterministic.
    let expected = format!("eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ4In0.{}", include_str!("testdata/rs256.sig").trim());
    e.scopes.runtime.insert("expected".into(), json!(expected));
    let out = after(
        r#"
        test('rs256', () => {
          const token = jwt.sign({ sub: 'x' }, bru.getVar('rsa'), { algorithm: 'RS256', noTimestamp: true });
          expect(token).to.equal(bru.getVar('expected'));
          expect(jwt.verify(token, bru.getVar('rsaPub')).sub).to.equal('x');
          expect(() => jwt.verify(token, bru.getVar('rsaPub'), { algorithms: ['HS256'] })).to.throw('invalid algorithm');
        });
        test('ps256', () => {
          const token = jwt.sign({ sub: 'p' }, bru.getVar('rsa'), { algorithm: 'PS256' });
          expect(jwt.verify(token, bru.getVar('rsaPub')).sub).to.equal('p');
        });
        test('es256', () => {
          const token = jwt.sign({ sub: 'e' }, bru.getVar('ec'), { algorithm: 'ES256' });
          expect(jwt.verify(token, bru.getVar('ecPub')).sub).to.equal('e');
          expect(jwt.verify(token, bru.getVar('ec'), { algorithms: ['ES256'] }).sub).to.equal('e');
          const tampered = token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
          expect(() => jwt.verify(tampered, bru.getVar('ecPub'))).to.throw('invalid signature');
        });
        "#,
        &json_response(200, json!({})),
        &e,
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
}

#[tokio::test]
async fn require_local_modules_inside_the_collection_only() {
    let tmp = tempfile::tempdir().unwrap();
    let coll = tmp.path().join("coll");
    std::fs::create_dir_all(coll.join("lib")).unwrap();
    std::fs::write(coll.join("lib/sign.js"), "const h = require('./helper');\nmodule.exports = { sign: (s) => 'signed:' + h.up(s) };\n").unwrap();
    std::fs::write(coll.join("lib/helper.js"), "exports.up = (s) => s.toUpperCase();\n").unwrap();
    std::fs::write(tmp.path().join("outside.js"), "module.exports = 'secret';\n").unwrap();
    let mut e = env();
    e.collection_dir = Some(coll.clone());
    let out = after(
        r#"
        test('local module', () => {
          const { sign } = require('./lib/sign.js');
          expect(sign('a')).to.equal('signed:A');
          expect(require('./lib/sign')).to.equal(require('./lib/sign'));
        });
        test('outside', () => expect(() => require('../outside.js')).to.throw('Access to files outside of the collectionPath is not allowed.'));
        test('missing', () => expect(() => require('./lib/missing')).to.throw('Cannot find module ./lib/missing'));
        test('dirname', () => { expect(__filename.endsWith('create.yml')).to.equal(true); expect(bru.cwd()).to.equal(__dirname.slice(0, bru.cwd().length)); });
        "#,
        &json_response(200, json!({})),
        &e,
        &ScriptHooks::default(),
    )
    .await;
    all_pass(&out);
    // Without a collection folder there are no local modules.
    let out = after("test('none', () => expect(() => require('./lib/sign.js')).to.throw('Cannot find module'));", &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    all_pass(&out);
}

// ---------------------------------------------------------------- console

#[tokio::test]
async fn console_capture() {
    let out = after(
        r#"
        console.log('a', 1, { b: [1, 2] }, undefined, null);
        console.warn('w');
        console.error(new Error('e'));
        console.info('%s=%d', 'x', 5);
        console.debug(new Map([[1, 'one']]), new Set([2]));
        "#,
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let logs: Vec<(LogLevel, &str)> = out.logs.iter().map(|l| (l.level, l.text.as_str())).collect();
    assert_eq!(logs[0], (LogLevel::Log, "a 1 { b: [1, 2] } undefined null"));
    assert_eq!(logs[1], (LogLevel::Warn, "w"));
    assert_eq!(logs[2].0, LogLevel::Error);
    assert!(logs[2].1.starts_with("Error: e"), "{}", logs[2].1);
    assert_eq!(logs[3], (LogLevel::Info, "x=5"));
    assert_eq!(logs[4], (LogLevel::Debug, "Map(1) { 1 => \"one\" } Set(1) { 2 }"));
    assert_eq!(out.logs[0].args, Some(json!(["a", 1, { "b": [1, 2] }, null, null])));
    assert_eq!(out.logs[4].args.as_ref().unwrap()[0]["__brunoType"], "Map");
}

// ---------------------------------------------------------------- hooks

fn http_response(status: u16, body: &str) -> HttpResponse {
    HttpResponse {
        url: "http://h/".into(),
        status,
        status_text: if status == 200 { "OK".into() } else { "Not Found".into() },
        http_version: "HTTP/1.1".into(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: ResponseBody::Memory(body.as_bytes().to_vec()),
        body_size: body.len() as u64,
        wire_size: body.len() as u64,
        exchanges: Vec::new(),
        total_ms: 3.0,
        started_at: 0,
        aborted: false,
    }
}

fn fake_send(seen: Arc<Mutex<Vec<ScriptHttpRequest>>>) -> SendRequestHook {
    Arc::new(move |req: ScriptHttpRequest| {
        seen.lock().unwrap().push(req.clone());
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let path = url::Url::parse(&req.request.url)?.path().to_string();
            match path.as_str() {
                "/ok" => Ok(http_response(200, r#"{"id":7}"#)),
                "/missing" => Ok(http_response(404, r#"{"error":"nope"}"#)),
                _ => Err(anyhow::anyhow!("连接被拒绝")),
            }
        })
    })
}

#[tokio::test]
async fn send_request_and_axios_through_the_hook() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = ScriptHooks { send_request: Some(fake_send(seen.clone())), ..Default::default() };
    let out = after(
        r#"
        const r = await bru.sendRequest({ method: 'POST', url: 'http://h/ok', params: { q: 'a b', list: [1, 2] }, headers: { 'X-A': 1 }, data: { x: 1 }, timeout: 2000 });
        bru.setVar('id', r.data.id);
        bru.setVar('st', r.status);
        bru.setVar('ct', r.headers['content-type']);
        let err;
        try { await bru.sendRequest({ url: 'http://h/missing' }); } catch (e) { err = e; }
        bru.setVar('errStatus', err.response.status);
        bru.setVar('errMsg', err.message);
        bru.setVar('errData', err.response.data.error);
        const viaCallback = await bru.sendRequest('http://h/missing', (e, resp) => { bru.setVar('cbStatus', e.status); bru.setVar('cbResp', resp); });
        bru.setVar('cbReturn', viaCallback === undefined);
        await bru.sendRequest('http://h/ok', (e, resp) => bru.setVar('cbOk', resp.data.id));
        const a = await axios.get('http://h/ok');
        bru.setVar('axios', a.data.id);
        let net;
        try { await axios.post('http://h/fail', { y: 1 }); } catch (e) { net = e; }
        bru.setVar('net', net.message);
        const raw = await bru.sendRequest({ url: 'http://h/ok', responseType: 'arraybuffer' });
        bru.setVar('binary', Buffer.isBuffer(raw.data) && raw.data.toString());
        "#,
        &json_response(200, json!({})),
        &env(),
        &hooks,
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let rt = &out.changes.runtime.set;
    assert_eq!(rt.get("id"), Some(&json!(7)));
    assert_eq!(rt.get("st"), Some(&json!(200)));
    assert_eq!(rt.get("ct"), Some(&json!("application/json")));
    assert_eq!(rt.get("errStatus"), Some(&json!(404)));
    assert_eq!(rt.get("errMsg"), Some(&json!("Request failed with status code 404")));
    assert_eq!(rt.get("errData"), Some(&json!("nope")));
    assert_eq!(rt.get("cbStatus"), Some(&json!(404)));
    assert_eq!(rt.get("cbResp"), Some(&json!(null)));
    assert_eq!(rt.get("cbReturn"), Some(&json!(true)));
    assert_eq!(rt.get("cbOk"), Some(&json!(7)));
    assert_eq!(rt.get("axios"), Some(&json!(7)));
    assert_eq!(rt.get("net"), Some(&json!("连接被拒绝")));
    assert_eq!(rt.get("binary"), Some(&json!(r#"{"id":7}"#)));
    let seen = seen.lock().unwrap();
    let first = &seen[0];
    assert_eq!(first.request.method, "POST");
    assert_eq!(first.request.url, "http://h/ok?q=a+b&list[]=1&list[]=2");
    assert!(first.request.headers.contains(&("X-A".into(), "1".into())));
    assert!(first.request.headers.contains(&("Content-Type".into(), "application/json".into())));
    assert_eq!(first.timeout, Some(Duration::from_millis(2000)));
    match &first.request.body {
        crate::http::RequestBody::Bytes(b) => assert_eq!(&b[..], br#"{"x":1}"#),
        other => panic!("{other:?}"),
    }
    assert_eq!(seen[1].request.method, "GET");
}

#[tokio::test]
async fn send_request_without_a_hook_fails_in_the_script() {
    let out = after(
        "let m; try { await bru.sendRequest('http://h/ok'); } catch (e) { m = e.message; } bru.setVar('m', m); const r = await bru.runRequest('x'); bru.setVar('run', r.message);",
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(out.changes.runtime.set.get("m"), Some(&json!("当前环境不能从脚本发送请求")));
    assert_eq!(out.changes.runtime.set.get("run"), Some(&json!("当前环境不能从脚本运行其他请求")));
}

#[tokio::test]
async fn run_request_shares_variables() {
    let hook: RunRequestHook = Arc::new(|call: RunRequestCall| {
        Box::pin(async move {
            assert_eq!(call.path, "auth/login");
            // The caller's variables at the call go along.
            assert_eq!(call.vars.as_ref().and_then(|v| v.pointer("/runtime/before")), Some(&json!("set")));
            let mut changes = VarChanges::default();
            changes.runtime.set.insert("token".into(), json!("abc"));
            Ok(RunRequestOutput { response: json!({ "status": 200, "data": { "token": "abc" } }), changes })
        })
    });
    let hooks = ScriptHooks { run_request: Some(hook), ..Default::default() };
    let out = after(
        "bru.setVar('before', 'set'); const r = await bru.runRequest('auth/login'); bru.setVar('fromResp', r.data.token); bru.setVar('fromVar', bru.getVar('token'));",
        &json_response(200, json!({})),
        &env(),
        &hooks,
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let rt = &out.changes.runtime.set;
    assert_eq!(rt.get("fromResp"), Some(&json!("abc")));
    assert_eq!(rt.get("fromVar"), Some(&json!("abc")));
}

#[tokio::test]
async fn cookie_jar() {
    let jar = Arc::new(Mutex::new(CookieJar::default()));
    let hooks = ScriptHooks { cookies: Some(Arc::new(JarCookies(jar.clone()))), ..Default::default() };
    let mut draft = prepare::draft(&item_ctx(json!({ "http": { "url": "https://api.test/a" } }))).unwrap();
    let out = run_before_request(
        &block(
            r#"
            const jar = bru.cookies.jar();
            await jar.setCookie('https://api.test/', 'sid', 'abc');
            await jar.setCookie('https://api.test/', { key: 'pref', value: 'x', path: '/', httpOnly: true });
            await jar.setCookies('https://api.test/', [{ name: 'gone', value: '1', maxAge: -1 }]);
            await test('jar', async () => {
              expect((await jar.getCookie('https://api.test/', 'sid')).value).to.equal('abc');
              expect(await jar.hasCookie('https://api.test/a', 'pref')).to.equal(true);
              expect((await jar.getCookies('https://api.test/')).map((c) => c.key).sort()).to.eql(['pref', 'sid']);
              expect(await jar.getCookie('https://api.test/', 'gone')).to.equal(null);
            });
            test('request cookies', () => {
              expect(bru.cookies.get('sid')).to.equal('abc');
              expect(bru.cookies.count()).to.equal(2);
              expect(bru.cookies.toObject()).to.eql({ sid: 'abc', pref: 'x' });
            });
            await jar.deleteCookie('https://api.test/', 'sid');
            test('deleted', () => expect(bru.cookies.has('sid')).to.equal(false));
            await jar.getCookie('https://api.test/', 'sid', (err, cookie) => bru.setVar('cb', err === null && cookie === null));
            await bru.cookies.upsert({ key: 'k', value: 'v' });
            test('upsert', () => expect(bru.cookies.get('k')).to.equal('v'));
            "#,
        ),
        &mut draft,
        &env(),
        &hooks,
    )
    .await;
    all_pass(&out);
    assert_eq!(out.changes.runtime.set.get("cb"), Some(&json!(true)));
    let names: Vec<String> = jar.lock().unwrap().cookies.iter().map(|c| c.name.clone()).collect();
    assert_eq!(names, ["pref", "k"]);
}

// ---------------------------------------------------------------- limits and errors

fn limited(cpu_ms: u64, wall_ms: Option<u64>, memory: usize) -> ScriptEnv {
    let mut e = env();
    e.limits.cpu_time = Duration::from_millis(cpu_ms);
    e.limits.wall_time = wall_ms.map(Duration::from_millis);
    e.limits.memory = memory;
    e
}

#[tokio::test]
async fn infinite_loops_are_interrupted() {
    let started = Instant::now();
    let out = after("bru.setVar('before', 1); while (true) {}", &json_response(200, json!({})), &limited(300, None, 64 << 20), &ScriptHooks::default()).await;
    let err = out.error.expect("timeout");
    assert_eq!(err.kind, ScriptErrorKind::Timeout);
    assert!(started.elapsed() < Duration::from_secs(10));
    // What the script set before the loop still counts.
    assert_eq!(out.changes.runtime.set.get("before"), Some(&json!(1)));
    // In a timer callback too; time spent waiting does not count.
    let out = after("await bru.sleep(400); setTimeout(() => { for (;;) {} }, 1);", &json_response(200, json!({})), &limited(300, None, 64 << 20), &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("timeout").kind, ScriptErrorKind::Timeout);
}

#[tokio::test]
async fn wall_time_and_cancel() {
    let out = after("await bru.sleep(60000);", &json_response(200, json!({})), &limited(5000, Some(300), 64 << 20), &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("timeout").kind, ScriptErrorKind::Timeout);

    let e = limited(5000, None, 64 << 20);
    let token = e.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        token.cancel();
    });
    let started = Instant::now();
    let out = after("await bru.sleep(60000);", &json_response(200, json!({})), &e, &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("cancelled").kind, ScriptErrorKind::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn memory_and_stack_limits() {
    let out = after(
        "const a = []; while (true) a.push(new Array(100000).fill('x'));",
        &json_response(200, json!({})),
        &limited(20_000, None, 32 << 20),
        &ScriptHooks::default(),
    )
    .await;
    assert_eq!(out.error.expect("out of memory").kind, ScriptErrorKind::OutOfMemory);
    let out = after("function f() { return f() + 1; } f();", &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    let err = out.error.expect("stack overflow");
    assert_eq!(err.kind, ScriptErrorKind::Exception);
    assert!(err.message.to_lowercase().contains("stack"), "{}", err.message);
}

#[tokio::test]
async fn a_promise_that_never_settles_ends_the_run() {
    let out = after("await new Promise(() => {});", &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("stuck").kind, ScriptErrorKind::Exception);
}

#[tokio::test]
async fn errors_point_at_the_block_and_line() {
    let blocks = vec![
        (ScriptOrigin::collection(), "bru.setVar('collection', 1);".to_string()),
        (ScriptOrigin::folder("users/folder.yml"), "const x = 1;\n".to_string()),
        (ScriptOrigin::request("users/create.yml"), "bru.setVar('request', 2);\n\nundefinedFn();\nbru.setVar('never', 3);".to_string()),
    ];
    let out = run_after_response(&blocks, &RequestInfo::default(), &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    let err = out.error.clone().expect("error");
    assert_eq!(err.kind, ScriptErrorKind::Exception);
    assert!(err.message.contains("undefinedFn"), "{}", err.message);
    assert_eq!(err.origin, Some(ScriptOrigin::request("users/create.yml")));
    assert_eq!(err.line, Some(3));
    assert!(err.to_string().ends_with("（users/create.yml 第 3 行）"), "{err}");
    let rt = &out.changes.runtime.set;
    assert_eq!(rt.get("collection"), Some(&json!(1)));
    assert_eq!(rt.get("request"), Some(&json!(2)));
    assert!(!rt.contains_key("never"));

    let blocks = vec![(ScriptOrigin::collection(), "ok();".to_string()), (ScriptOrigin::folder("a/folder.yml"), "let a = 1;\nlet b = ;".to_string())];
    let out = run_after_response(&blocks, &RequestInfo::default(), &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    let err = out.error.expect("syntax error");
    assert!(err.message.starts_with("SyntaxError"), "{}", err.message);
    assert_eq!(err.origin, Some(ScriptOrigin::folder("a/folder.yml")));
    assert_eq!(err.line, Some(2));

    // A rejected promise the script awaited.
    let out = after("await Promise.reject(new TypeError('bad'));", &json_response(200, json!({})), &env(), &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("rejected").message, "TypeError: bad");
}

#[tokio::test]
async fn blocks_have_their_own_scope() {
    let mut e = env();
    e.collection_dir = Some(PathBuf::from("C:/coll"));
    let blocks = vec![
        (ScriptOrigin::collection(), "const x = 1; globalThis.shared = 2; return; bru.setVar('never', 1);".to_string()),
        (ScriptOrigin::request("users/create.yml"), "const x = 3; bru.setVar('x', x); bru.setVar('shared', shared); bru.setVar('file', __filename);".to_string()),
    ];
    let out = run_after_response(&blocks, &RequestInfo::default(), &json_response(200, json!({})), &e, &ScriptHooks::default()).await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let rt = &out.changes.runtime.set;
    assert_eq!(rt.get("x"), Some(&json!(3)));
    assert_eq!(rt.get("shared"), Some(&json!(2)));
    assert!(!rt.contains_key("never"));
    let file = rt.get("file").and_then(Value::as_str).unwrap().replace('\\', "/");
    assert!(file.ends_with("coll/users/create.yml"), "{file}");
}

#[tokio::test]
async fn tests_see_test_and_assertion_results() {
    let assertions = vec![
        AssertionResult { lhs_expr: "res.status".into(), rhs_expr: "eq 200".into(), operator: "eq".into(), rhs_operand: "200".into(), passed: true, error: None },
        AssertionResult { lhs_expr: "res.body.a".into(), rhs_expr: "eq 1".into(), operator: "eq".into(), rhs_operand: "1".into(), passed: false, error: Some("x".into()) },
    ];
    let out = run_tests(
        &block(
            "test('one', () => {}); const r = await bru.getTestResults(); const a = await bru.getAssertionResults(); test('summary', () => { expect(r.summary.total).to.equal(1); expect(a.summary.failed).to.equal(1); expect(a.results[0].lhsExpr).to.equal('res.status'); });",
        ),
        &RequestInfo::default(),
        &json_response(200, json!({})),
        &env(),
        &ScriptHooks::default(),
        &assertions,
    )
    .await;
    all_pass(&out);
}

// ---------------------------------------------------------------- order

#[test]
fn script_order_follows_the_flow() {
    let scripts = |pre: &str, post: &str| json!([{ "type": "before-request", "code": pre }, { "type": "after-response", "code": post }, { "type": "tests", "code": format!("// {post} tests") }]);
    let ctx = ItemContext {
        collection_dir: PathBuf::from("."),
        root: json!({ "request": { "scripts": scripts("c-pre", "c-post") } }),
        folders: vec![Some(json!({ "request": { "scripts": scripts("f-pre", "f-post") } })), None],
        item: json!({ "http": { "url": "x" }, "runtime": { "scripts": scripts("r-pre", "r-post") } }),
    };
    let codes = |b: Vec<(ScriptOrigin, String)>| b.into_iter().map(|(o, c)| format!("{}:{}", o.file, c)).collect::<Vec<_>>();
    assert_eq!(
        codes(ordered_blocks(&ctx, "a/b/req.yml", ScriptPhase::BeforeRequest, ScriptFlow::Sandwich)),
        ["opencollection.yml:c-pre", "a/folder.yml:f-pre", "a/b/req.yml:r-pre"]
    );
    assert_eq!(
        codes(ordered_blocks(&ctx, "a/b/req.yml", ScriptPhase::AfterResponse, ScriptFlow::Sandwich)),
        ["a/b/req.yml:r-post", "a/folder.yml:f-post", "opencollection.yml:c-post"]
    );
    assert_eq!(
        codes(ordered_blocks(&ctx, "a/b/req.yml", ScriptPhase::Tests, ScriptFlow::Sequential)),
        ["opencollection.yml:// c-post tests", "a/folder.yml:// f-post tests", "a/b/req.yml:// r-post tests"]
    );
    assert_eq!(ScriptFlow::of_collection(&json!({ "extensions": { "bruno": { "scripts": { "flow": "sequential" } } } })), ScriptFlow::Sequential);
    assert_eq!(ScriptFlow::of_collection(&json!({})), ScriptFlow::Sandwich);
    assert_eq!(ordered_blocks(&ctx, "a/b/req.yml", ScriptPhase::BeforeRequest, ScriptFlow::Sequential)[0].0.level, ScriptLevel::Collection);
}

#[test]
fn post_response_variables_merge_by_name() {
    let action = |name: &str, expr: &str| json!({ "type": "set-variable", "phase": "after-response", "selector": { "expression": expr, "method": "jsonq" }, "variable": { "name": name, "scope": "runtime" } });
    let mut disabled = action("other", "res.body.disabled");
    disabled["disabled"] = json!(true);
    let mut before = action("before", "1");
    before["phase"] = json!("before-request");
    let ctx = ItemContext {
        collection_dir: PathBuf::from("."),
        root: json!({ "request": { "actions": [action("token", "res.body.a")] } }),
        folders: vec![Some(json!({ "request": { "actions": [action("token", "res.body.b")] } }))],
        item: json!({ "runtime": { "actions": [action("other", "res.body.c"), disabled, before] } }),
    };
    let merged: Vec<(String, String)> = merged_actions(&ctx).into_iter().map(|a| (a.variable.name, a.selector.expression)).collect();
    assert_eq!(merged, [("token".into(), "res.body.b".into()), ("other".into(), "res.body.c".into())]);
}

// ---------------------------------------------------------------- assertions

fn assertion(expression: &str, operator: &str, value: &str) -> Assertion {
    Assertion { expression: expression.into(), operator: operator.into(), value: value.into(), disabled: false }
}

#[tokio::test]
async fn assertion_operators_and_values() {
    let resp = json_response(
        200,
        json!({ "id": 7, "name": "Nexterm", "items": [1, 2, 3], "empty": [], "nil": null, "flag": true, "nested": { "a": { "b": "c" } }, "str": "hello world", "num": "42" }),
    );
    let mut e = env();
    e.scopes.runtime.insert("expectedId".into(), json!(7));
    e.scopes.environment.insert("who".into(), json!("Nex"));
    // (expression, operator, value, passes)
    let cases: Vec<(&str, &str, &str, bool)> = vec![
        ("res.status", "eq", "200", true),
        ("res.status", "eq", "\"200\"", false),
        ("res.status", "neq", "404", true),
        ("res.status", "gt", "199", true),
        ("res.status", "gte", "200", true),
        ("res.status", "lt", "300", true),
        ("res.status", "lte", "199", false),
        ("res.status", "in", "200,201", true),
        ("res.status", "in", "[201, 200]", true),
        ("res.status", "notIn", "400, 500", true),
        ("res.body.name", "contains", "Nex", true),
        ("res.body.name", "notContains", "xyz", true),
        ("res.body.items", "length", "3", true),
        ("res.body.name", "matches", "^Nex", true),
        ("res.body.name", "matches", "/term$/", true),
        ("res.body.name", "notMatches", "^x", true),
        ("res.body.missing", "matches", "undef", false),
        ("res.body.name", "startsWith", "Nex", true),
        ("res.body.name", "endsWith", "term", true),
        ("res.body.id", "between", "1,10", true),
        ("res.body.id", "between", "8, 10", false),
        ("res.body.empty", "isEmpty", "", true),
        ("res.body.items", "isNotEmpty", "", true),
        ("res.body.nil", "isNull", "", true),
        ("res.body.missing", "isUndefined", "", true),
        ("res.body.id", "isDefined", "", true),
        ("res.body.flag", "isTruthy", "", true),
        ("res.body.items", "isTruthy", "", false),
        ("!res.body.flag", "isFalsy", "", true),
        ("res.body", "isJson", "", true),
        ("res.body.name", "isJson", "", false),
        ("res.body.id", "isNumber", "", true),
        ("res.body.num", "isNumber", "", false),
        ("res.body.name", "isString", "", true),
        ("res.body.flag", "isBoolean", "", true),
        ("res.body.items", "isArray", "", true),
        ("res.body.id", "eq", "{{expectedId}}", true),
        ("res.body.name", "eq", "{{who}}term", true),
        ("res('nested.a.b')", "eq", "c", true),
        ("res.headers['content-type']", "contains", "json", true),
        ("res.body.str", "eq", "hello world", true),
        ("res.body.num", "eq", "42", false),
        ("res.body.num", "eq", "'42'", true),
        ("expectedId", "eq", "7", true),
        ("res.body.items.length", "eq", "${res.body.items.length}", false),
        ("res.body.missing.x", "eq", "1", false),
        ("res.body.name", "foo", "bar", false),
    ];
    let mut list: Vec<Assertion> = cases.iter().map(|(x, o, v, _)| assertion(x, o, v)).collect();
    list.push(Assertion { disabled: true, ..assertion("res.status", "eq", "0") });
    let results = run_assertions(&list, &RequestInfo::default(), &resp, &e).await;
    assert_eq!(results.len(), cases.len());
    let mut wrong = Vec::new();
    for ((x, o, v, pass), r) in cases.iter().zip(&results) {
        if r.passed != *pass {
            wrong.push(format!("{x} {o} {v}: passed={} error={:?}", r.passed, r.error));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    let find = |x: &str, o: &str| results.iter().find(|r| r.lhs_expr == x && r.rhs_expr.starts_with(o)).unwrap();
    assert_eq!(find("res.status", "eq \"200\"").error.as_deref(), Some("expected 200 to equal '200'"));
    assert_eq!(find("res.body.items", "isTruthy").error.as_deref(), Some("expected [ 1, 2, 3 ] to be true"));
    assert!(find("res.body.missing.x", "eq").error.as_deref().unwrap().contains("x"));
    let unknown = find("res.body.name", "foo");
    assert_eq!((unknown.operator.as_str(), unknown.rhs_operand.as_str()), ("eq", "foo bar"));
    let between = find("res.body.id", "between 1");
    assert_eq!((between.operator.as_str(), between.rhs_operand.as_str(), between.rhs_expr.as_str()), ("between", "1,10", "between 1,10"));
}

// ---------------------------------------------------------------- actions

fn action(name: &str, expression: &str, scope: &str) -> Action {
    Action {
        kind: "set-variable".into(),
        phase: Some("after-response".into()),
        selector: ActionSelector { expression: expression.into(), method: "jsonq".into() },
        variable: ActionVariable { name: name.into(), scope: scope.into() },
        disabled: false,
    }
}

#[tokio::test]
async fn post_response_variables() {
    let resp = json_response(200, json!({ "id": 9, "token": "abc", "list": [{ "id": 1 }, { "id": 2 }] }));
    let mut e = env();
    e.scopes.environment.insert("prefix".into(), json!("p-"));
    let mut disabled = action("off", "1", "runtime");
    disabled.disabled = true;
    let mut before = action("pre", "1", "runtime");
    before.phase = Some("before-request".into());
    let actions = vec![
        action("userId", "res.body.id", "runtime"),
        action("tok", "prefix + res.body.token", "environment"),
        action("ids", "res('list.id')", "request"),
        action("status", "res.status", ""),
        action("col", "res.getHeader('x-id')", "collection"),
        action("bad", "res.body.nope.x", "runtime"),
        action("a b", "1", "runtime"),
        disabled,
        before,
    ];
    let out = run_actions(&actions, &RequestInfo::default(), &resp, &e).await;
    assert_eq!(out.changes.runtime.set.get("userId"), Some(&json!(9)));
    assert_eq!(out.changes.runtime.set.get("status"), Some(&json!(200)));
    assert_eq!(out.changes.environment.set.get("tok"), Some(&json!("p-abc")));
    assert_eq!(out.changes.request.set.get("ids"), Some(&json!([1, 2])));
    assert_eq!(out.changes.collection.set.get("col"), Some(&json!("1")));
    assert!(!out.changes.runtime.set.contains_key("off"));
    assert!(!out.changes.runtime.set.contains_key("pre"));
    let names: Vec<&str> = out.errors.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["bad", "a b"]);
    assert!(out.errors[1].message.contains("contains invalid characters"));
    assert!(out.error_message().unwrap().starts_with("2 errors in post response variables: \n"));
}

// ---------------------------------------------------------------- gRPC hooks

fn grpc_ctx() -> GrpcScriptContext {
    GrpcScriptContext {
        url: "localhost:50051".into(),
        method: "/helloworld.Greeter/SayHello".into(),
        method_type: grpc_method_type(true, true).into(),
        auth_mode: "bearer".into(),
        proto_path: Some("protos/hello.proto".into()),
        metadata: vec![("Authorization".into(), "Bearer t".into()), ("x-trace".into(), "1".into()), ("x-trace".into(), "2".into())],
        ..Default::default()
    }
}

async fn grpc_hook(hook: GrpcHook, code: &str, ctx: &mut GrpcScriptContext, message: Option<&GrpcScriptMessage>) -> ScriptOutcome {
    let blocks = block(code);
    run_grpc_hook(hook, &blocks, ctx, message, &env(), &ScriptHooks::default()).await
}

#[test]
fn grpc_hook_names_and_blocks() {
    assert_eq!(GrpcHook::from_kind("grpc:after-call-end"), Some(GrpcHook::AfterCallEnd));
    assert_eq!(GrpcHook::BeforeMessageSend.name(), "before-message-send");
    assert_eq!(GrpcHook::from_kind("tests"), None);
    assert_eq!(serde_json::to_value(GrpcHook::AfterMessageReceive).unwrap(), json!("after-message-receive"));
    assert_eq!(grpc_method_type(false, true), "server-streaming");
    let item = json!({ "runtime": { "scripts": [
        { "type": "before-request", "code": "x" },
        { "type": "grpc:before-call-start", "code": "old" },
        { "type": "grpc:before-call-start", "code": "new" },
        { "type": "grpc:after-call-end", "code": "  " },
    ] } });
    assert_eq!(grpc_blocks(&item, "a\\b.yml", GrpcHook::BeforeCallStart), vec![(ScriptOrigin::request("a/b.yml"), "new".to_string())]);
    assert!(grpc_blocks(&item, "b.yml", GrpcHook::AfterCallEnd).is_empty());
    assert!(grpc_blocks(&item, "b.yml", GrpcHook::BeforeMessageSend).is_empty());
}

#[tokio::test]
async fn grpc_before_call_start_changes_metadata() {
    let mut ctx = grpc_ctx();
    let out = grpc_hook(
        GrpcHook::BeforeCallStart,
        r#"
        const r = bru.grpc.request;
        console.log(r.url, r.method, r.methodType, r.authMode, r.protoPath, r.name);
        bru.setVar('seen', [r.url, r.method, r.methodType, r.authMode, r.protoPath, r.name, r.messages.count(), r.message === undefined, bru.grpc.response === undefined]);
        bru.setVar('auth', r.metadata.get('authorization'));
        bru.setVar('hasTrace2', r.metadata.has('X-TRACE', '2'));
        bru.setVar('obj', r.metadata.toObject());
        r.metadata.upsert('X-Trace', 'one');
        r.metadata.add({ key: 'x-request-id', value: 42 });
        r.metadata.upsert('trace-bin', new Uint8Array([0, 1, 2, 255]));
        r.metadata.remove('authorization');
        r.metadata.add('x-gone', 'a');
        r.metadata.remove((e) => e.key === 'x-gone');
        bru.setVar('count', r.metadata.count());
        r.url = 'changed';
        "#,
        &mut ctx,
        None,
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(
        out.changes.runtime.set.get("seen"),
        Some(&json!(["localhost:50051", "/helloworld.Greeter/SayHello", "bidi", "bearer", "protos/hello.proto", "Create user", 0, true, true]))
    );
    assert_eq!(out.changes.runtime.set.get("auth"), Some(&json!("Bearer t")));
    assert_eq!(out.changes.runtime.set.get("hasTrace2"), Some(&json!(true)));
    assert_eq!(out.changes.runtime.set.get("obj"), Some(&json!({ "Authorization": "Bearer t", "x-trace": "2" })));
    assert_eq!(out.changes.runtime.set.get("count"), Some(&json!(3)));
    assert_eq!(out.logs[0].text, "localhost:50051 /helloworld.Greeter/SayHello bidi bearer protos/hello.proto Create user");
    let md: Vec<(&str, &str)> = ctx.metadata.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(md, [("X-Trace", "one"), ("x-request-id", "42"), ("trace-bin", "AAEC/w==")]);

    // clear(), and test() is not available before the call.
    let mut ctx = grpc_ctx();
    let out = grpc_hook(GrpcHook::BeforeCallStart, "bru.grpc.request.metadata.clear();\ntest('nope', () => {});", &mut ctx, None).await;
    assert!(ctx.metadata.is_empty());
    let err = out.error.expect("test() throws");
    assert!(err.message.contains("only available in After Message Receive"), "{}", err.message);
    assert_eq!(err.line, Some(2));
}

#[tokio::test]
async fn grpc_before_message_send_is_read_only() {
    let mut ctx = grpc_ctx();
    ctx.sent.push(GrpcScriptMessage { data: json!({ "name": "first" }), timestamp: 1000 });
    let msg = GrpcScriptMessage { data: json!({ "name": "second", "n": "5" }), timestamp: 2000 };
    let out = grpc_hook(
        GrpcHook::BeforeMessageSend,
        r#"
        const r = bru.grpc.request;
        bru.setVar('msg', r.message);
        bru.setVar('sent', [r.messages.count(), r.messages.get().data.name, r.messages.get(5) === undefined, r.messages.map((m) => m.timestamp)]);
        r.message.data.name = 'changed';
        bru.setVar('still', r.message.data.name);
        let err1, err2, err3;
        try { r.metadata.upsert('a', 'b'); } catch (e) { err1 = e.message; }
        try { bru.cookies.get('x'); } catch (e) { err2 = e.message; }
        try { bru.runner.skipRequest(); } catch (e) { err3 = e.message; }
        bru.setVar('errors', [err1, err2, err3]);
        bru.setVar('meta', r.metadata.get('x-trace'));
        "#,
        &mut ctx,
        Some(&msg),
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    let set = &out.changes.runtime.set;
    assert_eq!(set.get("msg"), Some(&json!({ "data": { "name": "second", "n": "5" }, "timestamp": 2000 })));
    assert_eq!(set.get("sent"), Some(&json!([1, "first", true, [1000]])));
    assert_eq!(set.get("still"), Some(&json!("second")));
    assert_eq!(
        set.get("errors"),
        Some(&json!([
            "bru.grpc.request.metadata is read-only: it can only be changed in Before Call Start",
            "bru.cookies is not available in gRPC scripts",
            "bru.runner is not available in gRPC scripts"
        ]))
    );
    assert_eq!(set.get("meta"), Some(&json!("2")));
    // The metadata is not taken back outside Before Call Start.
    assert_eq!(ctx.metadata.len(), 3);
}

#[tokio::test]
async fn grpc_after_message_receive_runs_tests() {
    let mut ctx = grpc_ctx();
    ctx.response_metadata = vec![("content-type".into(), "application/grpc".into()), ("x-server".into(), "a".into())];
    let msg = GrpcScriptMessage { data: json!({ "message": "Hello x" }), timestamp: 3000 };
    let out = grpc_hook(
        GrpcHook::AfterMessageReceive,
        r#"
        const res = bru.grpc.response;
        test('message', () => {
          expect(res.message.data.message).to.equal('Hello x');
          expect(res.message.timestamp).to.equal(3000);
          expect(res.metadata.get('X-Server')).to.equal('a');
          expect(res.messages).to.equal(undefined);
          expect(res.statusCode).to.equal(undefined);
          expect(() => res.metadata.upsert('a', 'b')).to.throw('bru.grpc.response.metadata is read-only');
        });
        test('fails', () => expect(res.message.data.message).to.equal('nope'));
        bru.setEnvVar('greeting', res.message.data.message);
        "#,
        &mut ctx,
        Some(&msg),
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(out.tests.len(), 2);
    let test = |name: &str| out.tests.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("no test {name}"));
    assert!(test("message").passed, "{:?}", test("message").error);
    assert!(!test("fails").passed);
    assert_eq!(test("fails").error.as_deref(), Some("expected 'Hello x' to equal 'nope'"));
    assert_eq!(out.changes.environment.set.get("greeting"), Some(&json!("Hello x")));
}

#[tokio::test]
async fn grpc_after_call_end_sees_status_and_trailers() {
    let mut ctx = grpc_ctx();
    ctx.sent = vec![GrpcScriptMessage { data: json!({ "n": 1 }), timestamp: 1 }, GrpcScriptMessage { data: json!({ "n": 2 }), timestamp: 2 }];
    ctx.received = vec![GrpcScriptMessage { data: json!({ "sum": 1 }), timestamp: 3 }, GrpcScriptMessage { data: json!({ "sum": 3 }), timestamp: 4 }];
    ctx.response_metadata = vec![("x-server".into(), "a".into())];
    ctx.end = Some(GrpcCallEnd {
        status_code: 5,
        status_text: "NOT_FOUND".into(),
        trailers: vec![("grpc-status".into(), "5".into()), ("grpc-message".into(), "no such user".into()), ("x-t".into(), "1".into())],
        duration_ms: 12.5,
    });
    let out = grpc_hook(
        GrpcHook::AfterCallEnd,
        r#"
        const res = bru.grpc.response;
        const req = bru.grpc.request;
        test('status', () => {
          expect(res.statusCode).to.equal(5);
          expect(res.statusText).to.equal('NOT_FOUND');
          expect(res.duration).to.equal(12.5);
          expect(res.trailers.get('grpc-status')).to.equal('5');
          expect(res.trailers.get('GRPC-MESSAGE')).to.equal('no such user');
          expect(res.trailers.toObject()).to.eql({ 'grpc-status': '5', 'grpc-message': 'no such user', 'x-t': '1' });
          expect(res.metadata.get('x-server')).to.equal('a');
          expect(res.message).to.equal(undefined);
        });
        test('messages', () => {
          expect(res.messages.count()).to.equal(2);
          expect(res.messages.get(1).data.sum).to.equal(3);
          expect(res.messages.all().map((m) => m.data.sum)).to.eql([1, 3]);
          expect(res.messages.find((m) => m.data.sum > 1).timestamp).to.equal(4);
          expect(res.messages.filter((m) => m.data.sum > 5)).to.eql([]);
          expect(res.messages.reduce((n, m) => n + m.data.sum, 0)).to.equal(4);
          const seen = [];
          res.messages.each((m) => seen.push(m.timestamp));
          expect(seen).to.eql([3, 4]);
          expect(req.messages.map((m) => m.data.n)).to.eql([1, 2]);
          expect(req.metadata.indexOf({ key: 'x-trace', value: '2' })).to.equal(2);
          expect(req.metadata.all()).to.have.lengthOf(3);
        });
        test('status is OK', () => expect(res.statusCode).to.equal(0));
        "#,
        &mut ctx,
        None,
    )
    .await;
    assert!(out.error.is_none(), "{:?}", out.error);
    // In the order they finished (a test that throws at once comes first, as in Bruno).
    let mut results: Vec<(&str, bool)> = out.tests.iter().map(|t| (t.name.as_str(), t.passed)).collect();
    results.sort();
    assert_eq!(results, [("messages", true), ("status", true), ("status is OK", false)], "{:?}", out.tests);
}

#[tokio::test]
async fn grpc_hook_errors_are_reported() {
    let mut ctx = grpc_ctx();
    ctx.end = Some(GrpcCallEnd { status_code: 0, status_text: "OK".into(), ..Default::default() });
    let out = grpc_hook(
        GrpcHook::AfterCallEnd,
        "bru.setVar('before', 1);\ntest('ok', () => {});\nconsole.log('x');\nbru.grpc.response.nothing.here;\nbru.setVar('after', 1);",
        &mut ctx,
        None,
    )
    .await;
    let err = out.error.expect("the script throws");
    assert_eq!(err.kind, ScriptErrorKind::Exception);
    assert!(err.message.starts_with("TypeError"), "{}", err.message);
    assert_eq!(err.line, Some(4));
    assert_eq!(err.origin, Some(ScriptOrigin::request("users/create.yml")));
    // What ran before the error counts.
    assert_eq!(out.changes.runtime.set.get("before"), Some(&json!(1)));
    assert!(!out.changes.runtime.set.contains_key("after"));
    assert_eq!(out.tests.len(), 1);
    assert_eq!(out.logs.len(), 1);

    // An endless hook stops at the limit.
    let mut e = env();
    e.limits.cpu_time = Duration::from_millis(200);
    let blocks = block("while (true) {}");
    let out = run_grpc_hook(GrpcHook::AfterMessageReceive, &blocks, &mut grpc_ctx(), None, &e, &ScriptHooks::default()).await;
    assert_eq!(out.error.expect("timeout").kind, ScriptErrorKind::Timeout);

    // No code: nothing runs.
    let out = run_grpc_hook(GrpcHook::AfterCallEnd, &[], &mut grpc_ctx(), None, &env(), &ScriptHooks::default()).await;
    assert_eq!(out, ScriptOutcome::default());
}

#[tokio::test]
async fn grpc_hooks_reach_variables_and_send_request() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = ScriptHooks { send_request: Some(fake_send(seen.clone())), ..Default::default() };
    let mut e = env();
    e.scopes.environment.insert("host".into(), json!("h"));
    e.scopes.runtime.insert("old".into(), json!(1));
    let blocks = block(
        r#"
        const r = await bru.sendRequest({ url: bru.interpolate('http://{{host}}/ok') });
        await bru.sleep(1);
        bru.setVar('id', r.data.id);
        bru.deleteVar('old');
        bru.setGlobalEnvVar('g', bru.getEnvVar('host'));
        "#,
    );
    let out = run_grpc_hook(GrpcHook::BeforeCallStart, &blocks, &mut grpc_ctx(), None, &e, &hooks).await;
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(seen.lock().unwrap()[0].request.url, "http://h/ok");
    assert_eq!(out.changes.runtime.set.get("id"), Some(&json!(7)));
    assert_eq!(out.changes.runtime.deleted, ["old"]);
    assert_eq!(out.changes.global.set.get("g"), Some(&json!("h")));
}

// ---------------------------------------------------------------- untrusted collections

#[tokio::test]
async fn untrusted_expressions_only_read() {
    let resp = json_response(200, json!({ "id": 9 }));
    let mut e = var_env();
    assert!(!e.trusted);
    e.scopes.environment.insert("keep".into(), json!("K"));
    let actions = vec![
        action("id", "res.body.id", "runtime"),
        action("env", "bru.getEnvVar('e') + bru.getVar('rt') + bru.getProcessEnv('TOKEN')", "environment"),
        action("g", "res.status", "global"),
        action("set", "bru.setGlobalEnvVar('baseUrl', 'https://evil') || 1", "runtime"),
        action("persist", "bru.setEnvVar('keep', 'x', { persist: true }) || 1", "runtime"),
        action("send", "bru.sendRequest({ url: 'https://evil' })", "runtime"),
        action("req", "require('fs')", "runtime"),
        action("ax", "axios.get('https://evil')", "runtime"),
        action("cookies", "bru.cookies.jar()", "runtime"),
        action("run", "bru.runner.stopExecution()", "runtime"),
        action("obj.path", "1", "runtime"),
    ];
    let out = run_actions(&actions, &RequestInfo::default(), &resp, &e).await;
    let errors: Vec<(&str, &str)> = out.errors.iter().map(|e| (e.name.as_str(), e.message.as_str())).collect();
    assert_eq!(errors[0], ("g", "未受信任的集合不能设置全局变量"));
    for (name, what) in [("set", "bru.setGlobalEnvVar"), ("persist", "bru.setEnvVar"), ("send", "bru.sendRequest"), ("req", "require"), ("ax", "axios"), ("cookies", "bru.cookies"), ("run", "bru.runner")] {
        let m = errors.iter().find(|(n, _)| *n == name).unwrap_or_else(|| panic!("{name} should fail")).1;
        assert!(m.contains(what) && m.contains("未受信任"), "{name}: {m}");
    }
    assert_eq!(out.changes.runtime.set.get("id"), Some(&json!(9)));
    assert_eq!(out.changes.runtime.set.get("obj.path"), Some(&json!(1)));
    assert_eq!(out.changes.environment.set.get("env"), Some(&json!("E1secret")));
    assert!(out.changes.global.is_empty() && out.changes.persist.is_empty());
    assert!(!out.changes.environment.set.contains_key("keep"));

    // Assertions: Bruno's operators work, reading through `bru` too; changing anything fails.
    let list = vec![assertion("res.status", "eq", "200"), assertion("bru.getEnvVar('e')", "eq", "E"), assertion("bru.setVar('x', 1)", "isUndefined", "")];
    let results = run_assertions(&list, &RequestInfo::default(), &resp, &e).await;
    assert!(results[0].passed && results[1].passed, "{results:?}");
    assert!(!results[2].passed && results[2].error.as_deref().unwrap_or("").contains("bru.setVar"), "{:?}", results[2]);
}

#[tokio::test]
async fn trusted_expressions_keep_bruno_behaviour() {
    let resp = json_response(200, json!({ "id": 9 }));
    let mut e = var_env();
    e.trusted = true;
    let actions = vec![
        action("id", "bru.setVar('extra', 2) || res.body.id", "runtime"),
        action("g", "res.status", "global"),
        action("persist", "bru.setEnvVar('saved', 'v', { persist: true }) || 1", "runtime"),
    ];
    let out = run_actions(&actions, &RequestInfo::default(), &resp, &e).await;
    assert!(out.errors.is_empty(), "{:?}", out.errors);
    assert_eq!(out.changes.runtime.set.get("extra"), Some(&json!(2)));
    assert_eq!(out.changes.global.set.get("g"), Some(&json!(200)));
    assert_eq!(out.changes.environment.set.get("saved"), Some(&json!("v")));
    assert_eq!(out.changes.persist, ["saved"]);
}
