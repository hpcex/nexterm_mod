//! More `api_*` commands: `.proto` import, copying a request into another collection, the
//! GraphQL schema cache on disk, and secret variables that refer to the credential manager.

use std::path::{Path, PathBuf};

use nexterm_api::collection::{join_rel, Collection, FOLDER_FILE};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, State};

use super::store::{self, SecretRef};
use crate::AppContext;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

// ---- .proto import ----

/// Services, methods and example messages of `.proto` files given to the import dialog.
#[tauri::command]
pub fn api_proto_describe(files: Vec<nexterm_api::grpc::proto_import::ProtoSource>) -> Result<nexterm_api::grpc::proto_import::ProtoImport, String> {
    nexterm_api::grpc::proto_import::describe_sources(&files).map_err(err)
}

// ---- copy a request into another collection ----

/// The collection a request is copied into: one in Nexterm's data folder or a folder on disk.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTarget {
    #[serde(default)]
    pub collection_id: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyDone {
    pub root: String,
    pub path: String,
}

fn target_root(t: &CopyTarget) -> anyhow::Result<PathBuf> {
    if let Some(f) = t.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
        return Ok(PathBuf::from(f));
    }
    let id = t.collection_id.as_deref().map(str::trim).filter(|i| !i.is_empty()).ok_or_else(|| anyhow::anyhow!("没有选择集合"))?;
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        anyhow::bail!("无效的集合 ID：{id}");
    }
    Ok(super::managed_root().join(id))
}

/// Creates the folders of `folders` (relative path, with the source's `folder.yml` names) in
/// `c` when they are missing; returns the path.
fn ensure_folders(c: &Collection, source: Option<&Collection>, folders: &str) -> anyhow::Result<String> {
    let mut at = String::new();
    for seg in folders.split('/').filter(|s| !s.is_empty()) {
        let next = join_rel(&at, seg);
        if !c.resolve(&next)?.is_dir() {
            let name = source
                .and_then(|s| s.read(&join_rel(&next, FOLDER_FILE)).ok())
                .and_then(|f| f.node.at(&["info", "name"]).and_then(|n| n.as_str().map(str::to_string)))
                .unwrap_or_else(|| seg.to_string());
            let created = c.create_folder(&at, &name)?;
            if created != next {
                // The name sanitized differently: use the folder that was made.
                at = created;
                continue;
            }
        }
        at = next;
    }
    Ok(at)
}

/// Copies a request into `parent` of another collection, as a new file (unique name, next
/// `seq`), named `name` (else as it is named). With `keep_folders`, `parent` is ignored and the
/// request goes to the same folder path as in its collection, creating the folders that are
/// missing.
pub fn copy_request(source: &Collection, path: &str, item: Option<Value>, target: &Collection, parent: &str, keep_folders: bool, name: Option<&str>) -> anyhow::Result<String> {
    let json = match item {
        Some(i) if i.is_object() => i,
        _ => source.read(path)?.node.to_json(),
    };
    let own = json.pointer("/info/name").and_then(Value::as_str).filter(|n| !n.trim().is_empty()).unwrap_or("request").to_string();
    let name = name.map(str::trim).filter(|n| !n.is_empty()).map(str::to_string).unwrap_or(own);
    let dest = if keep_folders { ensure_folders(target, Some(source), &nexterm_api::collection::parent_of(path))? } else { parent.trim_matches('/').to_string() };
    target.create_request_with(&dest, &name, &json)
}

/// "Save as" into another collection: a request (with its unsaved edits as `item`, named `name`)
/// copied into a collection of the data folder or a folder on disk.
#[tauri::command]
pub fn api_copy_request(
    app: AppHandle,
    ctx: State<'_, AppContext>,
    root: String,
    path: String,
    item: Option<Value>,
    target: CopyTarget,
    parent: String,
    keep_folders: bool,
    name: Option<String>,
) -> Result<CopyDone, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let target_root = target_root(&target).map_err(err)?;
    if super::canonical(&target_root) == super::canonical(s.collection.root()) {
        return Err("不能复制到同一个集合".into());
    }
    let dest = Collection::open(&target_root).map_err(err)?;
    let rel = copy_request(&s.collection, &path, item, &dest, &parent, keep_folders, name.as_deref()).map_err(err)?;
    let root_text = dest.root().to_string_lossy().into_owned();
    // Panes showing the target collection reload it.
    if let Ok(state) = ctx.apis.by_root(&root_text) {
        ctx.apis.touch(&state);
    }
    let _ = app.emit("api-collection-changed", root_text.clone());
    Ok(CopyDone { root: root_text, path: rel })
}

/// Saves a request that is not in the collection yet (a new, unsaved request, or "save as"):
/// creates `parent/<name>.yml` (Bruno's file naming, unique) with the editor's content in one
/// step. `from`: the saved request a "save as" started from, whose own settings in
/// `nexterm.json` (proxy, certificate check) the new request gets too. Returns the new path.
#[tauri::command]
pub fn api_create_with(ctx: State<'_, AppContext>, root: String, parent: String, name: String, json: Value, from: Option<String>) -> Result<String, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    let rel = s.collection.create_request_with(&parent, &name, &json).map_err(err)?;
    if let Some(from) = from.as_deref().filter(|f| !f.trim().is_empty()) {
        s.collection.copy_request_settings(from, &rel).map_err(err)?;
    }
    ctx.apis.touch(&s);
    Ok(rel)
}

/// The folders of a collection that is not open (for the copy target picker).
#[tauri::command]
pub fn api_collection_folders(target: CopyTarget) -> Result<Vec<String>, String> {
    let root = target_root(&target).map_err(err)?;
    let c = Collection::open(&root).map_err(err)?;
    let snap = c.snapshot().map_err(err)?;
    if snap.read_only {
        return Err(snap.error.unwrap_or_else(|| "集合只读".into()));
    }
    fn walk(n: &nexterm_api::collection::TreeNode, out: &mut Vec<String>) {
        for ch in &n.children {
            if ch.kind == nexterm_api::collection::ItemKind::Folder {
                out.push(ch.path.clone());
                walk(ch, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(&snap.tree, &mut out);
    Ok(out)
}

// ---- GraphQL schema cache ----

const SCHEMA_CACHE_MAX_FILES: usize = 40;
const SCHEMA_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;

fn schema_cache_dir() -> PathBuf {
    crate::app_paths::data_dir().join("api_state").join("graphql")
}

fn schema_cache_file(dir: &Path, key: &str) -> PathBuf {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    dir.join(format!("{h:016x}.json"))
}

/// A schema saved by [`api_gql_schema_cache_put`] (`{ data, savedAt }`), if there is one.
pub fn schema_cache_get(dir: &Path, key: &str) -> Option<Value> {
    let v: Value = serde_json::from_slice(&std::fs::read(schema_cache_file(dir, key)).ok()?).ok()?;
    // Hash collisions: the key is kept in the file.
    (v.get("key").and_then(Value::as_str) == Some(key)).then(|| serde_json::json!({ "data": v.get("data").cloned().unwrap_or(Value::Null), "savedAt": v.get("savedAt").cloned().unwrap_or(Value::Null) }))
}

/// Saves a schema (introspection result or `{ "sdl": text }`), keeping the newest files only.
pub fn schema_cache_put(dir: &Path, key: &str, data: &Value) -> anyhow::Result<()> {
    let text = serde_json::to_vec(&serde_json::json!({ "key": key, "savedAt": chrono::Utc::now().timestamp_millis(), "data": data }))?;
    if text.len() > SCHEMA_CACHE_MAX_BYTES {
        anyhow::bail!("schema 太大，不缓存");
    }
    std::fs::create_dir_all(dir)?;
    nexterm_api::collection::write_atomic(&schema_cache_file(dir, key), &text)?;
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in files.into_iter().skip(SCHEMA_CACHE_MAX_FILES) {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

#[tauri::command]
pub fn api_gql_schema_cache_get(key: String) -> Option<Value> {
    schema_cache_get(&schema_cache_dir(), &key)
}

#[tauri::command]
pub fn api_gql_schema_cache_put(key: String, data: Value) -> Result<(), String> {
    schema_cache_put(&schema_cache_dir(), &key, &data).map_err(err)
}

// ---- secret variables from the credential manager ----

#[tauri::command]
pub fn api_secret_refs_get(ctx: State<'_, AppContext>, root: String, environment: String) -> Result<Map<String, Value>, String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    Ok(store::secret_refs(&s.key, &environment).into_iter().map(|(k, v)| (k, serde_json::to_value(v).unwrap_or(Value::Null))).collect())
}

/// Points a secret variable at a field of a saved credential (`None` removes the reference).
#[tauri::command]
pub fn api_secret_ref_set(ctx: State<'_, AppContext>, root: String, environment: String, name: String, reference: Option<SecretRef>) -> Result<(), String> {
    let s = ctx.apis.by_root(&root).map_err(err)?;
    store::set_secret_ref(&s.key, &environment, &name, reference).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexterm_api::collection::ItemKind;
    use serde_json::json;

    fn temp_root() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn copies_a_request_with_its_folders() {
        let dir = temp_root();
        let src = Collection::create(dir.path().join("a"), "A").unwrap();
        let dst = Collection::create(dir.path().join("b"), "B").unwrap();
        let f = src.create_folder("", "Users & Co").unwrap();
        let inner = src.create_folder(&f, "inner").unwrap();
        let r = src.create_request(&inner, "Get", ItemKind::Graphql).unwrap();
        let mut j = src.read(&r).unwrap().node.to_json();
        j["graphql"]["url"] = json!("https://g/graphql");
        src.write(&r, &j, None).unwrap();
        dst.create_request("", "Get", ItemKind::Http).unwrap();

        // Into the root: next to the request already there, with its own name and seq.
        let copied = copy_request(&src, &r, None, &dst, "", false, None).unwrap();
        assert_eq!(copied, "Get (2).yml");
        let c = dst.read(&copied).unwrap().node.to_json();
        assert_eq!(c["graphql"]["url"], "https://g/graphql");
        assert_eq!(c["info"]["seq"], 2);
        assert_eq!(c["info"]["type"], "graphql");

        // The same folders, created with the source's names; unsaved edits win.
        let mut edited = j.clone();
        edited["graphql"]["url"] = json!("https://edited");
        let kept = copy_request(&src, &r, Some(edited), &dst, "", true, None).unwrap();
        assert_eq!(kept, format!("{f}/inner/Get.yml"));
        assert_eq!(dst.read(&kept).unwrap().node.to_json()["graphql"]["url"], "https://edited");
        assert_eq!(dst.read(&format!("{f}/{FOLDER_FILE}")).unwrap().node.at(&["info", "name"]).and_then(|n| n.as_str().map(str::to_string)).as_deref(), Some("Users & Co"));
        // Again: the folders are reused.
        assert_eq!(copy_request(&src, &r, None, &dst, "", true, None).unwrap(), format!("{f}/inner/Get (2).yml"));
        assert!(copy_request(&src, &r, None, &dst, "missing", false, None).is_err());
        // Saved under another name.
        let named = copy_request(&src, &r, None, &dst, "", false, Some("  Me ")).unwrap();
        assert_eq!(named, "Me.yml");
        assert_eq!(dst.read(&named).unwrap().node.to_json()["info"]["name"], "Me");
    }

    #[test]
    fn schema_cache_keeps_the_newest() {
        let dir = temp_root();
        assert!(schema_cache_get(dir.path(), "k").is_none());
        schema_cache_put(dir.path(), "k", &json!({ "__schema": { "types": [] } })).unwrap();
        let got = schema_cache_get(dir.path(), "k").unwrap();
        assert_eq!(got["data"]["__schema"]["types"], json!([]));
        assert!(got["savedAt"].as_i64().is_some());
        assert!(schema_cache_get(dir.path(), "other").is_none());
        for i in 0..(SCHEMA_CACHE_MAX_FILES + 5) {
            schema_cache_put(dir.path(), &format!("k{i}"), &json!({ "sdl": "type Query { a: Int }" })).unwrap();
        }
        assert!(std::fs::read_dir(dir.path()).unwrap().count() <= SCHEMA_CACHE_MAX_FILES);
    }
}
