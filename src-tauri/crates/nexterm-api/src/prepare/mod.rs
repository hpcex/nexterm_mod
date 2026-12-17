//! From a request file (plus its folders and the collection) to the request on the wire, the way
//! Bruno prepares one (`bruno-electron/src/ipc/network/prepare-request.js`,
//! `interpolate-vars.js`, `utils/collection.js`):
//!
//! 1. [`draft`]: merge headers (collection → folders → request), resolve auth inheritance, pick
//!    the body and settings. Nothing is interpolated yet: pre-request scripts see and change this.
//! 2. [`finalize`]: interpolate variables, put path parameters into the URL, add a scheme, encode
//!    the URL when the request asks for it, build the body, and apply the simple auth types
//!    (basic, bearer, API key, WSSE). The other auth types are left for [`crate::auth`].

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use base64::Engine;
use bytes::Bytes;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::http::{OutgoingRequest, RequestBody};
use crate::model::{defaults_of, runtime_of, str_of, Body, HttpRequest, HttpSettings, KeyValue, Param, Variable};
use crate::vars::{Interpolator, Scopes};

/// A request file with what it inherits.
#[derive(Debug, Clone)]
pub struct ItemContext {
    pub collection_dir: PathBuf,
    /// `opencollection.yml`.
    pub root: Value,
    /// `folder.yml` of each folder from the outermost to the request's own; `None` when the
    /// folder has no `folder.yml`.
    pub folders: Vec<Option<Value>>,
    /// The request file.
    pub item: Value,
}

/// A request before interpolation.
#[derive(Debug, Clone)]
pub struct Draft {
    pub method: String,
    pub url: String,
    /// Enabled headers after merging, in order (`content-type` lower-cased, like Bruno).
    pub headers: Vec<KeyValue>,
    pub path_params: Vec<Param>,
    pub body: Body,
    /// Effective auth after inheritance: `Value::Null` for none, else the auth object.
    pub auth: Value,
    pub settings: HttpSettings,
    pub graphql: bool,
    /// Body files (file bodies, multipart file parts) must be inside the collection folder: set
    /// for an untrusted collection, whose requests (the runner sends them unattended) must not
    /// upload arbitrary files of this computer.
    pub confine_files: bool,
}

impl Draft {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|h| h.name.eq_ignore_ascii_case(name)).map(|h| h.value.as_str())
    }

    pub fn set_header(&mut self, name: &str, value: &str) {
        match self.headers.iter_mut().find(|h| h.name.eq_ignore_ascii_case(name)) {
            Some(h) => h.value = value.to_string(),
            None => self.headers.push(KeyValue { name: name.to_string(), value: value.to_string(), disabled: false }),
        }
    }

    pub fn remove_header(&mut self, name: &str) {
        self.headers.retain(|h| !h.name.eq_ignore_ascii_case(name));
    }
}

fn collection_http_version(root: &Value) -> Option<String> {
    root.pointer("/request/settings/http/httpVersion").and_then(Value::as_str).map(str::to_string)
}

/// Headers of one level into the merged list: a later level replaces a header of the same name
/// (exact name; `content-type` in any case) in place.
fn merge_headers(into: &mut Vec<KeyValue>, level: &[KeyValue]) {
    for h in level.iter().filter(|h| !h.disabled) {
        let name = if h.name.eq_ignore_ascii_case("content-type") { "content-type".to_string() } else { h.name.clone() };
        match into.iter_mut().find(|e| e.name == name) {
            Some(e) => e.value = h.value.clone(),
            None => into.push(KeyValue { name, value: h.value.clone(), disabled: false }),
        }
    }
}

fn auth_value(v: Option<&Value>) -> Value {
    match v {
        None | Some(Value::Null) => Value::String("none".into()),
        Some(v) => v.clone(),
    }
}

fn is_inherit(v: &Value) -> bool {
    v.as_str() == Some("inherit")
}

fn is_none(v: &Value) -> bool {
    v.as_str() == Some("none") || v.get("type").and_then(Value::as_str) == Some("none")
}

/// The auth a request ends up with (Bruno's `mergeAuth`).
pub fn effective_auth(ctx: &ItemContext, own: Option<&Value>) -> Value {
    let mut effective = auth_value(ctx.root.pointer("/request/auth"));
    for folder in ctx.folders.iter().flatten() {
        // Bruno reads a folder.yml without auth as auth "none", and "none" is not "inherit":
        // such a folder stops the collection's auth. Folders without folder.yml are skipped.
        let fa = auth_value(folder.pointer("/request/auth"));
        if !is_inherit(&fa) {
            effective = fa;
        }
    }
    let own = auth_value(own);
    let chosen = if is_inherit(&own) { effective } else { own };
    if is_none(&chosen) || is_inherit(&chosen) {
        Value::Null
    } else {
        chosen
    }
}

/// Step 1. `None` when the file is not an HTTP / GraphQL request.
pub fn draft(ctx: &ItemContext) -> Option<Draft> {
    let req = HttpRequest::from_item(&ctx.item)?;
    let mut headers = Vec::new();
    merge_headers(&mut headers, &defaults_of(&ctx.root).headers);
    for folder in ctx.folders.iter().flatten() {
        merge_headers(&mut headers, &defaults_of(folder).headers);
    }
    merge_headers(&mut headers, &req.headers);
    let settings = HttpSettings::from_json(ctx.item.get("settings").unwrap_or(&Value::Null), collection_http_version(&ctx.root).as_deref());
    Some(Draft {
        method: req.method,
        url: req.url,
        headers,
        path_params: req.params.into_iter().filter(|p| p.kind == "path" && !p.disabled).collect(),
        body: req.body,
        auth: effective_auth(ctx, req.auth.as_ref()),
        settings,
        graphql: req.graphql,
        confine_files: false,
    })
}

fn enabled_vars(vars: &[Variable], into: &mut Map<String, Value>) {
    for v in vars.iter().filter(|v| !v.disabled && !v.name.is_empty()) {
        into.insert(v.name.clone(), v.resolved());
    }
}

/// `base` (global, environment, runtime, process.env, OAuth2) plus the collection, folder and
/// request variables of this request.
pub fn scopes(ctx: &ItemContext, base: &Scopes) -> Scopes {
    let mut s = base.clone();
    s.collection.clear();
    s.folder.clear();
    s.request.clear();
    enabled_vars(&defaults_of(&ctx.root).variables, &mut s.collection);
    for folder in ctx.folders.iter().flatten() {
        enabled_vars(&defaults_of(folder).variables, &mut s.folder);
    }
    enabled_vars(&runtime_of(&ctx.item).variables, &mut s.request);
    s
}

/// Environment variables (following `extends`), with secret values from `secrets`.
pub fn environment_vars(chain: &[crate::model::Environment], secrets: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    // `chain` is base first, the selected environment last.
    for env in chain {
        for v in env.variables.iter().filter(|v| !v.disabled && !v.name.is_empty()) {
            if v.secret {
                if let Some(val) = secrets.get(&v.name) {
                    out.insert(v.name.clone(), val.clone());
                }
            } else {
                out.insert(v.name.clone(), v.resolved());
            }
        }
    }
    out
}

/// Remove `//` and `/* */` comments from JSON text, leaving strings alone (Bruno's `decomment`).
pub fn decomment_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    let mut in_str = false;
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if c == '\\' {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => {
                in_str = true;
                out.push(c);
            }
            '/' if chars.peek() == Some(&'/') => {
                while let Some(&n) = chars.peek() {
                    if n == '\n' {
                        break;
                    }
                    chars.next();
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut prev = ' ';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    if n == '\n' {
                        out.push('\n');
                    }
                    prev = n;
                }
            }
            _ => out.push(c),
        }
    }
    out
}

/// Bruno's `hasExplicitScheme`.
pub fn has_explicit_scheme(url: &str) -> bool {
    let Some(i) = url.find("://") else { return false };
    if i < 1 {
        return false;
    }
    let scheme = &url[..i];
    let mut chars = scheme.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

const URI_COMPONENT_SAFE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// JavaScript `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, URI_COMPONENT_SAFE).to_string()
}

fn safe_decode(s: &str) -> String {
    percent_encoding::percent_decode_str(s).decode_utf8().map(|c| c.into_owned()).unwrap_or_else(|_| s.to_string())
}

/// Bruno's `encodeUrl`: path segments decoded then encoded, query names / values encoded as
/// written (`%20` in a query value becomes `%2520`; turn `encodeUrl` off for pre-encoded URLs).
pub fn encode_url(url: &str) -> String {
    let (origin_path, query) = match url.find('?') {
        Some(i) => (&url[..i], Some(&url[i + 1..])),
        None => (url, None),
    };
    let (origin, path) = match origin_path.find("://") {
        Some(i) => {
            let after = &origin_path[i + 3..];
            let end = after.find(['/', '?', '#']).map(|e| i + 3 + e).unwrap_or(origin_path.len());
            (&origin_path[..end], &origin_path[end..])
        }
        None => ("", origin_path),
    };
    let mut out = origin.to_string();
    out.push_str(&path.split('/').map(|seg| encode_uri_component(&safe_decode(seg))).collect::<Vec<_>>().join("/"));
    if let Some(q) = query {
        let rebuilt: Vec<String> = q
            .split('&')
            .filter_map(|pair| {
                let (name, value) = match pair.split_once('=') {
                    Some((n, v)) => (n, Some(v)),
                    None => (pair, None),
                };
                if name.is_empty() {
                    return None;
                }
                Some(match value {
                    Some(v) => format!("{}={}", encode_uri_component(name), encode_uri_component(v)),
                    None => encode_uri_component(name),
                })
            })
            .collect();
        out.push('?');
        out.push_str(&rebuilt.join("&"));
    }
    out
}

/// `application/x-www-form-urlencoded` (like `URLSearchParams`).
pub fn form_urlencode(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// `:name` path segments (and OData `Entity(:key)`) replaced with path parameters.
fn apply_path_params(url: &str, params: &[Param]) -> Result<String> {
    if params.is_empty() {
        return Ok(url.to_string());
    }
    let raw_query = url.find('?').map(|i| &url[i..]).unwrap_or("");
    let full = if url.starts_with("http://") || url.starts_with("https://") { url.to_string() } else { format!("http://{url}") };
    let parsed = url::Url::parse(&full).map_err(|e| anyhow!("URL 格式错误：{e}"))?;
    let resolvable = |name: &str| params.iter().find(|p| p.name == name).filter(|p| !p.value.trim().is_empty()).map(|p| p.value.clone());
    let path = parsed.path();
    let mut rebuilt = String::new();
    for seg in path.split('/').filter(|s| !s.is_empty()) {
        rebuilt.push('/');
        if let Some(name) = seg.strip_prefix(':') {
            match resolvable(name) {
                Some(v) => rebuilt.push_str(&v),
                None => rebuilt.push_str(seg),
            }
        } else if seg.ends_with(')') && seg.contains('(') {
            let mut result = seg.to_string();
            let bytes: Vec<char> = seg.chars().collect();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == ':' {
                    let start = i + 1;
                    let mut j = start;
                    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == '_') {
                        j += 1;
                    }
                    let name: String = bytes[start..j].iter().collect();
                    if !name.is_empty() {
                        if let Some(v) = resolvable(&name) {
                            result = result.replacen(&format!(":{name}"), &v, 1);
                        }
                    }
                    i = j;
                } else {
                    i += 1;
                }
            }
            rebuilt.push_str(&result);
        } else {
            rebuilt.push_str(seg);
        }
    }
    if path.ends_with('/') {
        rebuilt.push('/');
    }
    let origin = parsed.origin().ascii_serialization();
    Ok(format!("{origin}{rebuilt}{raw_query}"))
}

/// What the body was, for "copy as cURL" and code snippets (`utils/apiExport/types.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BodyView {
    None,
    Text { text: String },
    Base64 { data: String },
    Form { fields: Vec<NameValue> },
    Multipart { parts: Vec<PartView> },
    File {
        #[serde(rename = "filePath")]
        file_path: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct NameValue {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum PartView {
    Text {
        name: String,
        value: String,
        #[serde(rename = "contentType", skip_serializing_if = "Option::is_none")]
        content_type: Option<String>,
    },
    File {
        name: String,
        #[serde(rename = "filePath")]
        file_path: String,
        #[serde(rename = "contentType", skip_serializing_if = "Option::is_none")]
        content_type: Option<String>,
    },
}

/// The prepared request (`PreparedRequest` on the frontend).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestView {
    pub method: String,
    pub url: String,
    pub headers: Vec<NameValue>,
    pub body: BodyView,
}

/// Step 2's result.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub request: OutgoingRequest,
    pub view: RequestView,
    pub settings: HttpSettings,
    /// Interpolated auth the client still has to apply (digest, NTLM, OAuth 1 / 2, AWS SigV4,
    /// EdgeGrid); `Null` when nothing is left.
    pub auth: Value,
    pub unresolved: Vec<String>,
}

fn resolve_path(collection_dir: &Path, p: &str) -> PathBuf {
    let path = Path::new(p);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        collection_dir.join(path)
    }
}

/// A body file: relative to the collection folder, or absolute; with `confine`, only a file inside
/// the collection folder (no `..` out of it, no link pointing elsewhere).
fn body_file(collection_dir: &Path, p: &str, confine: bool) -> Result<PathBuf> {
    if !confine {
        return Ok(resolve_path(collection_dir, p));
    }
    crate::run::file_inside(collection_dir, p).ok_or_else(|| anyhow!("集合未受信任：只能上传集合目录内的文件（{p}）"))
}

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("json") => "application/json",
        Some("txt") => "text/plain",
        Some("html" | "htm") => "text/html",
        Some("xml") => "application/xml",
        Some("csv") => "text/csv",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Interpolates every string inside an auth object.
pub fn interpolate_value(v: &Value, interp: &mut Interpolator) -> Value {
    match v {
        Value::String(s) => Value::String(interp.interpolate(s)),
        Value::Array(a) => Value::Array(a.iter().map(|x| interpolate_value(x, interp)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), interpolate_value(x, interp))).collect()),
        other => other.clone(),
    }
}

/// The WSSE `X-WSSE` header value.
pub fn wsse_header(username: &str, password: &str) -> String {
    use rand::RngCore;
    let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let mut nonce_bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut nonce_bytes);
    let nonce: String = nonce_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, format!("{nonce}{ts}{password}").as_bytes());
    let hex: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let b64 = base64::engine::general_purpose::STANDARD.encode(hex.as_bytes());
    format!("UsernameToken Username=\"{username}\", PasswordDigest=\"{b64}\", Nonce=\"{nonce}\", Created=\"{ts}\"")
}

/// Sets a query parameter (replacing one with the same name), encoding like `URLSearchParams`.
pub fn set_query_param(url: &str, name: &str, value: &str) -> String {
    let (base, frag) = match url.find('#') {
        Some(i) => (&url[..i], &url[i..]),
        None => (url, ""),
    };
    let (path, query) = match base.find('?') {
        Some(i) => (&base[..i], &base[i + 1..]),
        None => (base, ""),
    };
    let mut pairs: Vec<String> = query
        .split('&')
        .filter(|p| !p.is_empty())
        .filter(|p| {
            let n = p.split('=').next().unwrap_or("");
            percent_encoding::percent_decode_str(&n.replace('+', " ")).decode_utf8_lossy() != name
        })
        .map(str::to_string)
        .collect();
    pairs.push(format!("{}={}", form_urlencode(name), form_urlencode(value)));
    format!("{path}?{}{frag}", pairs.join("&"))
}

/// A GraphQL GET request's URL (GraphQL over HTTP): `query`, and `variables` as JSON when there
/// are any, added to (or replacing) the URL's query string.
pub fn graphql_get_url(url: &str, query: &str, variables: &Value) -> String {
    let mut out = set_query_param(url, "query", query);
    if variables.as_object().is_some_and(|o| !o.is_empty()) || !(variables.is_object() || variables.is_null()) {
        out = set_query_param(&out, "variables", &variables.to_string());
    }
    out
}

/// Step 2.
pub fn finalize(draft: &Draft, interp: &mut Interpolator, collection_dir: &Path) -> Result<Prepared> {
    // URL: a scheme when there is none (not for a URL that starts with a variable).
    let mut url = draft.url.trim().to_string();
    if !url.starts_with("{{") && !has_explicit_scheme(&url) {
        url = format!("http://{url}");
    }
    let mut url = interp.interpolate(&url);
    let path_params: Vec<Param> = draft.path_params.iter().map(|p| Param { value: interp.interpolate(&p.value), ..p.clone() }).collect();
    url = apply_path_params(&url, &path_params)?;
    if !has_explicit_scheme(&url) {
        url = format!("http://{url}");
    }
    if draft.settings.encode_url {
        url = encode_url(&url);
    }

    // Headers, interpolated (names too).
    let mut headers: Vec<(String, String)> = draft.headers.iter().map(|h| (interp.interpolate(&h.name), interp.interpolate(&h.value))).collect();
    let has_ct = |h: &[(String, String)]| h.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type"));
    let set_default_ct = |h: &mut Vec<(String, String)>, ct: &str| {
        if !has_ct(h) {
            h.push(("content-type".into(), ct.into()));
        }
    };

    // Simple auth types go straight into headers / the URL.
    let mut remaining_auth = Value::Null;
    if let Some(kind) = draft.auth.get("type").and_then(Value::as_str) {
        let a = interpolate_value(&draft.auth, interp);
        let field = |k: &str| str_of(a.get(k));
        match kind {
            "basic" => {
                let token = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", field("username"), field("password")));
                headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                headers.push(("Authorization".into(), format!("Basic {token}")));
            }
            "bearer" => {
                headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                headers.push(("Authorization".into(), format!("Bearer {}", field("token"))));
            }
            "apikey" => {
                let key = field("key");
                if !key.is_empty() {
                    match a.get("placement").and_then(Value::as_str) {
                        Some("query") | Some("queryparams") => url = set_query_param(&url, &key, &field("value")),
                        _ => {
                            headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&key));
                            headers.push((key, field("value")));
                        }
                    }
                }
            }
            "wsse" => {
                headers.retain(|(k, _)| !k.eq_ignore_ascii_case("x-wsse"));
                headers.push(("X-WSSE".into(), wsse_header(&field("username"), &field("password"))));
            }
            _ => remaining_auth = a,
        }
    }

    // Body.
    let content_type_of = |h: &[(String, String)]| {
        h.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.to_ascii_lowercase()).unwrap_or_default()
    };
    let (body, view_body) = match &draft.body {
        Body::None => (RequestBody::Empty, BodyView::None),
        Body::Raw { kind, data } => {
            let default_ct = match kind.as_str() {
                "json" => "application/json",
                "xml" => "application/xml",
                "sparql" => "application/sparql-query",
                _ => "text/plain",
            };
            set_default_ct(&mut headers, default_ct);
            let text = if kind == "json" { decomment_json(data) } else { data.clone() };
            let ct = content_type_of(&headers);
            let text = if ct.contains("json") { interp.interpolate_json(&text) } else { interp.interpolate(&text) };
            (RequestBody::Bytes(Bytes::from(text.clone())), BodyView::Text { text })
        }
        Body::FormUrlEncoded(fields) => {
            set_default_ct(&mut headers, "application/x-www-form-urlencoded");
            let fields: Vec<NameValue> =
                fields.iter().filter(|f| !f.disabled).map(|f| NameValue { name: f.name.clone(), value: interp.interpolate(&f.value) }).collect();
            let encoded = fields.iter().map(|f| format!("{}={}", form_urlencode(&f.name), form_urlencode(&f.value))).collect::<Vec<_>>().join("&");
            (RequestBody::Bytes(Bytes::from(encoded)), BodyView::Form { fields })
        }
        Body::Multipart(entries) => {
            let boundary = format!("----NextermFormBoundary{}", uuid::Uuid::new_v4().simple());
            let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.clone());
            let ct_value = match ct {
                Some(v) if v.to_ascii_lowercase().contains("boundary=") => v,
                Some(v) if v.to_ascii_lowercase().starts_with("multipart/") => format!("{v}; boundary={boundary}"),
                Some(v) => v,
                None => format!("multipart/form-data; boundary={boundary}"),
            };
            let boundary = ct_value.split("boundary=").nth(1).map(|b| b.trim_matches('"').split(';').next().unwrap_or("").to_string()).unwrap_or(boundary);
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type"));
            headers.push(("content-type".into(), ct_value));
            let mut buf: Vec<u8> = Vec::new();
            let mut parts = Vec::new();
            for e in entries {
                if e.kind == "file" {
                    for p in &e.values {
                        let p = interp.interpolate(p);
                        if p.is_empty() {
                            continue;
                        }
                        let path = body_file(collection_dir, &p, draft.confine_files)?;
                        let data = std::fs::read(&path).map_err(|err| anyhow!("无法读取文件 {}：{err}", path.display()))?;
                        let filename = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        let ct = e.content_type.clone().unwrap_or_else(|| mime_for(&path).to_string());
                        buf.extend_from_slice(
                            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: {ct}\r\n\r\n", e.name.replace('"', "%22"), filename.replace('"', "%22"))
                                .as_bytes(),
                        );
                        buf.extend_from_slice(&data);
                        buf.extend_from_slice(b"\r\n");
                        parts.push(PartView::File { name: e.name.clone(), file_path: path.to_string_lossy().into_owned(), content_type: e.content_type.clone() });
                    }
                } else {
                    let value = interp.interpolate(e.values.first().map(String::as_str).unwrap_or(""));
                    buf.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"\r\n", e.name.replace('"', "%22")).as_bytes());
                    if let Some(ct) = &e.content_type {
                        buf.extend_from_slice(format!("Content-Type: {ct}\r\n").as_bytes());
                    }
                    buf.extend_from_slice(b"\r\n");
                    buf.extend_from_slice(value.as_bytes());
                    buf.extend_from_slice(b"\r\n");
                    parts.push(PartView::Text { name: e.name.clone(), value, content_type: e.content_type.clone() });
                }
            }
            buf.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
            (RequestBody::Bytes(Bytes::from(buf)), BodyView::Multipart { parts })
        }
        Body::File { path, content_type } => {
            let p = interp.interpolate(path);
            if p.is_empty() {
                (RequestBody::Empty, BodyView::None)
            } else {
                let path = body_file(collection_dir, &p, draft.confine_files)?;
                if !content_type.is_empty() {
                    headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type"));
                    headers.push(("content-type".into(), content_type.clone()));
                } else {
                    set_default_ct(&mut headers, "application/octet-stream");
                }
                if !path.is_file() {
                    return Err(anyhow!("请求体文件不存在：{}", path.display()));
                }
                let view = BodyView::File { file_path: path.to_string_lossy().into_owned() };
                (RequestBody::File(path), view)
            }
        }
        Body::Graphql { query, variables } => {
            let get = draft.method.eq_ignore_ascii_case("GET");
            let query = interp.interpolate_json(query);
            let vars_text = interp.interpolate_json(&decomment_json(variables));
            let vars: Value = if vars_text.trim().is_empty() {
                Value::Object(Map::new())
            } else {
                serde_json::from_str(&vars_text).map_err(|e| anyhow!("GraphQL 变量不是合法的 JSON：{e}"))?
            };
            if get {
                // GraphQL over HTTP GET: the operation goes in the query string, no body.
                url = graphql_get_url(&url, &query, &vars);
                (RequestBody::Empty, BodyView::None)
            } else {
                set_default_ct(&mut headers, "application/json");
                let text = serde_json::json!({ "query": query, "variables": vars }).to_string();
                (RequestBody::Bytes(Bytes::from(text.clone())), BodyView::Text { text })
            }
        }
    };

    let view = RequestView {
        method: draft.method.clone(),
        url: url.clone(),
        headers: headers.iter().map(|(k, v)| NameValue { name: k.clone(), value: v.clone() }).collect(),
        body: view_body,
    };
    Ok(Prepared {
        request: OutgoingRequest { method: draft.method.clone(), url, headers, body },
        view,
        settings: draft.settings.clone(),
        auth: remaining_auth,
        unresolved: interp.take_unresolved(),
    })
}

#[cfg(test)]
mod tests;
