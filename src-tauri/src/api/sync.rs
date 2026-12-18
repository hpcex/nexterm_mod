//! The `api` category of config sync (`sync.rs`): collections in Nexterm's data folder
//! (`api/<id>/`, every file but `.env*`; the drafts collection stays local), the global variables
//! (`api_globals.json`, a plain data file) and the values of secret variables
//! (`api_secrets.json`, DPAPI here, so exporting it needs the export password).
//! Collections in folders of the user's are left to git.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use base64::Engine;
use serde_json::{json, Map, Value};

use crate::local_secrets::Kind;

pub const COLLECTIONS_ENTRY: &str = "api_collections";
pub const SECRETS_ENTRY: &str = "api_secrets";

const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_TOTAL: u64 = 64 * 1024 * 1024;
const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn api_dir(base: &Path) -> PathBuf {
    base.join("api")
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty() && !id.eq_ignore_ascii_case(super::DRAFTS_ID) && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A relative path inside a collection that is safe to write.
fn valid_rel(rel: &str) -> bool {
    let p = Path::new(rel);
    !rel.is_empty()
        && !rel.contains('\\')
        && p.components().all(|c| matches!(c, Component::Normal(_)))
        && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(".env"))
}

fn skip_name(name: &str) -> bool {
    name.starts_with(".env") || name.ends_with(".nexterm-tmp") || name == "node_modules" || name == ".git"
}

/// `{ "<id>": { "<relative path>": "<text>" | { "b64": "<bytes>" } } }`; none without collections.
pub fn collections_value(base: &Path) -> Option<Value> {
    let Ok(rd) = fs::read_dir(api_dir(base)) else { return None };
    let mut total = 0u64;
    let mut out = Map::new();
    let mut ids: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().join(nexterm_api::collection::ROOT_FILE).is_file())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(id, _)| valid_id(id))
        .collect();
    ids.sort();
    for (id, dir) in ids {
        let mut files = BTreeMap::new();
        let mut stack = vec![dir.clone()];
        while let Some(d) = stack.pop() {
            let Ok(rd) = fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if skip_name(&name) {
                    continue;
                }
                let path = e.path();
                let Ok(md) = e.metadata() else { continue };
                if md.is_dir() {
                    stack.push(path);
                    continue;
                }
                if md.len() > MAX_FILE || total + md.len() > MAX_TOTAL {
                    continue;
                }
                let Ok(bytes) = fs::read(&path) else { continue };
                total += bytes.len() as u64;
                let rel = path.strip_prefix(&dir).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                let v = match String::from_utf8(bytes) {
                    Ok(text) => Value::String(text),
                    Err(e) => json!({ "b64": B64.encode(e.as_bytes()) }),
                };
                files.insert(rel, v);
            }
        }
        out.insert(id, Value::Object(files.into_iter().collect()));
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

pub type Collections = Vec<(String, Vec<(String, Vec<u8>)>)>;

/// The bundle's collections, checked (ids, paths, sizes).
pub fn parse_collections(value: &Value) -> Result<Collections, String> {
    let bad = |what: &str| format!("{COLLECTIONS_ENTRY}: {} ({what})", crate::sync::code::BAD_FORMAT);
    let mut out = Vec::new();
    let mut total = 0u64;
    for (id, files) in value.as_object().ok_or_else(|| bad("not an object"))? {
        if !valid_id(id) {
            return Err(bad(id));
        }
        let mut list = Vec::new();
        for (rel, v) in files.as_object().ok_or_else(|| bad(id))? {
            if !valid_rel(rel) {
                return Err(bad(rel));
            }
            let bytes = match v {
                Value::String(s) => s.as_bytes().to_vec(),
                Value::Object(o) => B64.decode(o.get("b64").and_then(Value::as_str).ok_or_else(|| bad(rel))?).map_err(|_| bad(rel))?,
                _ => return Err(bad(rel)),
            };
            total += bytes.len() as u64;
            if bytes.len() as u64 > MAX_FILE || total > MAX_TOTAL {
                return Err(bad("too large"));
            }
            list.push((rel.clone(), bytes));
        }
        if !list.iter().any(|(r, _)| r == nexterm_api::collection::ROOT_FILE) {
            return Err(bad("no opencollection.yml"));
        }
        out.push((id.clone(), list));
    }
    Ok(out)
}

/// Writes the collections. Replace: each incoming collection becomes exactly what came (local
/// files it lacks are removed); collections that did not come stay. Merge: incoming files are
/// written, nothing is removed. The previous state goes to `backup_dir`.
pub fn apply_collections(base: &Path, collections: &Collections, replace: bool, backup_dir: &Path) -> Result<(), String> {
    for (id, files) in collections {
        let dir = api_dir(base).join(id);
        if dir.exists() {
            let dest = backup_dir.join("api").join(id);
            copy_dir(&dir, &dest).map_err(|e| e.to_string())?;
            if replace {
                // Remove local files that the incoming collection does not have.
                let keep: std::collections::HashSet<&str> = files.iter().map(|(r, _)| r.as_str()).collect();
                remove_missing(&dir, &dir, &keep).map_err(|e| e.to_string())?;
            }
        }
        for (rel, bytes) in files {
            let path = dir.join(rel);
            if let Some(p) = path.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            nexterm_api::collection::write_atomic(&path, bytes).map_err(|e| format!("{e:#}"))?;
        }
    }
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)?.flatten() {
        let name = e.file_name();
        if skip_name(&name.to_string_lossy()) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            copy_dir(&p, &to.join(&name))?;
        } else {
            fs::copy(&p, to.join(&name))?;
        }
    }
    Ok(())
}

fn remove_missing(root: &Path, dir: &Path, keep: &std::collections::HashSet<&str>) -> std::io::Result<()> {
    for e in fs::read_dir(dir)?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if skip_name(&name) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            remove_missing(root, &p, keep)?;
            if fs::read_dir(&p)?.next().is_none() {
                fs::remove_dir(&p)?;
            }
        } else {
            let rel = p.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            if !keep.contains(rel.as_str()) {
                fs::remove_file(&p)?;
            }
        }
    }
    Ok(())
}

fn secrets_path(base: &Path) -> PathBuf {
    base.join("api_secrets.json")
}

/// The secret values in plain JSON (the bundle encrypts them with the export password); none
/// when there are none.
pub fn secrets_value(base: &Path) -> Option<Value> {
    let v = Kind::ApiSecrets.read(&secrets_path(base), false).ok().flatten()?;
    let non_empty = v.as_object().is_some_and(|o| !o.is_empty());
    non_empty.then_some(v)
}

pub fn parse_secrets(value: &Value) -> Result<Map<String, Value>, String> {
    let bad = || format!("{SECRETS_ENTRY}: {}", crate::sync::code::BAD_FORMAT);
    let obj = value.as_object().ok_or_else(bad)?;
    for envs in obj.values() {
        for vars in envs.as_object().ok_or_else(bad)?.values() {
            if !vars.as_object().ok_or_else(bad)?.values().all(Value::is_string) {
                return Err(bad());
            }
        }
    }
    Ok(obj.clone())
}

/// Writes the secret values (merge: per variable on top of what is here).
pub fn apply_secrets(base: &Path, incoming: &Map<String, Value>, replace: bool) -> Result<(), String> {
    let mut local = if replace { Map::new() } else { Kind::ApiSecrets.read(&secrets_path(base), false).ok().flatten().and_then(|v| v.as_object().cloned()).unwrap_or_default() };
    for (collection, envs) in incoming {
        let target = local.entry(collection.clone()).or_insert_with(|| json!({}));
        for (env, vars) in envs.as_object().into_iter().flatten() {
            let t_env = target.as_object_mut().unwrap().entry(env.clone()).or_insert_with(|| json!({}));
            for (k, v) in vars.as_object().into_iter().flatten() {
                t_env.as_object_mut().unwrap().insert(k.clone(), v.clone());
            }
        }
    }
    let value = Kind::ApiSecrets.protect(Value::Object(local)).map_err(|e| e.to_string())?;
    crate::local_secrets::write_atomic(&secrets_path(base), &value).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collections_round_trip() {
        let a = tempfile::tempdir().unwrap();
        let c = nexterm_api::collection::Collection::create(a.path().join("api").join("abc"), "A").unwrap();
        c.create_request("", "r", nexterm_api::collection::ItemKind::Http).unwrap();
        fs::write(c.root().join(".env"), "SECRET=1").unwrap();
        fs::write(c.root().join("cert.p12"), [0u8, 159, 146, 150]).unwrap();
        nexterm_api::collection::Collection::create(a.path().join("api").join(super::super::DRAFTS_ID), "drafts").unwrap();
        let v = collections_value(a.path()).unwrap();
        assert_eq!(v.as_object().unwrap().keys().collect::<Vec<_>>(), ["abc"]);
        assert!(v["abc"].get(".env").is_none());
        assert!(v["abc"]["cert.p12"].get("b64").is_some());
        let parsed = parse_collections(&v).unwrap();
        let b = tempfile::tempdir().unwrap();
        fs::create_dir_all(b.path().join("api/abc/old")).unwrap();
        fs::write(b.path().join("api/abc/old/x.yml"), "x").unwrap();
        fs::write(b.path().join("api/abc/.env"), "LOCAL=1").unwrap();
        apply_collections(b.path(), &parsed, true, &b.path().join("backup")).unwrap();
        assert!(b.path().join("api/abc/r.yml").is_file());
        assert!(!b.path().join("api/abc/old").exists());
        assert!(b.path().join("api/abc/.env").is_file(), ".env stays local");
        assert!(b.path().join("backup/api/abc/old/x.yml").is_file());
        assert_eq!(fs::read(b.path().join("api/abc/cert.p12")).unwrap(), [0u8, 159, 146, 150]);
    }

    #[test]
    fn rejects_bad_paths() {
        assert!(parse_collections(&json!({ "abc": { "../x.yml": "", "opencollection.yml": "" } })).is_err());
        assert!(parse_collections(&json!({ "_drafts": { "opencollection.yml": "" } })).is_err());
        assert!(parse_collections(&json!({ "abc": { "a.yml": "" } })).is_err());
        assert!(parse_collections(&json!({ "abc": { "opencollection.yml": "", ".env": "x" } })).is_err());
    }
}
