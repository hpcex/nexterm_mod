//! `{{variable}}` interpolation, the way Bruno does it (`bruno-common/src/interpolate`,
//! `bruno-electron/src/ipc/network/interpolate-vars.js`):
//!
//! - scopes, later ones winning: global environment, collection, environment, folder, request,
//!   OAuth2 credentials, runtime; plus `process.env.*` from the collection's `.env`;
//! - `{{$name}}` dynamic values ([`dynamic`]), generated anew at each use;
//! - names are looked up like lodash `get`: a key that exists as is first (`user.name`), else a
//!   path (`user.address[0].city`); objects are written as JSON;
//! - values that contain `{{...}}` are resolved in turn, each name once (no loops);
//! - unknown names stay as typed and are reported.

pub mod dynamic;

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

/// Variables by scope, lowest priority first.
#[derive(Debug, Clone, Default)]
pub struct Scopes {
    pub global: Map<String, Value>,
    pub collection: Map<String, Value>,
    pub environment: Map<String, Value>,
    pub folder: Map<String, Value>,
    pub request: Map<String, Value>,
    pub oauth2: Map<String, Value>,
    pub runtime: Map<String, Value>,
    pub process_env: Map<String, Value>,
}

impl Scopes {
    /// The flat lookup object (`process.env` nested under `process`).
    pub fn combined(&self) -> Value {
        let mut m = Map::new();
        for scope in [&self.global, &self.collection, &self.environment, &self.folder, &self.request, &self.oauth2, &self.runtime] {
            for (k, v) in scope {
                m.insert(k.clone(), v.clone());
            }
        }
        let mut env = Map::new();
        env.insert("env".into(), Value::Object(self.process_env.clone()));
        m.insert("process".into(), Value::Object(env));
        Value::Object(m)
    }

    /// Where a name's value comes from (highest scope first), for the editor's hover.
    pub fn source_of(&self, name: &str) -> Option<(&'static str, Value)> {
        if let Some(rest) = name.strip_prefix("process.env.") {
            return self.process_env.get(rest).map(|v| ("processEnv", v.clone()));
        }
        let scopes: [(&'static str, &Map<String, Value>); 7] = [
            ("runtime", &self.runtime),
            ("oauth2", &self.oauth2),
            ("request", &self.request),
            ("folder", &self.folder),
            ("environment", &self.environment),
            ("collection", &self.collection),
            ("global", &self.global),
        ];
        scopes.iter().find_map(|(n, s)| s.get(name).map(|v| (*n, v.clone())))
    }
}

/// Interpolates strings against one set of variables, collecting unknown names.
pub struct Interpolator {
    vars: Value,
    unresolved: Vec<String>,
}

impl Interpolator {
    pub fn new(scopes: &Scopes) -> Self {
        Self { vars: scopes.combined(), unresolved: Vec::new() }
    }

    pub fn from_value(vars: Value) -> Self {
        Self { vars, unresolved: Vec::new() }
    }

    pub fn vars(&self) -> &Value {
        &self.vars
    }

    /// Names that were not found, each once, in order of first use.
    pub fn unresolved(&self) -> &[String] {
        &self.unresolved
    }

    pub fn take_unresolved(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unresolved)
    }

    pub fn interpolate(&mut self, s: &str) -> String {
        self.run(s, false)
    }

    /// Dynamic values are JSON-escaped (for JSON bodies); variable values are not, like Bruno.
    pub fn interpolate_json(&mut self, s: &str) -> String {
        self.run(s, true)
    }

    fn run(&mut self, s: &str, escape_json: bool) -> String {
        if !s.contains("{{") {
            return s.to_string();
        }
        let prepared = prepare_mock(s, escape_json);
        let mut visited = HashSet::new();
        let mut results = HashMap::new();
        let mut unresolved = Vec::new();
        let out = replace(&prepared, &self.vars, escape_json, &mut visited, &mut results, &mut unresolved);
        for u in unresolved {
            if !self.unresolved.contains(&u) {
                self.unresolved.push(u);
            }
        }
        out
    }
}

/// `{{$keyword}}` → generated value (unknown keywords stay).
fn prepare_mock(s: &str, escape_json: bool) -> String {
    replace_placeholders(s, |inner| {
        let kw = inner.strip_prefix('$')?;
        if kw.is_empty() || !kw.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
        let v = dynamic::generate(kw)?;
        Some(if escape_json { escape_json_string(&v) } else { v })
    })
}

fn escape_json_string(s: &str) -> String {
    if !s.contains(['\\', '\n', '\r', '\t', '"']) {
        return s.to_string();
    }
    s.replace('\\', "\\\\").replace('\n', "\\n").replace('\r', "\\r").replace('\t', "\\t").replace('"', "\\\"")
}

/// Calls `f` with the inside of each `{{...}}` (no `}` inside, at least one character); `Some`
/// replaces the placeholder.
fn replace_placeholders(s: &str, mut f: impl FnMut(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        // `[^}]+` then `}}`
        let end = after.find('}');
        match end {
            Some(e) if e > 0 && after[e..].starts_with("}}") => {
                let inner = &after[..e];
                match f(inner) {
                    Some(v) => out.push_str(&v),
                    None => {
                        out.push_str("{{");
                        out.push_str(inner);
                        out.push_str("}}");
                    }
                }
                rest = &after[e + 2..];
            }
            _ => {
                // Not a placeholder here: keep one `{` and look again from the next character.
                out.push('{');
                rest = &rest[start + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn has_placeholder(s: &str) -> bool {
    let mut found = false;
    replace_placeholders(s, |_| {
        found = true;
        None
    });
    found
}

fn replace(
    s: &str,
    vars: &Value,
    escape_json: bool,
    visited: &mut HashSet<String>,
    results: &mut HashMap<String, String>,
    unresolved: &mut Vec<String>,
) -> String {
    let mut current = s.to_string();
    loop {
        let mut changed = false;
        let next = replace_placeholders(&current, |name| {
            let key = format!("{{{{{name}}}}}");
            if let Some(r) = results.get(&key) {
                return Some(r.clone());
            }
            changed = true;
            let found = lookup(vars, name);
            let replacement = found.map(|v| value_text(&v));
            if let Some(text) = &replacement {
                if has_placeholder(text) && !visited.contains(&key) {
                    visited.insert(key.clone());
                    // Dynamic values inside variable values are generated too.
                    let text = prepare_mock(text, escape_json);
                    let r = replace(&text, vars, escape_json, visited, results, unresolved);
                    results.insert(key, r.clone());
                    return Some(r);
                }
            }
            visited.insert(key.clone());
            let r = match replacement {
                Some(t) => t,
                None => {
                    if !unresolved.iter().any(|u| u == name) {
                        unresolved.push(name.to_string());
                    }
                    key.clone()
                }
            };
            results.insert(key, r.clone());
            Some(r)
        });
        current = next;
        if !changed {
            return current;
        }
    }
}

/// JavaScript `String(value)` / `JSON.stringify` for objects.
pub fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 && f.abs() < 1e21 {
                    format!("{}", f as i128)
                } else {
                    f.to_string()
                }
            } else {
                n.to_string()
            }
        }
        other => other.to_string(),
    }
}

/// lodash `get(obj, path)`.
pub fn lookup(obj: &Value, path: &str) -> Option<Value> {
    if let Some(v) = obj.get(path) {
        return Some(v.clone());
    }
    let segments = parse_path(path)?;
    let mut cur = obj;
    for seg in &segments {
        cur = match cur {
            Value::Object(m) => m.get(seg.as_str())?,
            Value::Array(a) => a.get(seg.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(cur.clone())
}

/// `a.b[0]["c"]` → `["a", "b", "0", "c"]`.
fn parse_path(path: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = path.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '.' => {
                out.push(std::mem::take(&mut cur));
            }
            '[' => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                let quote = match chars.peek() {
                    Some('"') | Some('\'') => chars.next(),
                    _ => None,
                };
                let mut seg = String::new();
                loop {
                    let ch = chars.next()?;
                    if let Some(q) = quote {
                        if ch == q && chars.peek() == Some(&']') {
                            chars.next();
                            break;
                        }
                    } else if ch == ']' {
                        break;
                    }
                    seg.push(ch);
                }
                out.push(seg);
                // A `.` right after `]` separates the next key.
                if chars.peek() == Some(&'.') {
                    chars.next();
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() || out.is_empty() {
        out.push(cur);
    }
    Some(out)
}

/// `.env` contents (`KEY=value`, `export KEY=value`, quotes, `#` comments, `\n` in double quotes).
pub fn parse_dotenv(text: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let line = line.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, rest)) = line.split_once('=') else { continue };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let rest = rest.trim_start();
        let value = match rest.chars().next() {
            Some(q @ ('"' | '\'' | '`')) => {
                // Possibly spanning lines.
                let mut buf = rest[1..].to_string();
                while !buf.contains(q) {
                    match lines.next() {
                        Some(l) => {
                            buf.push('\n');
                            buf.push_str(l);
                        }
                        None => break,
                    }
                }
                let end = buf.find(q).unwrap_or(buf.len());
                let v = buf[..end].to_string();
                if q == '"' {
                    v.replace("\\n", "\n").replace("\\r", "\r")
                } else {
                    v
                }
            }
            _ => {
                let v = match rest.find(" #") {
                    Some(i) => &rest[..i],
                    None => rest,
                };
                v.trim().to_string()
            }
        };
        out.insert(key.to_string(), Value::String(value));
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn interp(vars: Value, s: &str) -> (String, Vec<String>) {
        let mut i = Interpolator::from_value(vars);
        let out = i.interpolate(s);
        (out, i.take_unresolved())
    }

    #[test]
    fn basics() {
        let vars = json!({ "host": "api.example.com", "base": "https://{{host}}", "n": 5, "obj": { "a": [1, { "b": "x" }] }, "user.name": "dotted", "process": { "env": { "TOKEN": "t" } } });
        assert_eq!(interp(vars.clone(), "{{base}}/v1").0, "https://api.example.com/v1");
        assert_eq!(interp(vars.clone(), "n={{n}}").0, "n=5");
        assert_eq!(interp(vars.clone(), "{{obj.a[1].b}}").0, "x");
        assert_eq!(interp(vars.clone(), "{{obj}}").0, "{\"a\":[1,{\"b\":\"x\"}]}");
        assert_eq!(interp(vars.clone(), "{{user.name}}").0, "dotted");
        assert_eq!(interp(vars.clone(), "Bearer {{process.env.TOKEN}}").0, "Bearer t");
        let (out, missing) = interp(vars.clone(), "{{nope}} and {{ host }} and {{}} {{nope}}");
        assert_eq!(out, "{{nope}} and {{ host }} and {{}} {{nope}}");
        assert_eq!(missing, ["nope", " host "]);
    }

    #[test]
    fn cycles_stop() {
        let vars = json!({ "a": "{{b}}", "b": "{{a}}" });
        let (out, _) = interp(vars, "{{a}}");
        assert!(out.contains("{{"));
    }

    #[test]
    fn dynamic_values() {
        let (out, missing) = interp(json!({}), "{{$randomInt}}-{{$timestamp}}-{{$unknown}}");
        let parts: Vec<&str> = out.split('-').collect();
        assert!(parts[0].parse::<u32>().unwrap() <= 1000);
        assert!(parts[1].parse::<i64>().unwrap() > 1_600_000_000);
        assert_eq!(parts[2], "{{$unknown}}");
        assert_eq!(missing, ["$unknown"]);
        // Each use is new; inside a variable value too.
        let (out, _) = interp(json!({ "id": "{{$guid}}" }), "{{id}}");
        assert_eq!(out.len(), 36);
    }

    #[test]
    fn scope_order() {
        let mut s = Scopes::default();
        s.collection.insert("x".into(), json!("collection"));
        s.environment.insert("x".into(), json!("env"));
        s.runtime.insert("y".into(), json!("rt"));
        let mut i = Interpolator::new(&s);
        assert_eq!(i.interpolate("{{x}} {{y}}"), "env rt");
        assert_eq!(s.source_of("x").unwrap().0, "environment");
    }

    #[test]
    fn dotenv() {
        let env = parse_dotenv("# c\nA=1\nexport B = two words # note\nC=\"multi\\nline\"\nD='raw\\n'\nE=\"x\ny\"\n");
        assert_eq!(env["A"], "1");
        assert_eq!(env["B"], "two words");
        assert_eq!(env["C"], "multi\nline");
        assert_eq!(env["D"], "raw\\n");
        assert_eq!(env["E"], "x\ny");
    }
}
