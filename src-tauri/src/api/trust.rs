//! Collection trust, like VS Code's workspace trust: scripts of a collection in a folder of the
//! user's (a repository cloned from somewhere) only run after the user trusted it once; until
//! then its proxy setting is ignored too. Collections in Nexterm's data folder were made or
//! imported by the user and are trusted. The list is `<data>/api_trust.json` (this machine).

use std::path::PathBuf;
use std::sync::Mutex;

use nexterm_api::collection::Collection;
use nexterm_api::yaml::Node;
use serde_json::Value;

use crate::app_paths::data_dir;

static LOCK: Mutex<()> = Mutex::new(());

fn path() -> PathBuf {
    data_dir().join("api_trust.json")
}

fn read() -> Vec<String> {
    std::fs::read(path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Whether the collection with store key `key` may run scripts.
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

fn node_has_scripts(n: &Node) -> bool {
    let non_empty = |v: Option<&Node>| v.and_then(Node::as_seq).is_some_and(|s| s.iter().any(|x| x.get("code").and_then(Node::as_str).is_some_and(|c| !c.trim().is_empty())));
    non_empty(n.at(&["runtime", "scripts"])) || non_empty(n.at(&["request", "scripts"])) || n.get("type").and_then(Node::as_str) == Some("script")
}

/// Whether anything in the collection is script code (request / folder / collection scripts,
/// script files).
pub fn has_scripts(c: &Collection) -> bool {
    let mut stack = vec![c.root().to_path_buf()];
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
                return true;
            }
            if !name.ends_with(".yml") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            if !text.contains("scripts") && !text.contains("type: script") {
                continue;
            }
            if nexterm_api::yaml::from_str(&text).is_ok_and(|n| node_has_scripts(&n)) {
                return true;
            }
        }
    }
    false
}
