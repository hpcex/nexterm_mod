//! An OpenCollection directory, laid out the way Bruno 3.1+ keeps it:
//!
//! ```text
//! opencollection.yml      collection: version, name, request defaults, docs, extensions
//! nexterm.json            Nexterm's shared settings (Bruno ignores files that are not .yml)
//! .env                    {{process.env.X}}
//! environments/<name>.yml
//! <folder>/folder.yml     folder: name, seq, request defaults, docs
//! <folder>/<request>.yml  one request per file
//! ```
//!
//! Items are addressed by their path relative to the root with `/` separators. Edits arrive as
//! JSON and are merged into the file as it is on disk ([`Node::merge_json`]), so keys keep their
//! order and fields Nexterm does not know survive; files are written the way Bruno writes them.

mod naming;
pub mod order;

use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use naming::{sanitize_name, valid_name};
pub use order::{key_order, FileKind};

use crate::yaml::{self, Map, Node};

pub const ROOT_FILE: &str = "opencollection.yml";
pub const FOLDER_FILE: &str = "folder.yml";
pub const ENV_DIR: &str = "environments";
pub const NEXTERM_FILE: &str = "nexterm.json";
/// `nexterm.json`: `{ "<request path>": true | false }`, a request's own "ignore certificate
/// errors" over the collection's `insecureTls`.
pub const INSECURE_REQUESTS: &str = "insecureTlsRequests";
/// `nexterm.json` maps keyed by request path ([`INSECURE_REQUESTS`],
/// [`crate::proxy::REQUEST_PROXIES`]): they follow renames, moves, deletes and copies.
pub const REQUEST_SETTING_MAPS: [&str; 2] = [INSECURE_REQUESTS, crate::proxy::REQUEST_PROXIES];
const SUPPORTED_MAJOR: &str = "1.";

/// [`Collection::request_insecure`] for a collection directory.
pub fn request_insecure(root: &Path, rel: &str) -> Option<bool> {
    let bytes = fs::read(root.join(NEXTERM_FILE)).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    v.get(INSECURE_REQUESTS)?.get(rel.trim_matches('/'))?.as_bool()
}

/// A request's own settings that `nexterm.json` keeps by its path ([`REQUEST_SETTING_MAPS`]):
/// its proxy and its certificate check. An unsaved request has no path there yet: it keeps them
/// itself and the caller passes them along with the request (`ScriptSetup::request_settings`,
/// the app's commands); its first save writes them ([`Collection::set_request_settings`]).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSettings {
    /// An entry of `requestProxies` (`{ "mode": "direct" }`, `{ "mode": "custom", "config" }`);
    /// none (or anything else): inherit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<Value>,
    /// An entry of `insecureTlsRequests`: true ignores certificate errors, false checks them;
    /// none: as the collection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insecure_tls: Option<bool>,
}

impl RequestSettings {
    /// The settings `nexterm.json` of the collection in `root` has for the request at `rel`.
    pub fn of_path(root: &Path, rel: &str) -> Self {
        let rel = rel.trim_matches('/');
        if rel.is_empty() {
            return Self::default();
        }
        let Some(v) = fs::read(root.join(NEXTERM_FILE)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            return Self::default();
        };
        Self {
            proxy: v.get(crate::proxy::REQUEST_PROXIES).and_then(|m| m.get(rel)).cloned(),
            insecure_tls: v.get(INSECURE_REQUESTS).and_then(|m| m.get(rel)).and_then(Value::as_bool),
        }
    }

    /// The proxy setting (variables not replaced yet).
    pub fn proxy(&self) -> crate::proxy::RequestProxy {
        self.proxy.as_ref().map(crate::proxy::RequestProxy::from_json).unwrap_or_default()
    }

    /// The `requestProxies` entry to keep: "no proxy" and a custom proxy (inherit is no entry).
    fn proxy_entry(&self) -> Option<Value> {
        match self.proxy() {
            crate::proxy::RequestProxy::Inherit => None,
            crate::proxy::RequestProxy::Direct => Some(serde_json::json!({ "mode": "direct" })),
            crate::proxy::RequestProxy::Custom(config) => Some(serde_json::json!({ "mode": "custom", "config": config })),
        }
    }

    /// Nothing of its own: it inherits both.
    pub fn is_empty(&self) -> bool {
        self.proxy_entry().is_none() && self.insecure_tls.is_none()
    }
}

/// Sets (`Some`) or removes the entry `key` of the map `name` in `nexterm.json`'s settings; the
/// map goes once empty. Whether anything changed.
fn set_map_entry(extra: &mut serde_json::Map<String, Value>, name: &str, key: &str, value: Option<Value>) -> bool {
    match value {
        Some(v) => {
            if !extra.get(name).is_some_and(Value::is_object) {
                extra.insert(name.to_string(), Value::Object(serde_json::Map::new()));
            }
            let Some(Value::Object(map)) = extra.get_mut(name) else { return false };
            if map.get(key) == Some(&v) {
                return false;
            }
            map.insert(key.to_string(), v);
            true
        }
        None => {
            let Some(Value::Object(map)) = extra.get_mut(name) else { return false };
            let removed = map.remove(key).is_some();
            if map.is_empty() {
                extra.remove(name);
            }
            removed
        }
    }
}

/// What a tree entry is.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Folder,
    Http,
    Graphql,
    Grpc,
    Websocket,
    Script,
    App,
    Unknown,
}

impl ItemKind {
    pub fn is_request(self) -> bool {
        matches!(self, ItemKind::Http | ItemKind::Graphql | ItemKind::Grpc | ItemKind::Websocket)
    }

    fn of_file(node: &Node) -> ItemKind {
        if node.get("type").and_then(Node::as_str) == Some("script") {
            return ItemKind::Script;
        }
        match node.at(&["info", "type"]).and_then(Node::as_str) {
            Some("http") => ItemKind::Http,
            Some("graphql") => ItemKind::Graphql,
            Some("grpc") => ItemKind::Grpc,
            Some("websocket") => ItemKind::Websocket,
            Some("app") => ItemKind::App,
            // No type: whichever request block the file has.
            None if node.get("http").is_some() => ItemKind::Http,
            None if node.get("graphql").is_some() => ItemKind::Graphql,
            None if node.get("grpc").is_some() => ItemKind::Grpc,
            None if node.get("websocket").is_some() => ItemKind::Websocket,
            _ => ItemKind::Unknown,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub kind: ItemKind,
    /// Folder: its directory; anything else: its file.
    pub path: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// The file could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<TreeNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvSummary {
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Nexterm's own settings of a collection, shared with the team (`nexterm.json`).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NextermSettings {
    /// Environments where requests that change data ask before they are sent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub protected_environments: Vec<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub root: String,
    pub name: String,
    pub tree: TreeNode,
    pub environments: Vec<EnvSummary>,
    pub settings: NextermSettings,
    /// `opencollection.yml` could not be read or has an unsupported version (read only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub read_only: bool,
}

/// A file's content and a hash of its bytes (to notice changes made elsewhere).
#[derive(Debug, Clone)]
pub struct FileData {
    pub node: Node,
    pub hash: String,
}

pub fn content_hash(bytes: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// The kind of file at a relative path.
pub fn file_kind(rel: &str) -> FileKind {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if rel == ROOT_FILE {
        FileKind::Collection
    } else if name == FOLDER_FILE {
        FileKind::Folder
    } else if rel.starts_with(&format!("{ENV_DIR}/")) && !rel[ENV_DIR.len() + 1..].contains('/') {
        FileKind::Environment
    } else {
        FileKind::Request
    }
}

pub struct Collection {
    root: PathBuf,
}

impl Collection {
    /// An existing collection directory.
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        if !root.is_dir() {
            bail!("集合目录不存在：{}", root.display());
        }
        if !root.join(ROOT_FILE).is_file() {
            if root.join("bruno.json").is_file() {
                bail!("bru_format: 这是 Bruno 旧格式（.bru）的集合，请用“导入”转换为 YAML 格式");
            }
            bail!("not_collection: 目录里没有 {ROOT_FILE}，不是 OpenCollection 集合");
        }
        Ok(Self { root })
    }

    /// A new collection in `root` (created when missing; must not already hold one).
    pub fn create(root: impl Into<PathBuf>, name: &str) -> Result<Self> {
        let root = root.into();
        if root.join(ROOT_FILE).exists() {
            bail!("目录里已经有集合：{}", root.display());
        }
        fs::create_dir_all(&root).with_context(|| format!("无法创建目录 {}", root.display()))?;
        let mut m = Map::new();
        m.insert("opencollection", Node::str("1.0.0"));
        let mut info = Map::new();
        info.insert("name", Node::str(name.trim()));
        m.insert("info", Node::Map(info));
        m.insert("bundled", Node::Bool(false));
        m.insert("extensions", Node::map());
        write_atomic(&root.join(ROOT_FILE), yaml::to_bruno_string(&Node::Map(m)).as_bytes())?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// An absolute path for a relative one; refuses anything outside the collection.
    pub fn resolve(&self, rel: &str) -> Result<PathBuf> {
        let rel = rel.trim_matches('/');
        let path = Path::new(rel);
        for c in path.components() {
            match c {
                Component::Normal(_) => {}
                Component::CurDir if rel == "." => {}
                _ => bail!("无效的路径：{rel}"),
            }
        }
        Ok(if rel.is_empty() || rel == "." { self.root.clone() } else { self.root.join(path) })
    }

    fn rel_of(&self, abs: &Path) -> String {
        abs.strip_prefix(&self.root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default()
    }

    // ---- reading ----

    pub fn read(&self, rel: &str) -> Result<FileData> {
        let path = self.resolve(rel)?;
        let bytes = fs::read(&path).with_context(|| format!("无法读取 {rel}"))?;
        let text = String::from_utf8_lossy(&bytes);
        let node = yaml::from_str(&text).with_context(|| format!("{rel} 格式错误"))?;
        Ok(FileData { node, hash: content_hash(&bytes) })
    }

    pub fn settings(&self) -> NextermSettings {
        fs::read(self.root.join(NEXTERM_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// A request's own "ignore certificate errors" (`nexterm.json` `insecureTlsRequests`, keyed
    /// by the request's path: OpenCollection request settings have no such key). `None`: as
    /// the collection.
    pub fn request_insecure(&self, rel: &str) -> Option<bool> {
        request_insecure(&self.root, rel)
    }

    /// Request paths in `nexterm.json` ([`REQUEST_SETTING_MAPS`]) follow a rename or move
    /// (`to`), or go with a delete.
    fn remap_request_settings(&self, from: &str, to: Option<&str>) -> Result<()> {
        let mut settings = self.settings();
        let from = from.trim_matches('/');
        let mut changed = false;
        for name in REQUEST_SETTING_MAPS {
            let Some(Value::Object(map)) = settings.extra.get_mut(name) else { continue };
            let keys: Vec<String> = map.keys().cloned().collect();
            for k in keys {
                let moved = if k == from {
                    Some(to.map(str::to_string))
                } else {
                    k.strip_prefix(&format!("{from}/")).map(|rest| to.map(|t| join_rel(t, rest)))
                };
                if let Some(target) = moved {
                    changed = true;
                    let v = map.remove(&k);
                    if let (Some(t), Some(v)) = (target, v) {
                        map.insert(t, v);
                    }
                }
            }
            if map.is_empty() {
                settings.extra.remove(name);
            }
        }
        if changed {
            self.save_settings(&settings)?;
        }
        Ok(())
    }

    /// A copy of a request (duplicate, "save as") gets the original's own settings in
    /// `nexterm.json` too.
    pub fn copy_request_settings(&self, from: &str, to: &str) -> Result<()> {
        let mut settings = self.settings();
        let from = from.trim_matches('/');
        let mut changed = false;
        for name in REQUEST_SETTING_MAPS {
            if let Some(Value::Object(map)) = settings.extra.get_mut(name) {
                if let Some(v) = map.get(from).cloned() {
                    map.insert(to.to_string(), v);
                    changed = true;
                }
            }
        }
        if changed {
            self.save_settings(&settings)?;
        }
        Ok(())
    }

    /// Makes `own` the request at `rel`'s own settings in `nexterm.json` (an unsaved request's on
    /// its first save, a request copied in from another collection): what it has replaces what
    /// the path had, inherit removes the entry. `nexterm.json` is written only when it changes.
    pub fn set_request_settings(&self, rel: &str, own: &RequestSettings) -> Result<()> {
        let rel = rel.trim_matches('/');
        if rel.is_empty() {
            bail!("无效的路径");
        }
        let mut settings = self.settings();
        let proxy = set_map_entry(&mut settings.extra, crate::proxy::REQUEST_PROXIES, rel, own.proxy_entry());
        let tls = set_map_entry(&mut settings.extra, INSECURE_REQUESTS, rel, own.insecure_tls.map(Value::Bool));
        if proxy || tls {
            self.save_settings(&settings)?;
        }
        Ok(())
    }

    pub fn save_settings(&self, settings: &NextermSettings) -> Result<()> {
        self.ensure_writable()?;
        let mut text = serde_json::to_string_pretty(settings)?;
        text.push('\n');
        write_atomic(&self.root.join(NEXTERM_FILE), text.as_bytes())
    }

    /// Version check of `opencollection.yml`: `None` when Nexterm can edit it.
    fn version_problem(root: &Node) -> Option<String> {
        let v = match root.get("opencollection") {
            Some(Node::Str(s)) => s.clone(),
            Some(Node::Float(f)) => f.to_string(),
            Some(Node::Int(i)) => i.to_string(),
            _ => return None,
        };
        if v.starts_with(SUPPORTED_MAJOR) || v == "1" {
            None
        } else {
            Some(format!("集合格式版本 {v} 高于 Nexterm 支持的 1.x，只能查看"))
        }
    }

    /// Refuses changes to a collection Nexterm only shows: a format version newer than 1.x, or
    /// an `opencollection.yml` that does not parse (writing it would lose what it holds). Every
    /// write below checks, so MCP and the runner cannot change it either.
    pub fn ensure_writable(&self) -> Result<()> {
        let path = self.root.join(ROOT_FILE);
        let Ok(bytes) = fs::read(&path) else { return Ok(()) };
        match yaml::from_str(&String::from_utf8_lossy(&bytes)) {
            Ok(node) => match Self::version_problem(&node) {
                Some(problem) => bail!("read_only: {problem}"),
                None => Ok(()),
            },
            Err(e) => bail!("read_only: {ROOT_FILE} 格式错误，集合只能查看：{e:#}"),
        }
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        let (name, error, read_only) = match self.read(ROOT_FILE) {
            Ok(f) => {
                let name = f.node.at(&["info", "name"]).and_then(Node::as_str).unwrap_or("").to_string();
                let problem = Self::version_problem(&f.node);
                let ro = problem.is_some();
                (name, problem, ro)
            }
            Err(e) => (String::new(), Some(format!("{e:#}")), true),
        };
        let name = if name.is_empty() {
            self.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        } else {
            name
        };
        let mut tree = self.load_folder(&self.root, true)?;
        tree.name = name.clone();
        Ok(Snapshot {
            root: self.root.to_string_lossy().into_owned(),
            name,
            tree,
            environments: self.environments(),
            settings: self.settings(),
            error,
            read_only,
        })
    }

    fn load_folder(&self, dir: &Path, is_root: bool) -> Result<TreeNode> {
        let rel = self.rel_of(dir);
        let dir_name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut node = TreeNode {
            kind: ItemKind::Folder,
            path: rel,
            name: dir_name,
            seq: None,
            method: None,
            tags: Vec::new(),
            error: None,
            children: Vec::new(),
        };
        if !is_root {
            match self.read(&join_rel(&node.path, FOLDER_FILE)) {
                Ok(f) => {
                    if let Some(n) = f.node.at(&["info", "name"]).and_then(Node::as_str).filter(|s| !s.is_empty()) {
                        node.name = n.to_string();
                    }
                    node.seq = f.node.at(&["info", "seq"]).and_then(Node::as_i64);
                    node.tags = tags_of(&f.node);
                }
                Err(e) if dir.join(FOLDER_FILE).exists() => node.error = Some(format!("{e:#}")),
                Err(_) => {}
            }
        }
        let mut folders = Vec::new();
        let mut apps = Vec::new();
        let mut requests = Vec::new();
        let mut entries: Vec<_> = fs::read_dir(dir).with_context(|| format!("无法读取目录 {}", dir.display()))?.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            if ft.is_dir() {
                if is_root && (name == ENV_DIR || name == "mocks") {
                    continue;
                }
                folders.push(self.load_folder(&path, false)?);
                continue;
            }
            if !name.to_ascii_lowercase().ends_with(".yml") || name == FOLDER_FILE || (is_root && name == ROOT_FILE) {
                continue;
            }
            let rel = self.rel_of(&path);
            let stem = name[..name.len() - 4].to_string();
            let item = match self.read(&rel) {
                Ok(f) => {
                    let kind = ItemKind::of_file(&f.node);
                    let block = match kind {
                        ItemKind::Graphql => "graphql",
                        ItemKind::Grpc => "grpc",
                        ItemKind::Websocket => "websocket",
                        _ => "http",
                    };
                    TreeNode {
                        kind,
                        name: f.node.at(&["info", "name"]).and_then(Node::as_str).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(stem),
                        seq: f.node.at(&["info", "seq"]).and_then(Node::as_i64),
                        method: match kind {
                            ItemKind::Http | ItemKind::Graphql => Some(
                                f.node.at(&[block, "method"]).and_then(Node::as_str).unwrap_or(if kind == ItemKind::Graphql { "POST" } else { "GET" }).to_uppercase(),
                            ),
                            ItemKind::Grpc => f.node.at(&["grpc", "methodType"]).and_then(Node::as_str).map(str::to_string),
                            _ => None,
                        },
                        tags: tags_of(&f.node),
                        path: rel,
                        error: None,
                        children: Vec::new(),
                    }
                }
                Err(e) => TreeNode {
                    kind: ItemKind::Unknown,
                    path: rel,
                    name: stem,
                    seq: None,
                    method: None,
                    tags: Vec::new(),
                    error: Some(format!("{e:#}")),
                    children: Vec::new(),
                },
            };
            if item.kind == ItemKind::App {
                apps.push(item);
            } else {
                requests.push(item);
            }
        }
        // Bruno's sidebar order: folders (name, then seq), apps by seq, requests by seq.
        let folders = sort_by_name_then_sequence(folders);
        apps.sort_by_key(|i| i.seq.unwrap_or(i64::MAX));
        requests.sort_by(|a, b| a.seq.unwrap_or(i64::MAX).cmp(&b.seq.unwrap_or(i64::MAX)).then_with(|| a.name.cmp(&b.name)));
        node.children = folders.into_iter().chain(apps).chain(requests).collect();
        Ok(node)
    }

    pub fn environments(&self) -> Vec<EnvSummary> {
        let dir = self.root.join(ENV_DIR);
        let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
        let mut out: Vec<EnvSummary> = entries
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .filter_map(|e| {
                let file = e.file_name().to_string_lossy().into_owned();
                let stem = file.strip_suffix(".yml")?.to_string();
                let rel = format!("{ENV_DIR}/{file}");
                Some(match self.read(&rel) {
                    Ok(f) => EnvSummary {
                        name: f.node.get("name").and_then(Node::as_str).filter(|s| !s.is_empty()).unwrap_or(&stem).to_string(),
                        color: f.node.get("color").and_then(Node::as_str).map(str::to_string),
                        path: rel,
                        error: None,
                    },
                    Err(e) => EnvSummary { name: stem, path: rel, color: None, error: Some(format!("{e:#}")) },
                })
            })
            .collect();
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        out
    }

    // ---- writing ----

    /// Merges `json` into the file at `rel` and writes it. With `base_hash`, refuses when the
    /// file changed since it was read (`conflict:` error); a missing file is created.
    pub fn write(&self, rel: &str, json: &Value, base_hash: Option<&str>) -> Result<String> {
        self.ensure_writable()?;
        let path = self.resolve(rel)?;
        let kind = file_kind(rel);
        let mut node = match fs::read(&path) {
            Ok(bytes) => {
                if let Some(base) = base_hash {
                    if content_hash(&bytes) != base {
                        bail!("conflict: {rel} 已在别处被修改");
                    }
                }
                yaml::from_str(&String::from_utf8_lossy(&bytes)).unwrap_or(Node::map())
            }
            Err(_) => Node::map(),
        };
        if !matches!(node, Node::Map(_)) {
            node = Node::map();
        }
        node.merge_json(json, &move |p| key_order(kind, p));
        let text = yaml::to_bruno_string(&node);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).ok();
        }
        write_atomic(&path, text.as_bytes())?;
        Ok(content_hash(text.as_bytes()))
    }

    /// Writes a node as is (new files).
    fn write_node(&self, rel: &str, node: &Node) -> Result<()> {
        self.ensure_writable()?;
        let path = self.resolve(rel)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        write_atomic(&path, yaml::to_bruno_string(node).as_bytes())
    }

    /// Next `seq` among the requests (or folders) of a folder.
    fn next_seq(&self, parent: &str, folders: bool) -> Result<i64> {
        let dir = self.resolve(parent)?;
        let tree = self.load_folder(&dir, parent.is_empty())?;
        Ok(tree
            .children
            .iter()
            .filter(|c| (c.kind == ItemKind::Folder) == folders)
            .filter_map(|c| c.seq)
            .max()
            .unwrap_or(0)
            + 1)
    }

    /// A new request; returns its path.
    pub fn create_request(&self, parent: &str, name: &str, kind: ItemKind) -> Result<String> {
        self.ensure_writable()?;
        if !kind.is_request() {
            bail!("无法新建这种条目");
        }
        let name = name.trim();
        let file = naming::unique_file(&self.resolve(parent)?, &sanitize_name(name), ".yml")?;
        let rel = join_rel(parent, &file);
        let seq = self.next_seq(parent, false)?;
        self.write_node(&rel, &new_request(name, kind, seq))?;
        Ok(rel)
    }

    /// A new request with the given content (an unsaved request saved for the first time, "save
    /// as", a copy from another collection); returns its path. The file name comes from `name`
    /// by Bruno's rules (unique in `parent`), `info.name` becomes `name`, `info.seq` the next one;
    /// the kind is the content's `info.type`. `parent` must exist.
    pub fn create_request_with(&self, parent: &str, name: &str, json: &Value) -> Result<String> {
        self.ensure_writable()?;
        let name = name.trim();
        if name.is_empty() {
            bail!("名称不能为空");
        }
        let parent = parent.trim_matches('/');
        let dir = self.resolve(parent)?;
        if !dir.is_dir() {
            bail!("目标文件夹不存在：{parent}");
        }
        let mut json = if json.is_object() { json.clone() } else { Value::Object(serde_json::Map::new()) };
        let kind = match json.pointer("/info/type").and_then(Value::as_str) {
            Some("graphql") => ItemKind::Graphql,
            Some("grpc") => ItemKind::Grpc,
            Some("websocket") => ItemKind::Websocket,
            _ => ItemKind::Http,
        };
        // The skeleton of the same kind gives the file name, `seq` and key order; the content
        // replaces it (`write` merges: keys missing from the content go).
        let rel = self.create_request(parent, name, kind)?;
        let seq = self.read(&rel)?.node.at(&["info", "seq"]).and_then(Node::as_i64);
        if !json.get("info").is_some_and(Value::is_object) {
            json["info"] = serde_json::json!({});
        }
        json["info"]["name"] = Value::String(name.to_string());
        if json["info"].get("type").and_then(Value::as_str).is_none() {
            json["info"]["type"] = Value::String("http".into());
        }
        if let Some(seq) = seq {
            json["info"]["seq"] = Value::from(seq);
        }
        if let Err(e) = self.write(&rel, &json, None) {
            let _ = fs::remove_file(self.resolve(&rel)?);
            return Err(e);
        }
        Ok(rel)
    }

    /// A new folder; returns its path.
    pub fn create_folder(&self, parent: &str, name: &str) -> Result<String> {
        self.ensure_writable()?;
        let name = name.trim();
        let dir_name = naming::unique_file(&self.resolve(parent)?, &sanitize_name(name), "")?;
        let rel = join_rel(parent, &dir_name);
        let seq = self.next_seq(parent, true)?;
        fs::create_dir_all(self.resolve(&rel)?)?;
        let mut info = Map::new();
        info.insert("name", Node::str(name));
        info.insert("type", Node::str("folder"));
        info.insert("seq", Node::Int(seq));
        let mut m = Map::new();
        m.insert("info", Node::Map(info));
        // Bruno reads a folder without auth as auth "none", which stops the collection's auth
        // from reaching its requests: new folders inherit explicitly.
        let mut request = Map::new();
        request.insert("auth", Node::str("inherit"));
        m.insert("request", Node::Map(request));
        self.write_node(&join_rel(&rel, FOLDER_FILE), &Node::Map(m))?;
        Ok(rel)
    }

    /// Renames a request (its name and file) or folder (its name and directory). Returns the
    /// new path.
    pub fn rename(&self, rel: &str, new_name: &str) -> Result<String> {
        self.ensure_writable()?;
        let new_name = new_name.trim();
        if new_name.is_empty() {
            bail!("名称不能为空");
        }
        let abs = self.resolve(rel)?;
        let parent_rel = parent_of(rel);
        let parent_abs = self.resolve(&parent_rel)?;
        if abs.is_dir() {
            let folder_rel = join_rel(rel, FOLDER_FILE);
            let mut info = serde_json::Map::new();
            let existing = self.read(&folder_rel).ok();
            let mut json = existing.as_ref().map(|f| f.node.to_json()).unwrap_or_else(|| serde_json::json!({}));
            if let Some(i) = json.get("info").and_then(Value::as_object) {
                info = i.clone();
            }
            info.insert("name".into(), Value::String(new_name.into()));
            info.entry("type").or_insert_with(|| Value::String("folder".into()));
            json["info"] = Value::Object(info);
            self.write(&folder_rel, &json, None)?;
            let wanted = sanitize_name(new_name);
            let current = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if wanted == current || wanted.is_empty() {
                return Ok(rel.to_string());
            }
            let target_name = naming::unique_file(&parent_abs, &wanted, "")?;
            fs::rename(&abs, parent_abs.join(&target_name)).with_context(|| format!("无法重命名 {rel}"))?;
            let new_rel = join_rel(&parent_rel, &target_name);
            self.remap_request_settings(rel, Some(&new_rel))?;
            return Ok(new_rel);
        }
        let f = self.read(rel)?;
        let mut json = f.node.to_json();
        if !json.get("info").is_some_and(Value::is_object) {
            json["info"] = serde_json::json!({});
        }
        json["info"]["name"] = Value::String(new_name.into());
        self.write(rel, &json, Some(&f.hash))?;
        let wanted = format!("{}.yml", sanitize_name(new_name));
        let current = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if wanted == current || wanted == ".yml" {
            return Ok(rel.to_string());
        }
        let target = naming::unique_file(&parent_abs, &sanitize_name(new_name), ".yml")?;
        fs::rename(&abs, parent_abs.join(&target)).with_context(|| format!("无法重命名 {rel}"))?;
        let new_rel = join_rel(&parent_rel, &target);
        self.remap_request_settings(rel, Some(&new_rel))?;
        Ok(new_rel)
    }

    /// Moves a request or folder into `new_parent` at `index` among the siblings of its kind
    /// (folders among folders, requests among requests), renumbering their `seq`. Returns the
    /// new path.
    pub fn move_item(&self, rel: &str, new_parent: &str, index: usize) -> Result<String> {
        self.ensure_writable()?;
        let abs = self.resolve(rel)?;
        let is_dir = abs.is_dir();
        let parent_abs = self.resolve(new_parent)?;
        if !parent_abs.is_dir() {
            bail!("目标文件夹不存在");
        }
        if is_dir && (parent_abs.starts_with(&abs)) {
            bail!("不能把文件夹移到它自己里面");
        }
        let mut new_rel = rel.to_string();
        if parent_of(rel) != new_parent.trim_matches('/') {
            let file = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let (stem, ext) = if is_dir { (file.as_str(), "") } else { (file.strip_suffix(".yml").unwrap_or(&file), ".yml") };
            let target = naming::unique_file(&parent_abs, stem, ext)?;
            fs::rename(&abs, parent_abs.join(&target)).with_context(|| format!("无法移动 {rel}"))?;
            new_rel = join_rel(new_parent, &target);
            self.remap_request_settings(rel, Some(&new_rel))?;
        }
        // Renumber the siblings of the same kind in the new order.
        let tree = self.load_folder(&parent_abs, new_parent.trim_matches('/').is_empty())?;
        let mut siblings: Vec<&TreeNode> = tree.children.iter().filter(|c| (c.kind == ItemKind::Folder) == is_dir).collect();
        let pos = siblings.iter().position(|c| c.path == new_rel).context("移动后找不到条目")?;
        let moved = siblings.remove(pos);
        siblings.insert(index.min(siblings.len()), moved);
        for (i, item) in siblings.iter().enumerate() {
            let seq = i as i64 + 1;
            if item.seq == Some(seq) {
                continue;
            }
            let file_rel = if is_dir { join_rel(&item.path, FOLDER_FILE) } else { item.path.clone() };
            let mut json = self.read(&file_rel).map(|f| f.node.to_json()).unwrap_or_else(|_| serde_json::json!({}));
            if !json.get("info").is_some_and(Value::is_object) {
                json["info"] = serde_json::json!({});
            }
            if is_dir && json["info"].get("name").is_none() {
                json["info"]["name"] = Value::String(item.name.clone());
                json["info"]["type"] = Value::String("folder".into());
            }
            json["info"]["seq"] = Value::from(seq);
            self.write(&file_rel, &json, None)?;
        }
        Ok(new_rel)
    }

    pub fn delete(&self, rel: &str) -> Result<()> {
        self.ensure_writable()?;
        if rel.trim_matches('/').is_empty() || rel == ROOT_FILE {
            bail!("不能删除集合本身");
        }
        let abs = self.resolve(rel)?;
        if abs.is_dir() {
            fs::remove_dir_all(&abs)
        } else {
            fs::remove_file(&abs)
        }
        .with_context(|| format!("无法删除 {rel}"))?;
        self.remap_request_settings(rel, None)
    }

    /// A copy of a request next to it ("<name> copy"), returns its path.
    pub fn duplicate(&self, rel: &str) -> Result<String> {
        self.ensure_writable()?;
        let abs = self.resolve(rel)?;
        if abs.is_dir() {
            bail!("暂不支持复制文件夹");
        }
        let f = self.read(rel)?;
        let name = f.node.at(&["info", "name"]).and_then(Node::as_str).unwrap_or("request").to_string();
        let copy_name = format!("{name} copy");
        let parent = parent_of(rel);
        let file = naming::unique_file(&self.resolve(&parent)?, &sanitize_name(&copy_name), ".yml")?;
        let new_rel = join_rel(&parent, &file);
        let mut node = f.node.clone();
        if let Some(info) = node.as_map_mut().and_then(|m| m.get_mut("info")).and_then(Node::as_map_mut) {
            info.insert("name", Node::str(copy_name));
            info.insert("seq", Node::Int(self.next_seq(&parent, false)?));
        }
        self.write_node(&new_rel, &node)?;
        self.copy_request_settings(rel, &new_rel)?;
        Ok(new_rel)
    }

    // ---- environments ----

    pub fn create_environment(&self, name: &str) -> Result<String> {
        self.ensure_writable()?;
        let name = name.trim();
        if name.is_empty() {
            bail!("名称不能为空");
        }
        if self.environments().iter().any(|e| e.name.eq_ignore_ascii_case(name)) {
            bail!("已有同名环境：{name}");
        }
        let dir = self.root.join(ENV_DIR);
        fs::create_dir_all(&dir)?;
        let file = naming::unique_file(&dir, &sanitize_name(name), ".yml")?;
        let rel = format!("{ENV_DIR}/{file}");
        let mut m = Map::new();
        m.insert("name", Node::str(name));
        self.write_node(&rel, &Node::Map(m))?;
        Ok(rel)
    }

    pub fn rename_environment(&self, rel: &str, new_name: &str) -> Result<String> {
        self.ensure_writable()?;
        let new_name = new_name.trim();
        if new_name.is_empty() {
            bail!("名称不能为空");
        }
        let f = self.read(rel)?;
        let old_name = f.node.get("name").and_then(Node::as_str).unwrap_or("").to_string();
        let mut json = f.node.to_json();
        json["name"] = Value::String(new_name.into());
        self.write(rel, &json, Some(&f.hash))?;
        // Environments that extend this one follow the new name.
        for env in self.environments() {
            if env.path == rel {
                continue;
            }
            if let Ok(other) = self.read(&env.path) {
                if other.node.get("extends").and_then(Node::as_str) == Some(old_name.as_str()) {
                    let mut j = other.node.to_json();
                    j["extends"] = Value::String(new_name.into());
                    self.write(&env.path, &j, None)?;
                }
            }
        }
        let mut settings = self.settings();
        if let Some(p) = settings.protected_environments.iter_mut().find(|p| **p == old_name) {
            *p = new_name.to_string();
            self.save_settings(&settings)?;
        }
        let dir = self.root.join(ENV_DIR);
        let wanted = format!("{}.yml", sanitize_name(new_name));
        if rel.ends_with(&format!("/{wanted}")) {
            return Ok(rel.to_string());
        }
        let file = naming::unique_file(&dir, &sanitize_name(new_name), ".yml")?;
        fs::rename(self.resolve(rel)?, dir.join(&file))?;
        Ok(format!("{ENV_DIR}/{file}"))
    }

    pub fn delete_environment(&self, rel: &str) -> Result<()> {
        self.ensure_writable()?;
        if file_kind(rel) != FileKind::Environment {
            bail!("不是环境文件：{rel}");
        }
        fs::remove_file(self.resolve(rel)?).with_context(|| format!("无法删除 {rel}"))
    }

    /// The environment file of an environment name.
    pub fn environment_path(&self, name: &str) -> Option<String> {
        self.environments().into_iter().find(|e| e.name == name).map(|e| e.path)
    }
}

/// The skeleton of a new request, shaped like Bruno writes one.
pub fn new_request(name: &str, kind: ItemKind, seq: i64) -> Node {
    let mut info = Map::new();
    info.insert("name", Node::str(name));
    info.insert(
        "type",
        Node::str(match kind {
            ItemKind::Graphql => "graphql",
            ItemKind::Grpc => "grpc",
            ItemKind::Websocket => "websocket",
            _ => "http",
        }),
    );
    info.insert("seq", Node::Int(seq));
    let mut m = Map::new();
    m.insert("info", Node::Map(info));
    let http_settings = || {
        let mut s = Map::new();
        s.insert("encodeUrl", Node::Bool(true));
        s.insert("timeout", Node::Int(0));
        s.insert("followRedirects", Node::Bool(true));
        s.insert("maxRedirects", Node::Int(5));
        s.insert("forwardAuthorizationHeader", Node::Bool(true));
        Node::Map(s)
    };
    match kind {
        ItemKind::Graphql => {
            let mut g = Map::new();
            g.insert("method", Node::str("POST"));
            g.insert("url", Node::str(""));
            g.insert("auth", Node::str("inherit"));
            m.insert("graphql", Node::Map(g));
            m.insert("settings", http_settings());
        }
        ItemKind::Grpc => {
            let mut g = Map::new();
            g.insert("url", Node::str(""));
            g.insert("method", Node::str(""));
            g.insert("methodType", Node::str("unary"));
            g.insert("auth", Node::str("inherit"));
            m.insert("grpc", Node::Map(g));
        }
        ItemKind::Websocket => {
            let mut w = Map::new();
            w.insert("url", Node::str(""));
            w.insert("auth", Node::str("inherit"));
            m.insert("websocket", Node::Map(w));
            let mut s = Map::new();
            s.insert("timeout", Node::Int(0));
            s.insert("keepAliveInterval", Node::Int(0));
            m.insert("settings", Node::Map(s));
        }
        _ => {
            let mut h = Map::new();
            h.insert("method", Node::str("GET"));
            h.insert("url", Node::str(""));
            h.insert("auth", Node::str("inherit"));
            m.insert("http", Node::Map(h));
            m.insert("settings", http_settings());
        }
    }
    Node::Map(m)
}

fn tags_of(node: &Node) -> Vec<String> {
    node.at(&["info", "tags"])
        .and_then(Node::as_seq)
        .map(|s| s.iter().filter_map(|t| t.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// Bruno's `sortByNameThenSequence`: alphabetical, then each item with a valid `seq` is put at
/// position `seq - 1`.
fn sort_by_name_then_sequence(mut items: Vec<TreeNode>) -> Vec<TreeNode> {
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    let (mut with_seq, mut out): (Vec<TreeNode>, Vec<TreeNode>) = items.into_iter().partition(|i| i.seq.is_some_and(|s| s > 0));
    with_seq.sort_by_key(|i| i.seq.unwrap_or(0));
    for item in with_seq {
        let pos = (item.seq.unwrap_or(1) - 1) as usize;
        // Same seq as the item already there: after it.
        let mut at = pos.min(out.len());
        while at < out.len() && out[at].seq == item.seq {
            at += 1;
        }
        out.insert(at, item);
    }
    out
}

pub fn join_rel(parent: &str, name: &str) -> String {
    let parent = parent.trim_matches('/');
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

pub fn parent_of(rel: &str) -> String {
    let rel = rel.trim_matches('/');
    rel.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default()
}

/// Write through a temporary file in the same directory, then rename over the target.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or_else(|| anyhow!("无效的路径"))?;
    let tmp = dir.join(format!(".{}.nexterm-tmp", path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()));
    fs::write(&tmp, bytes).with_context(|| format!("无法写入 {}", path.display()))?;
    fs::rename(&tmp, path).or_else(|_| {
        // Windows refuses to rename over a file another program holds open: write in place.
        let r = fs::write(path, bytes);
        let _ = fs::remove_file(&tmp);
        r
    })
    .with_context(|| format!("无法写入 {}", path.display()))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod schema_tests;
