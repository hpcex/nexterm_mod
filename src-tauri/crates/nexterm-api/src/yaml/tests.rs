use serde_json::Value;

use super::*;

const CASES: &str = include_str!("../../tests/yaml/cases.expected.json");
const BRUNO: &str = include_str!("../../tests/yaml/bruno.expected.json");

fn bruno_file(name: &str) -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/yaml/bruno").join(name);
    std::fs::read_to_string(path).unwrap()
}

/// Written by npm `yaml` with Bruno's options; parsing and writing again must give the same bytes,
/// and the parsed value must equal the input.
#[test]
fn writer_matches_npm_yaml() {
    let cases: Vec<Value> = serde_json::from_str(CASES).unwrap();
    let mut failures = Vec::new();
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let plain = case["plain"].as_str().unwrap();
        let bruno = case["bruno"].as_str().unwrap();
        let node = match from_str(plain) {
            Ok(n) => n,
            Err(e) => {
                failures.push(format!("{name}: parse error {e}"));
                continue;
            }
        };
        if node.to_json() != case["value"] {
            failures.push(format!("{name}: parsed {} expected {}", node.to_json(), case["value"]));
        }
        let out = to_string(&node);
        if out != plain {
            failures.push(format!("{name}: wrote {out:?} expected {plain:?}"));
        }
        let out = to_bruno_string(&node);
        if out != bruno {
            failures.push(format!("{name}: bruno {out:?} expected {bruno:?}"));
        }
    }
    assert!(failures.is_empty(), "{} failures:\n{}", failures.len(), failures.join("\n"));
}

/// Files from Bruno's own fixtures read and written again the way Bruno would write them.
#[test]
fn bruno_files_round_trip() {
    let files: Vec<Value> = serde_json::from_str(BRUNO).unwrap();
    let mut failures = Vec::new();
    for f in &files {
        let file = f["file"].as_str().unwrap();
        let node = from_str(&bruno_file(file)).unwrap();
        if node.to_json() != f["value"] {
            failures.push(format!("{file}: parsed value differs"));
        }
        let out = to_bruno_string(&node);
        if out != f["bruno"].as_str().unwrap() {
            failures.push(format!("{file}: wrote\n{out}\nexpected\n{}", f["bruno"].as_str().unwrap()));
        }
    }
    assert!(failures.is_empty(), "{} failures:\n{}", failures.len(), failures.join("\n"));
}

fn request_order(path: &[String]) -> &'static [&'static str] {
    match path.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => &["info", "http", "runtime", "settings", "examples", "docs"],
        ["http"] => &["method", "url", "headers", "params", "body", "auth"],
        ["http", "headers", "[]"] => &["name", "value", "description", "disabled"],
        _ => &[],
    }
}

#[test]
fn merge_keeps_unknown_fields_and_order() {
    let text = "info:\n  name: A\n  type: http\n  x-custom: 1\nhttp:\n  method: GET\n  url: https://a\n  body:\n    type: json\n    data: \"{}\"\nzeta: keep\n";
    let mut node = from_str(text).unwrap();
    let mut edited = node.to_json();
    edited["http"]["method"] = "POST".into();
    edited["http"]["headers"] = serde_json::json!([{ "value": "1", "name": "X" }]);
    node.merge_json(&edited, &request_order);
    let out = to_string(&node);
    assert_eq!(
        out,
        "info:\n  name: A\n  type: http\n  x-custom: 1\nhttp:\n  method: POST\n  url: https://a\n  headers:\n    - name: X\n      value: \"1\"\n  body:\n    type: json\n    data: \"{}\"\nzeta: keep\n"
    );
    // Removing a key removes it; unknown fields inside sequence items survive.
    let mut node = from_str("headers:\n  - name: A\n    value: b\n    x-note: k\n").unwrap();
    node.merge_json(&serde_json::json!({ "headers": [{ "name": "A", "value": "c" }] }), &no_order);
    assert_eq!(to_string(&node), "headers:\n  - name: A\n    value: c\n");
    let mut node = from_str("headers:\n  - name: A\n    value: b\n    x-note: k\n").unwrap();
    node.merge_json(&serde_json::json!({ "headers": [{ "name": "A", "value": "c", "x-note": "k" }] }), &no_order);
    assert_eq!(to_string(&node), "headers:\n  - name: A\n    value: c\n    x-note: k\n");
}

#[test]
fn whole_float_survives_merge() {
    let mut node = from_str("a: 1.0\n").unwrap();
    node.merge_json(&serde_json::json!({ "a": 1 }), &no_order);
    assert_eq!(node.get("a"), Some(&Node::Float(1.0)));
}
