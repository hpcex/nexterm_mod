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
