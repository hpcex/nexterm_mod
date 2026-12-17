//! Collection trust, like VS Code's workspace trust. A collection in a folder of the user's (a
//! repository cloned from somewhere) gets nothing that runs code, changes where requests go or
//! weakens how they are checked until the user trusted it once: its scripts don't run, its proxy
//! (`config.proxy`) and its requests' own proxies (`nexterm.json` `requestProxies`) are ignored,
//! so are `insecureTls`, `caCertificate` and client certificates, NTLM
//! cannot sign in as the Windows logon, `process.env` holds only its `.env` files (not this
//! machine's environment), and assertion / post-response variable expressions only read.
//! Collections in Nexterm's data folder, and ones the user made or imported into a folder, are
//! trusted. The list is `<data>/api_trust.json` (this machine).

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use nexterm_api::collection::{Collection, ENV_DIR, ROOT_FILE};
use nexterm_api::yaml::Node;
use serde::Serialize;
use serde_json::Value;

use crate::app_paths::data_dir;

static LOCK: Mutex<()> = Mutex::new(());

fn path() -> PathBuf {
    data_dir().join("api_trust.json")
}

fn read() -> Vec<String> {
    std::fs::read(path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Whether the collection with store key `key` is trusted.
pub fn trusted(key: &str) -> bool {
    key.starts_with("id:") || read().iter().any(|k| k == key)
}

pub fn set(key: &str, trust: bool) {
    let _g = LOCK.lock();
    let mut list = read();
    list.retain(|k| k != key);
    if trust {
        list.push(key.to_string());
    }
    let _ = crate::local_secrets::write_atomic(&path(), &Value::from(list));
}

/// What trusting a collection turns on, as found in its files.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    /// Script code: request / folder / collection scripts, `.js` files.
    pub scripts: bool,
    /// The collection's proxy (`host:port`), used when the session goes direct.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<String>,
    /// Requests' own proxies (`nexterm.json` `requestProxies`, mode `custom`): `host:port` as
    /// written (variables not replaced).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub request_proxies: Vec<String>,
    /// `nexterm.json` `insecureTls`: certificates are not checked.
    pub insecure_tls: bool,
    /// `nexterm.json` `caCertificate`: another trusted root.
    pub ca_certificate: bool,
    /// Client certificates of the collection or an environment.
    pub client_certificates: bool,
    /// NTLM with no user name and password: signs in as the Windows logon.
    pub windows_logon: bool,
    /// `process.env` names the collection's `.env` files don't define (read from this
    /// machine's environment once trusted).
    pub system_env: Vec<String>,
    /// Body files (file bodies, multipart file parts) outside the collection folder: absolute
    /// paths or `..` (uploaded only once trusted). Variables in a path aren't resolved here.
    pub outside_files: Vec<String>,
}

impl Features {
    pub fn any(&self) -> bool {
        self.scripts || self.proxy.is_some() || !self.request_proxies.is_empty() || self.insecure_tls || self.ca_certificate || self.client_certificates || self.windows_logon || !self.system_env.is_empty() || !self.outside_files.is_empty()
    }
}

fn node_has_scripts(n: &Node) -> bool {
    let non_empty = |v: Option<&Node>| v.and_then(Node::as_seq).is_some_and(|s| s.iter().any(|x| x.get("code").and_then(Node::as_str).is_some_and(|c| !c.trim().is_empty())));
    non_empty(n.at(&["runtime", "scripts"])) || non_empty(n.at(&["request", "scripts"])) || n.get("type").and_then(Node::as_str) == Some("script")
}

/// Client certificate entries that are not disabled.
pub fn enabled_certificates(v: Option<&Value>) -> bool {
    v.and_then(Value::as_array).is_some_and(|a| a.iter().any(|c| c.get("disabled").and_then(Value::as_bool) != Some(true)))
}

/// An NTLM auth object (anywhere in a file) with no user name and no password.
fn ntlm_windows_logon(v: &Value) -> bool {
    match v {
        Value::Object(o) => {
            let empty = |k: &str| o.get(k).is_none_or(|x| x.is_null() || x.as_str().is_some_and(|s| s.trim().is_empty()));
            (o.get("type").and_then(Value::as_str) == Some("ntlm") && empty("username") && empty("password")) || o.values().any(ntlm_windows_logon)
        }
        Value::Array(a) => a.iter().any(ntlm_windows_logon),
        _ => false,
    }
}

/// `process.env.NAME` references in a text.
fn process_env_refs(text: &str, out: &mut BTreeSet<String>) {
    const P: &str = "process.env.";
    let mut rest = text;
    while let Some(i) = rest.find(P) {
        rest = &rest[i + P.len()..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(rest.len());
        if end > 0 {
            out.insert(rest[..end].to_string());
        }
        rest = &rest[end..];
    }
}

/// Body file paths of a request file (`http.body` file / multipart file entries, all variants)
/// that point out of the collection folder.
fn outside_body_files(root: &Path, item: &Value, out: &mut BTreeSet<String>) {
    let mut check = |p: &str| {
        let p = p.trim();
        if p.is_empty() || p.contains("{{") {
            return;
        }
        let path = Path::new(p);
        let escapes = path.is_absolute() || path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::Prefix(_)));
        if escapes && nexterm_api::run::file_inside(root, p).is_none() {
            out.insert(p.to_string());
        }
    };
    let Some(body) = item.pointer("/http/body") else { return };
    // One body, or variants `[{ title, selected, body }]`.
    let bodies: Vec<&Value> = match body {
        Value::Array(vs) => vs.iter().filter_map(|v| v.get("body")).collect(),
        b => vec![b],
    };
    for b in bodies {
        let Some(data) = b.get("data").and_then(Value::as_array) else { continue };
        match b.get("type").and_then(Value::as_str) {
            Some("file") => data.iter().filter_map(|f| f.get("filePath").and_then(Value::as_str)).for_each(&mut check),
            Some("multipart-form") => {
                for e in data.iter().filter(|e| e.get("type").and_then(Value::as_str) == Some("file")) {
                    match e.get("value") {
                        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).for_each(&mut check),
                        Some(Value::String(v)) => check(v),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

/// The proxies requests have of their own (`requestProxies` entries in mode `custom`).
fn request_proxies(settings: &nexterm_api::collection::NextermSettings) -> Vec<String> {
    let mut out = BTreeSet::new();
    let Some(map) = settings.extra.get(nexterm_api::proxy::REQUEST_PROXIES).and_then(Value::as_object) else { return Vec::new() };
    for entry in map.values() {
        if let nexterm_api::proxy::RequestProxy::Custom(c) = nexterm_api::proxy::RequestProxy::from_json(entry) {
            let host = c.get("hostname").and_then(Value::as_str).unwrap_or("").trim();
            if host.is_empty() {
                // Not usable (the request fails): nothing to trust.
                continue;
            }
            let port = match c.get("port") {
                Some(Value::String(s)) => s.trim().to_string(),
                Some(Value::Number(n)) => n.to_string(),
                _ => String::new(),
            };
            out.insert(if port.is_empty() { host.to_string() } else { format!("{host}:{port}") });
        }
    }
    out.into_iter().take(20).collect()
}

fn is_env_file(root: &Path, p: &Path) -> bool {
    p.parent().and_then(|d| d.strip_prefix(root).ok()).is_some_and(|d| d == Path::new(ENV_DIR))
}

/// What the collection has that only works once it is trusted.
pub fn features(c: &Collection) -> Features {
    let root = c.root().to_path_buf();
    let mut f = Features::default();
    let settings = c.settings();
    f.insecure_tls = settings.extra.get("insecureTls").and_then(Value::as_bool) == Some(true);
    f.ca_certificate = settings.extra.get("caCertificate").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    let root_json = c.read(ROOT_FILE).map(|f| f.node.to_json()).unwrap_or(Value::Null);
    f.proxy = nexterm_api::proxy::collection_proxy(&root_json).map(|p| format!("{}:{}", p.host, p.port));
    f.request_proxies = request_proxies(&settings);
    f.client_certificates = enabled_certificates(root_json.pointer("/config/clientCertificates"));
    let mut env_refs = BTreeSet::new();
    let mut outside = BTreeSet::new();
    let mut dotenv_files = vec![".env".to_string()];
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            if name.ends_with(".js") {
                f.scripts = true;
                continue;
            }
            if !name.ends_with(".yml") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            process_env_refs(&text, &mut env_refs);
            let env_file = is_env_file(&root, &p);
            let wants_scripts = !f.scripts && (text.contains("scripts") || text.contains("type: script"));
            let wants_ntlm = !f.windows_logon && text.contains("ntlm");
            let wants_files = !env_file && (text.contains("filePath") || text.contains("type: file"));
            if !(wants_scripts || wants_ntlm || env_file || wants_files) {
                continue;
            }
            let Ok(node) = nexterm_api::yaml::from_str(&text) else { continue };
            if wants_files {
                outside_body_files(&root, &node.to_json(), &mut outside);
            }
            if wants_scripts && node_has_scripts(&node) {
                f.scripts = true;
            }
            if wants_ntlm || env_file {
                let json = node.to_json();
                if wants_ntlm && ntlm_windows_logon(&json) {
                    f.windows_logon = true;
                }
                if env_file {
                    f.client_certificates |= enabled_certificates(json.get("clientCertificates"));
                    if let Some(d) = json.get("dotEnvFilePath").and_then(Value::as_str) {
                        dotenv_files.push(d.to_string());
                    }
                }
            }
        }
    }
    // Names the .env files define stay available untrusted.
    for file in &dotenv_files {
        if let Some(text) = nexterm_api::run::file_inside(&root, file).and_then(|p| std::fs::read_to_string(p).ok()) {
            for k in nexterm_api::vars::parse_dotenv(&text).keys() {
                env_refs.remove(k);
            }
        }
    }
    f.system_env = env_refs.into_iter().take(20).collect();
    f.outside_files = outside.into_iter().take(20).collect();
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn features_of_a_collection() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let c = Collection::create(root, "T").unwrap();
        write(root, "a.yml", "info:\n  name: a\nhttp:\n  method: GET\n  url: https://x/{{process.env.FROM_DOTENV}}/{{process.env.HOME_DIR}}\n");
        assert_eq!(features(&c), Features { system_env: vec!["FROM_DOTENV".into(), "HOME_DIR".into()], ..Default::default() });
        write(root, ".env", "FROM_DOTENV=1\n");
        assert_eq!(features(&c).system_env, ["HOME_DIR"]);
        write(root, "environments/dev.yml", "name: dev\ndotEnvFilePath: env/.env.dev\nclientCertificates:\n  - domain: x\n    type: pem\n    disabled: true\n");
        write(root, "env/.env.dev", "HOME_DIR=x\n");
        let f = features(&c);
        assert!(f.system_env.is_empty() && !f.client_certificates && !f.any(), "{f:?}");

        write(root, "environments/dev.yml", "name: dev\nclientCertificates:\n  - domain: x\n    type: pem\n");
        write(root, "b.yml", "info:\n  name: b\nhttp:\n  method: GET\n  url: https://x\n  auth:\n    type: ntlm\n    username: ''\n    password: ''\n");
        write(root, "c.yml", "info:\n  name: c\nhttp:\n  method: GET\n  url: https://x\n  auth:\n    type: ntlm\n    username: bob\n    password: pw\n");
        write(root, "nexterm.json", r#"{ "insecureTls": true, "caCertificate": "ca.pem" }"#);
        let f = features(&c);
        assert!(f.client_certificates && f.windows_logon && f.insecure_tls && f.ca_certificate && !f.scripts && f.proxy.is_none(), "{f:?}");

        let mut root_json = c.read(ROOT_FILE).unwrap().node.to_json();
        root_json["config"] = serde_json::json!({ "proxy": { "inherit": false, "config": { "protocol": "http", "hostname": "p.corp", "port": 3128 } } });
        c.write(ROOT_FILE, &root_json, None).unwrap();
        write(root, "d.yml", "info:\n  name: d\nruntime:\n  scripts:\n    - type: before-request\n      code: bru.setVar('a', 1)\n");
        let f = features(&c);
        assert_eq!(f.proxy.as_deref(), Some("p.corp:3128"));
        assert!(f.scripts);
    }

    #[test]
    fn request_proxies_need_trust() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let c = Collection::create(root, "T").unwrap();
        // "No proxy" only takes a proxy away: nothing to trust.
        write(root, "nexterm.json", r#"{ "requestProxies": { "a.yml": { "mode": "direct" } } }"#);
        assert!(!features(&c).any());
        write(
            root,
            "nexterm.json",
            r#"{ "requestProxies": { "a.yml": { "mode": "direct" }, "b.yml": { "mode": "custom", "config": { "protocol": "socks5", "hostname": "p.corp", "port": 1080 } }, "f/c.yml": { "mode": "custom", "config": { "hostname": "{{proxy}}", "port": "{{port}}" } } } }"#,
        );
        let f = features(&c);
        assert_eq!(f.request_proxies, ["p.corp:1080", "{{proxy}}:{{port}}"]);
        assert!(f.any());
        assert_eq!(serde_json::to_value(&f).unwrap()["requestProxies"][0], "p.corp:1080");
    }

    #[test]
    fn body_files_outside_the_collection() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let c = Collection::create(root, "T").unwrap();
        write(root, "data/in.txt", "x");
        write(
            root,
            "up.yml",
            "info:\n  name: up\nhttp:\n  method: POST\n  url: https://x\n  body:\n    type: multipart-form\n    data:\n      - name: a\n        type: file\n        value:\n          - data/in.txt\n          - ../outside.txt\n      - name: b\n        type: file\n        value:\n          - '{{path}}'\n",
        );
        write(root, "file.yml", "info:\n  name: file\nhttp:\n  method: POST\n  url: https://x\n  body:\n    - title: one\n      selected: true\n      body:\n        type: file\n        data:\n          - filePath: C:/Windows/win.ini\n            selected: true\n");
        let f = features(&c);
        assert_eq!(f.outside_files, ["../outside.txt", "C:/Windows/win.ini"]);
        assert!(f.any());
    }

    #[test]
    fn process_env_names() {
        let mut s = BTreeSet::new();
        process_env_refs("{{process.env.A_1}} process.env. bru.getProcessEnv('X') process.env.b-c", &mut s);
        assert_eq!(s.into_iter().collect::<Vec<_>>(), ["A_1", "b"]);
    }
}
