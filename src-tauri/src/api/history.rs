//! Request history of the API workbench: kept on this machine only (`<data>/api_history/`),
//! never synced. `index.json` lists the newest entries (`settings.extra.apiHistoryLimit`, default
//! [`MAX_ENTRIES`]); each entry's
//! details (request as sent, timeline, up to 1 MB of the body) are in `<id>.json`. Values of
//! secret variables are masked before anything is written.

use std::path::PathBuf;
use std::sync::Mutex;

use base64::Engine;
use nexterm_api::run::RunSummary;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app_paths::data_dir;

pub const MAX_ENTRIES: usize = 500;
/// Bounds of the user's `apiHistoryLimit`.
pub const LIMIT_RANGE: (usize, usize) = (10, 100_000);

/// The number of entries to keep for a setting value (missing or invalid: [`MAX_ENTRIES`]).
pub fn limit_of(setting: Option<&Value>) -> usize {
    setting
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|n| (n as usize).clamp(LIMIT_RANGE.0, LIMIT_RANGE.1))
        .unwrap_or(MAX_ENTRIES)
}

const MAX_BODY: usize = 1024 * 1024;
const MASK: &str = "••••••";

static LOCK: Mutex<()> = Mutex::new(());

fn dir() -> PathBuf {
    data_dir().join("api_history")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// Unix milliseconds.
    pub time: i64,
    /// Collection store key (`id:...` / `path:...`).
    pub collection: String,
    pub root: String,
    pub path: String,
    pub name: String,
    pub method: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    pub total_ms: f64,
    pub body_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub entry: Entry,
    pub summary: Value,
    /// Base64 of (the start of) the body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub body_truncated: bool,
    /// Charset of a text body (`UTF-8` once secrets were masked in it); worked out on reading
    /// when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charset: Option<String>,
}

/// Charset of a stored body from the summary's `Content-Type` (none for binary bodies).
fn body_charset(summary: &Value, body: &[u8]) -> Option<String> {
    let ct = summary.get("headers").and_then(Value::as_array).and_then(|hs| {
        hs.iter().find_map(|h| {
            let pair = h.as_array()?;
            pair.first()?.as_str()?.eq_ignore_ascii_case("content-type").then(|| pair.get(1)?.as_str().map(str::to_string)).flatten()
        })
    });
    let ct = ct.unwrap_or_default();
    let head = &body[..body.len().min(64 * 1024)];
    (!head.is_empty() && super::live::textual(&ct, head)).then(|| nexterm_api::charset::detect(Some(&ct), head).name().to_string())
}

fn read_index() -> Vec<Entry> {
    std::fs::read(dir().join("index.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_index(list: &[Entry]) {
    let _ = std::fs::create_dir_all(dir());
    if let Ok(v) = serde_json::to_value(list) {
        let _ = crate::local_secrets::write_atomic(&dir().join("index.json"), &v);
    }
}

/// Replaces every occurrence of a secret value in all strings of `v`.
pub fn mask(v: &mut Value, secrets: &[String]) {
    match v {
        Value::String(s) => {
            for sec in secrets {
                if s.contains(sec.as_str()) {
                    *s = s.replace(sec.as_str(), MASK);
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| mask(x, secrets)),
        Value::Object(o) => o.values_mut().for_each(|x| mask(x, secrets)),
        _ => {}
    }
}

/// Secret values worth masking (very short ones would mask unrelated text).
pub fn secret_values(secrets: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut out: Vec<String> = secrets.values().filter_map(Value::as_str).filter(|s| s.chars().count() >= 4).map(str::to_string).collect();
    // Longest first, so a secret that contains another is masked whole.
    out.sort_by_key(|s| std::cmp::Reverse(s.len()));
    out
}

pub struct Record<'a> {
    pub collection: &'a str,
    pub root: &'a str,
    pub path: &'a str,
    pub name: &'a str,
    pub summary: &'a RunSummary,
    pub body: Option<&'a [u8]>,
    pub secrets: &'a [String],
    /// Entries to keep (older ones are removed).
    pub max_entries: usize,
}

/// The id of a new entry: the send's request id (the Performance view shows it), else a new one.
fn entry_id(request_id: &str, taken: &[Entry]) -> String {
    let usable = !request_id.is_empty() && request_id.len() <= 64 && request_id.chars().all(|c| c.is_ascii_alphanumeric());
    if usable && !taken.iter().any(|e| e.id == request_id) {
        request_id.to_string()
    } else {
        uuid::Uuid::new_v4().simple().to_string()
    }
}

pub fn record(r: Record<'_>) {
    let _g = LOCK.lock();
    let mut list = read_index();
    let id = entry_id(&r.summary.request_id, &list);
    let time = chrono::Utc::now().timestamp_millis();
    let request = r.summary.request.as_ref();
    let mut url = request.map(|q| q.url.clone()).unwrap_or_else(|| r.summary.url.clone());
    for sec in r.secrets {
        url = url.replace(sec.as_str(), MASK);
    }
    let entry = Entry {
        id: id.clone(),
        time,
        collection: r.collection.to_string(),
        root: r.root.to_string(),
        path: r.path.to_string(),
        name: r.name.to_string(),
        method: request.map(|q| q.method.clone()).unwrap_or_default(),
        url,
        status: r.summary.status,
        total_ms: r.summary.total_ms,
        body_size: r.summary.body_size,
        error: r.summary.error.clone(),
    };
    let mut summary = serde_json::to_value(r.summary).unwrap_or(Value::Null);
    let charset = r.body.and_then(|b| body_charset(&summary, b));
    mask(&mut summary, r.secrets);
    let (body, truncated, charset) = match r.body {
        Some(b) => {
            let cut = b.len() > MAX_BODY;
            let part = if cut { &b[..MAX_BODY] } else { b };
            // A body that contains a secret is masked as text (decoded in its charset, kept as UTF-8).
            let encoding = charset.as_deref().and_then(|c| nexterm_api::charset::encoding_rs::Encoding::for_label(c.as_bytes())).unwrap_or(nexterm_api::charset::encoding_rs::UTF_8);
            let mut text_value = Value::String(encoding.decode_with_bom_removal(part).0.into_owned());
            let had_secret = r.secrets.iter().any(|s| text_value.as_str().is_some_and(|t| t.contains(s.as_str())));
            let (bytes, charset) = if had_secret {
                mask(&mut text_value, r.secrets);
                (text_value.as_str().unwrap_or("").as_bytes().to_vec(), Some("UTF-8".to_string()))
            } else {
                (part.to_vec(), charset)
            };
            (Some(base64::engine::general_purpose::STANDARD.encode(bytes)), cut, charset)
        }
        None => (None, false, None),
    };
    let detail = Detail { entry: entry.clone(), summary, body, body_truncated: truncated, charset };
    let _ = std::fs::create_dir_all(dir());
    if let Ok(v) = serde_json::to_value(&detail) {
        let _ = crate::local_secrets::write_atomic(&dir().join(format!("{id}.json")), &v);
    }
    list.insert(0, entry);
    let keep = r.max_entries.max(1);
    for old in list.iter().skip(keep) {
        let _ = std::fs::remove_file(dir().join(format!("{}.json", old.id)));
    }
    list.truncate(keep);
    write_index(&list);
}

pub fn list(collection: Option<&str>) -> Vec<Entry> {
    let _g = LOCK.lock();
    read_index().into_iter().filter(|e| collection.is_none_or(|c| e.collection == c)).collect()
}

pub fn get(id: &str) -> Option<Detail> {
    if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let mut d: Detail = std::fs::read(dir().join(format!("{id}.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok())?;
    if d.charset.is_none() {
        let body = d.body.as_deref().and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok());
        d.charset = body.and_then(|b| body_charset(&d.summary, &b));
    }
    Some(d)
}

pub fn delete(id: &str) {
    let _g = LOCK.lock();
    let mut list = read_index();
    list.retain(|e| e.id != id);
    if id.chars().all(|c| c.is_ascii_alphanumeric()) {
        let _ = std::fs::remove_file(dir().join(format!("{id}.json")));
    }
    write_index(&list);
}

pub fn clear(collection: Option<&str>) {
    let _g = LOCK.lock();
    let list = read_index();
    let (gone, keep): (Vec<Entry>, Vec<Entry>) = list.into_iter().partition(|e| collection.is_none_or(|c| e.collection == c));
    for e in gone {
        let _ = std::fs::remove_file(dir().join(format!("{}.json", e.id)));
    }
    write_index(&keep);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn masks_secrets_everywhere() {
        let mut secrets = serde_json::Map::new();
        secrets.insert("token".into(), json!("s3cr3t-token"));
        secrets.insert("short".into(), json!("ab"));
        let values = secret_values(&secrets);
        assert_eq!(values, ["s3cr3t-token"]);
        let mut v = json!({ "headers": [{ "name": "Authorization", "value": "Bearer s3cr3t-token" }], "url": "https://x/?k=s3cr3t-token&ab=1" });
        mask(&mut v, &values);
        assert_eq!(v["headers"][0]["value"], format!("Bearer {MASK}"));
        assert_eq!(v["url"], format!("https://x/?k={MASK}&ab=1"));
    }

    #[test]
    fn entry_ids_follow_the_request_id() {
        let id = nexterm_api::run::new_request_id();
        assert_eq!(entry_id(&id, &[]), id);
        // Not usable as a file name, or already taken: a new one.
        for bad in ["", "../x", "a b"] {
            let other = entry_id(bad, &[]);
            assert_eq!(other.len(), 32);
            assert_ne!(other, bad);
        }
        let taken = Entry {
            id: id.clone(),
            time: 0,
            collection: String::new(),
            root: String::new(),
            path: String::new(),
            name: String::new(),
            method: String::new(),
            url: String::new(),
            status: None,
            total_ms: 0.0,
            body_size: 0,
            error: None,
        };
        assert_ne!(entry_id(&id, &[taken]), id);
    }

    #[test]
    fn limit_setting() {
        assert_eq!(limit_of(None), MAX_ENTRIES);
        assert_eq!(limit_of(Some(&json!("x"))), MAX_ENTRIES);
        assert_eq!(limit_of(Some(&json!(2000))), 2000);
        assert_eq!(limit_of(Some(&json!(1))), LIMIT_RANGE.0);
        assert_eq!(limit_of(Some(&json!(1e9))), LIMIT_RANGE.1);
    }
}
