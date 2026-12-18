use serde_json::json;

use super::*;

fn temp_collection() -> (tempfile::TempDir, Collection) {
    let dir = tempfile::tempdir().unwrap();
    let c = Collection::create(dir.path().join("svc"), "订单服务").unwrap();
    (dir, c)
}

fn text(c: &Collection, rel: &str) -> String {
    std::fs::read_to_string(c.resolve(rel).unwrap()).unwrap()
}

#[test]
fn new_collection_and_request_look_like_bruno() {
    let (_d, c) = temp_collection();
    assert_eq!(text(&c, ROOT_FILE), "opencollection: 1.0.0\n\ninfo:\n  name: 订单服务\nbundled: false\nextensions: {}\n");
    let rel = c.create_request("", "Create User", ItemKind::Http).unwrap();
    assert_eq!(rel, "Create User.yml");
    assert_eq!(
        text(&c, &rel),
        "info:\n  name: Create User\n  type: http\n  seq: 1\n\nhttp:\n  method: GET\n  url: \"\"\n  auth: inherit\n\nsettings:\n  encodeUrl: true\n  timeout: 0\n  followRedirects: true\n  maxRedirects: 5\n  forwardAuthorizationHeader: true\n"
    );
    let second = c.create_request("", "Create User", ItemKind::Http).unwrap();
    assert_eq!(second, "Create User (2).yml");
    assert_eq!(c.read(&second).unwrap().node.at(&["info", "seq"]), Some(&Node::Int(2)));
}

#[test]
fn snapshot_orders_like_bruno() {
    let (_d, c) = temp_collection();
    let b = c.create_folder("", "b").unwrap();
    let a = c.create_folder("", "a").unwrap();
    c.create_request(&b, "two", ItemKind::Http).unwrap();
    let one = c.create_request(&b, "one", ItemKind::Graphql).unwrap();
    c.move_item(&one, &b, 0).unwrap();
    c.create_environment("dev").unwrap();
    std::fs::create_dir_all(c.root().join("mocks")).unwrap();
    std::fs::write(c.root().join("mocks/x.yml"), "a: 1\n").unwrap();
    let snap = c.snapshot().unwrap();
    assert_eq!(snap.name, "订单服务");
    // Folders keep creation order through their seq (b = 1, a = 2), not the alphabet.
    let names: Vec<_> = snap.tree.children.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(names, ["b", "a"]);
    let b_children: Vec<_> = snap.tree.children[0].children.iter().map(|n| (n.name.as_str(), n.kind, n.method.as_deref())).collect();
    assert_eq!(b_children, [("one", ItemKind::Graphql, Some("POST")), ("two", ItemKind::Http, Some("GET"))]);
    assert_eq!(snap.environments.len(), 1);
    assert_eq!(snap.environments[0].name, "dev");
    let _ = a;
}

#[test]
fn write_merges_and_detects_conflicts() {
    let (_d, c) = temp_collection();
    let rel = c.create_request("", "r", ItemKind::Http).unwrap();
    let f = c.read(&rel).unwrap();
    let mut j = f.node.to_json();
    j["http"]["url"] = json!("{{baseUrl}}/users");
    j["http"]["headers"] = json!([{ "name": "Accept", "value": "application/json" }]);
    j["runtime"] = json!({ "assertions": [{ "operator": "eq", "expression": "res.status", "value": "200" }] });
    let hash = c.write(&rel, &j, Some(&f.hash)).unwrap();
    let out = text(&c, &rel);
    assert!(out.contains("http:\n  method: GET\n  url: \"{{baseUrl}}/users\"\n  headers:\n    - name: Accept\n      value: application/json\n  auth: inherit\n\nruntime:\n  assertions:\n    - expression: res.status\n      operator: eq\n      value: \"200\"\n\nsettings:"), "{out}");
    // Stale base hash.
    let err = c.write(&rel, &j, Some(&f.hash)).unwrap_err();
    assert!(err.to_string().starts_with("conflict:"));
    assert!(c.write(&rel, &j, Some(&hash)).is_ok());
}

#[test]
fn rename_move_delete() {
    let (_d, c) = temp_collection();
    let f = c.create_folder("", "users").unwrap();
    let r = c.create_request("", "list", ItemKind::Http).unwrap();
    let r = c.rename(&r, "List: all users?").unwrap();
    assert_eq!(r, "List- all users-.yml");
    assert_eq!(c.read(&r).unwrap().node.at(&["info", "name"]).and_then(Node::as_str), Some("List: all users?"));
    let moved = c.move_item(&r, &f, 0).unwrap();
    assert_eq!(moved, "users/List- all users-.yml");
    let f2 = c.rename(&f, "people").unwrap();
    assert_eq!(f2, "people");
    assert_eq!(c.read("people/folder.yml").unwrap().node.at(&["info", "name"]).and_then(Node::as_str), Some("people"));
    assert!(c.resolve("../x").is_err());
    assert!(c.resolve("a/../../x").is_err());
    c.delete("people").unwrap();
    assert!(c.snapshot().unwrap().tree.children.is_empty());
}

#[test]
fn environment_rename_updates_extends_and_protection() {
    let (_d, c) = temp_collection();
    let base = c.create_environment("base").unwrap();
    let prod = c.create_environment("prod").unwrap();
    c.write(&prod, &json!({ "name": "prod", "extends": "base", "variables": [{ "name": "token", "secret": true }] }), None).unwrap();
    c.save_settings(&NextermSettings { protected_environments: vec!["base".into()], ..Default::default() }).unwrap();
    let renamed = c.rename_environment(&base, "common").unwrap();
    assert_eq!(renamed, "environments/common.yml");
    assert_eq!(c.read(&prod).unwrap().node.get("extends").and_then(Node::as_str), Some("common"));
    assert_eq!(c.settings().protected_environments, ["common"]);
    assert_eq!(text(&c, &prod), "name: prod\nextends: common\nvariables:\n  - name: token\n    secret: true\n");
}

#[test]
fn newer_versions_are_read_only_in_every_write() {
    let (_d, c) = temp_collection();
    let r = c.create_request("", "r", ItemKind::Http).unwrap();
    let env = c.create_environment("dev").unwrap();
    let f = c.create_folder("", "f").unwrap();
    std::fs::write(c.root().join(ROOT_FILE), "opencollection: 2.0.0\ninfo:\n  name: x\n").unwrap();
    let snap = c.snapshot().unwrap();
    assert!(snap.read_only);
    let refused = |e: anyhow::Error| assert!(e.to_string().starts_with("read_only:"), "{e}");
    refused(c.write(&r, &json!({ "info": { "name": "x" } }), None).unwrap_err());
    refused(c.create_request("", "n", ItemKind::Http).unwrap_err());
    refused(c.create_folder("", "n").unwrap_err());
    refused(c.rename(&r, "n").unwrap_err());
    refused(c.move_item(&r, &f, 0).unwrap_err());
    refused(c.duplicate(&r).unwrap_err());
    refused(c.delete(&r).unwrap_err());
    refused(c.create_environment("prod").unwrap_err());
    refused(c.rename_environment(&env, "prod").unwrap_err());
    refused(c.delete_environment(&env).unwrap_err());
    refused(c.save_settings(&NextermSettings::default()).unwrap_err());
    assert!(c.resolve(&r).unwrap().is_file());
    // An unreadable root file is read only too; 1.x is writable.
    std::fs::write(c.root().join(ROOT_FILE), "opencollection: [\n").unwrap();
    refused(c.write(&r, &json!({}), None).unwrap_err());
    std::fs::write(c.root().join(ROOT_FILE), "opencollection: 1.2.0\ninfo:\n  name: x\n").unwrap();
    assert!(c.rename(&r, "n").is_ok());
}

#[test]
fn request_tls_overrides_follow_renames_moves_and_deletes() {
    let (_d, c) = temp_collection();
    let f = c.create_folder("", "users").unwrap();
    let a = c.create_request(&f, "a", ItemKind::Http).unwrap();
    let b = c.create_request("", "b", ItemKind::Http).unwrap();
    let mut s = c.settings();
    let mut map = serde_json::Map::new();
    map.insert(a.clone(), json!(true));
    map.insert(b.clone(), json!(false));
    s.extra.insert(INSECURE_REQUESTS.into(), Value::Object(map));
    c.save_settings(&s).unwrap();
    assert_eq!(c.request_insecure(&a), Some(true));
    assert_eq!(c.request_insecure(&b), Some(false));
    assert_eq!(c.request_insecure("other.yml"), None);
    let f2 = c.rename(&f, "people").unwrap();
    let a2 = format!("{f2}/a.yml");
    assert_eq!(c.request_insecure(&a2), Some(true));
    assert_eq!(c.request_insecure(&a), None);
    let b2 = c.move_item(&b, &f2, 0).unwrap();
    assert_eq!(c.request_insecure(&b2), Some(false));
    c.delete(&f2).unwrap();
    assert!(c.settings().extra.get(INSECURE_REQUESTS).is_none());
}

#[test]
fn request_proxies_follow_renames_moves_copies_and_deletes() {
    use crate::proxy::{request_proxy, RequestProxy, REQUEST_PROXIES};
    let (_d, c) = temp_collection();
    let f = c.create_folder("", "users").unwrap();
    let a = c.create_request(&f, "a", ItemKind::Http).unwrap();
    let b = c.create_request("", "b", ItemKind::Grpc).unwrap();
    let custom = json!({ "mode": "custom", "config": { "protocol": "socks5", "hostname": "p", "port": 1080 } });
    let mut s = c.settings();
    s.extra.insert(REQUEST_PROXIES.into(), json!({ a.clone(): custom.clone(), b.clone(): { "mode": "direct" } }));
    s.extra.insert(INSECURE_REQUESTS.into(), json!({ a.clone(): true }));
    c.save_settings(&s).unwrap();
    let proxy_of = |p: &str| request_proxy(c.root(), p);
    assert_eq!(proxy_of(&a), RequestProxy::Custom(custom["config"].clone()));
    assert_eq!(proxy_of(&b), RequestProxy::Direct);

    // A renamed folder takes its requests' settings along (both maps).
    let f2 = c.rename(&f, "people").unwrap();
    let a2 = format!("{f2}/a.yml");
    assert_eq!(proxy_of(&a2), RequestProxy::Custom(custom["config"].clone()));
    assert_eq!(proxy_of(&a), RequestProxy::Inherit);
    assert_eq!(c.request_insecure(&a2), Some(true));
    // Renamed and moved requests too.
    let b2 = c.rename(&b, "bee").unwrap();
    assert_eq!(proxy_of(&b2), RequestProxy::Direct);
    let b3 = c.move_item(&b2, &f2, 0).unwrap();
    assert_eq!(proxy_of(&b3), RequestProxy::Direct);
    assert_eq!(proxy_of(&b2), RequestProxy::Inherit);
    // A copy behaves like the original.
    let copy = c.duplicate(&a2).unwrap();
    assert_eq!(proxy_of(&copy), RequestProxy::Custom(custom["config"].clone()));
    assert_eq!(c.request_insecure(&copy), Some(true));
    // Deleting a request drops its entries; the last one removes the map.
    c.delete(&copy).unwrap();
    assert_eq!(proxy_of(&copy), RequestProxy::Inherit);
    assert_eq!(c.settings().extra[REQUEST_PROXIES].as_object().unwrap().len(), 2);
    c.delete(&f2).unwrap();
    let after = c.settings();
    assert!(after.extra.get(REQUEST_PROXIES).is_none() && after.extra.get(INSECURE_REQUESTS).is_none(), "{after:?}");
}

#[test]
fn a_request_s_own_settings_are_read_and_written_by_path() {
    use crate::proxy::{RequestProxy, REQUEST_PROXIES};
    let (_d, c) = temp_collection();
    let a = c.create_request("", "a", ItemKind::Http).unwrap();
    assert_eq!(RequestSettings::of_path(c.root(), &a), RequestSettings::default(), "no nexterm.json");
    let custom = json!({ "mode": "custom", "config": { "protocol": "http", "hostname": "p", "port": 3128 } });
    let own = RequestSettings { proxy: Some(custom.clone()), insecure_tls: Some(false) };
    c.set_request_settings(&a, &own).unwrap();
    assert_eq!(RequestSettings::of_path(c.root(), &a), own);
    assert_eq!(RequestSettings::of_path(c.root(), &a).proxy(), RequestProxy::Custom(custom["config"].clone()));
    assert_eq!(c.request_insecure(&a), Some(false));
    // What else nexterm.json holds stays.
    let mut s = c.settings();
    s.protected_environments = vec!["prod".into()];
    c.save_settings(&s).unwrap();
    // Replacing: "no proxy" and inherit for the certificate check.
    c.set_request_settings(&a, &RequestSettings { proxy: Some(json!({ "mode": "direct" })), insecure_tls: None }).unwrap();
    let got = RequestSettings::of_path(c.root(), &a);
    assert_eq!(got.proxy(), RequestProxy::Direct);
    assert_eq!(got.insecure_tls, None);
    assert!(c.settings().extra.get(INSECURE_REQUESTS).is_none(), "an empty map goes");
    // Inherit (or an unknown mode) removes the entry; nothing is written when nothing changes.
    c.set_request_settings(&a, &RequestSettings { proxy: Some(json!({ "mode": "inherit" })), insecure_tls: None }).unwrap();
    let after = c.settings();
    assert!(after.extra.get(REQUEST_PROXIES).is_none(), "{after:?}");
    assert_eq!(after.protected_environments, ["prod"]);
    let before = std::fs::read(c.root().join(NEXTERM_FILE)).unwrap();
    c.set_request_settings(&a, &RequestSettings::default()).unwrap();
    assert_eq!(std::fs::read(c.root().join(NEXTERM_FILE)).unwrap(), before);
    assert!(RequestSettings::default().is_empty() && !own.is_empty());

    // A run takes the settings given with the request, else nexterm.json's for its path.
    c.set_request_settings(&a, &own).unwrap();
    let setup = crate::run::ScriptSetup { path: a.clone(), ..Default::default() };
    assert_eq!(setup.own_settings(c.root()), own);
    let given = crate::run::ScriptSetup { path: a.clone(), request_settings: Some(RequestSettings::default()), ..Default::default() };
    assert_eq!(given.own_settings(c.root()), RequestSettings::default());
    // Sent the way the app's commands receive them.
    let parsed: RequestSettings = serde_json::from_value(json!({ "proxy": { "mode": "direct" }, "insecureTls": true })).unwrap();
    assert_eq!(parsed, RequestSettings { proxy: Some(json!({ "mode": "direct" })), insecure_tls: Some(true) });
}

#[test]
fn bru_collections_are_refused_with_a_hint() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("bruno.json"), "{}").unwrap();
    let err = Collection::open(dir.path()).err().unwrap();
    assert!(err.to_string().starts_with("bru_format:"));
}

#[test]
fn names() {
    assert_eq!(sanitize_name("  -a/b:c.  "), "a-b-c");
    assert_eq!(sanitize_name("con"), "con_");
    assert_eq!(sanitize_name("..."), "untitled");
    assert!(valid_name("Create user"));
    assert!(!valid_name("a?"));
}

#[test]
fn create_request_with_content() {
    let (_d, c) = temp_collection();
    let f = c.create_folder("", "Users").unwrap();
    c.create_request(&f, "List", ItemKind::Http).unwrap();
    // An unsaved request saved for the first time: its content, the chosen name, the next seq.
    let doc = json!({
        "info": { "name": "New Request", "type": "graphql", "seq": 1 },
        "graphql": { "method": "POST", "url": "https://g/graphql", "body": { "query": "{ me { id } }" } },
        "docs": "x"
    });
    let rel = c.create_request_with(&f, "Who am I?", &doc).unwrap();
    assert_eq!(rel, format!("{f}/Who am I-.yml"));
    let got = c.read(&rel).unwrap().node.to_json();
    assert_eq!(got["info"]["name"], "Who am I?");
    assert_eq!(got["info"]["type"], "graphql");
    assert_eq!(got["info"]["seq"], 2);
    assert_eq!(got["graphql"]["url"], "https://g/graphql");
    assert_eq!(got["docs"], "x");
    // The skeleton's keys the content does not have are gone (no default settings block).
    assert!(got.get("settings").is_none());
    // Bruno's key order.
    assert!(text(&c, &rel).starts_with("info:\n  name: Who am I?\n  type: graphql\n  seq: 2\n\ngraphql:\n"));
    // Same name again: a unique file; empty names and missing folders are refused.
    assert_eq!(c.create_request_with(&f, "Who am I?", &doc).unwrap(), format!("{f}/Who am I- (2).yml"));
    assert!(c.create_request_with(&f, "  ", &doc).is_err());
    assert!(c.create_request_with("missing", "x", &doc).is_err());
    // No content: an HTTP request.
    let plain = c.create_request_with("", "Plain", &json!(null)).unwrap();
    assert_eq!(c.read(&plain).unwrap().node.to_json()["info"]["type"], "http");
}
