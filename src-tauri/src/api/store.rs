//! What the API workbench keeps on this machine, outside the collection directories:
//!
//! - `api_secrets.json`: values of secret environment variables, per collection and environment,
//!   DPAPI-protected (`local_secrets::Kind::ApiSecrets`); the collection files only name them;
//! - `api_secret_refs.json`: secret variables that take their value from the credential manager
//!   (credential id and field only, resolved when a request is sent);
//! - `api_globals.json`: global variables shared by all collections;
//! - `api_state/<key>/cookies.json`: each collection's cookie jar.
//!
//! A collection is keyed by `id:<collection id>` when it lives in Nexterm's data folder (the same
//! on every machine it is synced to) and `path:<folder>` otherwise.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::Result;
use nexterm_api::http::CookieJar;
use nexterm_api::model::Variable;
use serde_json::{json, Map, Value};

use crate::app_paths::data_dir;
use crate::local_secrets::Kind;

static LOCK: Mutex<()> = Mutex::new(());

fn secrets_path() -> PathBuf {
    data_dir().join("api_secrets.json")
}

fn globals_path() -> PathBuf {
    data_dir().join("api_globals.json")
}

/// `{ "<collection key>": { "<environment>": { "<name>": "<value>" } } }`
type SecretMap = BTreeMap<String, BTreeMap<String, BTreeMap<String, String>>>;

fn read_secrets() -> SecretMap {
    Kind::ApiSecrets
        .read(&secrets_path(), true)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn write_secrets(map: &SecretMap) -> Result<()> {
    let value = Kind::ApiSecrets.protect(serde_json::to_value(map)?)?;
    crate::local_secrets::write_atomic(&secrets_path(), &value)
}

/// Secret values of one environment, for sending: stored values, and the values of secrets
/// that refer to a credential of the credential manager (those win).
pub fn secrets(collection: &str, environment: &str) -> Map<String, Value> {
    let mut out = stored_secrets(collection, environment);
    for (name, r) in secret_refs(collection, environment) {
        if let Some(v) = crate::credentials::secret_field(&r.credential, &r.field) {
            out.insert(name, Value::String(v));
        }
    }
    out
}

/// The values kept in `api_secrets.json` only (what the environment editor shows; never the
/// values of credentials).
pub fn stored_secrets(collection: &str, environment: &str) -> Map<String, Value> {
    let _g = LOCK.lock();
    read_secrets()
        .get(collection)
        .and_then(|envs| envs.get(environment))
        .map(|vars| vars.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect())
        .unwrap_or_default()
}

/// A secret variable whose value is a field of a saved credential.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SecretRef {
    /// Credential id.
    pub credential: String,
    /// `password`, `passphrase` or `username`.
    pub field: String,
}

/// `{ "<collection key>": { "<environment>": { "<name>": SecretRef } } }` in
/// `api_secret_refs.json`: ids only, no secrets (this machine only, like the values).
type RefMap = BTreeMap<String, BTreeMap<String, BTreeMap<String, SecretRef>>>;

fn refs_path() -> PathBuf {
    data_dir().join("api_secret_refs.json")
}

fn read_refs() -> RefMap {
    std::fs::read(refs_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_refs(map: &RefMap) -> Result<()> {
    crate::local_secrets::write_atomic(&refs_path(), &serde_json::to_value(map)?)
}

pub fn secret_refs(collection: &str, environment: &str) -> BTreeMap<String, SecretRef> {
    let _g = LOCK.lock();
    read_refs().get(collection).and_then(|envs| envs.get(environment)).cloned().unwrap_or_default()
}

/// Points a secret at a credential field (`None` removes the reference). A reference replaces
/// a stored value.
pub fn set_secret_ref(collection: &str, environment: &str, name: &str, reference: Option<SecretRef>) -> Result<()> {
    if let Some(r) = &reference {
        if !matches!(r.field.as_str(), "password" | "passphrase" | "username") {
            anyhow::bail!("无效的凭据字段：{}", r.field);
        }
    }
    {
        let _g = LOCK.lock();
        let mut map = read_refs();
        let env = map.entry(collection.to_string()).or_default().entry(environment.to_string()).or_default();
        match &reference {
            Some(r) => {
                env.insert(name.to_string(), r.clone());
            }
            None => {
                env.remove(name);
            }
        }
        map.retain(|_, envs| {
            envs.retain(|_, vars| !vars.is_empty());
            !envs.is_empty()
        });
        write_refs(&map)?;
    }
    if reference.is_some() {
        set_secret(collection, environment, name, None)?;
    }
    Ok(())
}

/// Sets (or with `None` removes) one secret value.
pub fn set_secret(collection: &str, environment: &str, name: &str, value: Option<&str>) -> Result<()> {
    let _g = LOCK.lock();
    let mut map = read_secrets();
    let env = map.entry(collection.to_string()).or_default().entry(environment.to_string()).or_default();
    match value {
        Some(v) => {
            env.insert(name.to_string(), v.to_string());
        }
        None => {
            env.remove(name);
        }
    }
    write_secrets(&map)
}

/// Moves the secrets of a renamed environment.
pub fn rename_secret_env(collection: &str, from: &str, to: &str) -> Result<()> {
    let _g = LOCK.lock();
    let mut map = read_secrets();
    if let Some(envs) = map.get_mut(collection) {
        if let Some(vars) = envs.remove(from) {
            envs.insert(to.to_string(), vars);
            write_secrets(&map)?;
        }
    }
    let mut refs = read_refs();
    if let Some(envs) = refs.get_mut(collection) {
        if let Some(vars) = envs.remove(from) {
            envs.insert(to.to_string(), vars);
            write_refs(&refs)?;
        }
    }
    Ok(())
}

/// The whole secret store (sync export), and replacing it (sync import).
pub fn all_secrets() -> Value {
    let _g = LOCK.lock();
    serde_json::to_value(read_secrets()).unwrap_or(json!({}))
}

pub fn replace_secrets(value: &Value) -> Result<()> {
    let _g = LOCK.lock();
    let map: SecretMap = serde_json::from_value(value.clone())?;
    write_secrets(&map)
}

pub fn globals() -> Vec<Variable> {
    std::fs::read(globals_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn set_globals(vars: &[Variable]) -> Result<()> {
    crate::local_secrets::write_atomic(&globals_path(), &serde_json::to_value(vars)?)
}

pub fn global_values() -> Map<String, Value> {
    globals().into_iter().filter(|v| !v.disabled && !v.name.is_empty()).map(|v| (v.name.clone(), v.resolved())).collect()
}

fn state_dir(collection: &str) -> PathBuf {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in collection.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    data_dir().join("api_state").join(format!("{h:016x}"))
}

pub fn load_cookies(collection: &str) -> CookieJar {
    std::fs::read(state_dir(collection).join("cookies.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save_cookies(collection: &str, jar: &CookieJar) -> Result<()> {
    let dir = state_dir(collection);
    std::fs::create_dir_all(&dir)?;
    crate::local_secrets::write_atomic(&dir.join("cookies.json"), &serde_json::to_value(jar)?)
}
