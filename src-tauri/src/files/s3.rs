//! S3 file panes (AWS, MinIO, Cloudflare R2, Aliyun OSS, Tencent COS ...): folders are key
//! prefixes listed with ListObjectsV2 + `delimiter=/`. Without a bucket in the session the
//! root lists the key's buckets ("/bucket/key"); with one the root is the bucket.
//!
//! Requests are signed with SigV4 (`sync::sigv4_authorization`) over the real payload hash:
//! uploads go up in parts held in memory (one PUT below the part size, else a multipart upload),
//! so the body of every request is known when it is signed.

use std::sync::Arc;

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use futures_util::future::BoxFuture;
use md5::Digest as _;
use reqwest::{Method, StatusCode};

use super::http::{self, Http};
use super::webdav::BodyReader;
use super::xml::{self, Element};
use super::{entry, normalize, Fut, Reader, RemoteFs, Writer};
use crate::manager::TerminalSink;
use crate::models::{FilesConfig, SessionConfig};
use crate::sftp::RemoteEntry;
use crate::sync::{encode_segment, sha256_hex, sigv4_authorization};
use crate::transfer::split_remote;

const MIN_PART: u64 = 8 << 20;
/// S3 allows 10000 parts; a little room is kept.
const MAX_PARTS: u64 = 9000;
const EMPTY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

pub struct S3Fs {
    http: Arc<Http>,
    region: String,
    access: String,
    secret: String,
    /// The session's bucket: the root of the pane. None: the root lists buckets.
    bucket: Option<String>,
    path_style: bool,
    /// The endpoint host ("s3.eu-west-1.amazonaws.com", "minio.lan").
    host: String,
    start: String,
}

/// Clouds whose buckets are addressed as `bucket.endpoint` (their certificates cover those
/// names; Aliyun OSS refuses path style). Every other endpoint (MinIO, Ceph, SeaweedFS and
/// other self-hosted servers, whose certificates name only the server) goes path style.
const VIRTUAL_HOSTED: &[&str] = &[
    "amazonaws.com",
    "amazonaws.com.cn",
    "aliyuncs.com",
    "myqcloud.com",
    "volces.com",
    "myhuaweicloud.com",
    "bcebos.com",
    "ksyuncs.com",
    "qiniucs.com",
];

/// Whether `bucket.host` addressing fits this endpoint: a known cloud on its standard port.
fn virtual_hosted(host: &str, port: u16, https: bool) -> bool {
    if http::is_ip(host) {
        return false;
    }
    let standard = port == 0 || port == if https { 443 } else { 80 };
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    standard && VIRTUAL_HOSTED.iter().any(|d| h == *d || h.ends_with(&format!(".{d}")))
}

/// ISO 8601 ("2024-12-03T08:00:00.000Z") as Unix seconds.
fn iso_date(s: &str) -> Option<u64> {
    chrono::DateTime::parse_from_rfc3339(s.trim()).ok().map(|d| d.timestamp().max(0) as u64)
}

fn http_date(s: &str) -> Option<u64> {
    chrono::DateTime::parse_from_rfc2822(s.trim().replace("GMT", "+0000").trim()).ok().map(|d| d.timestamp().max(0) as u64)
}

/// Encoded key for the canonical URI: every segment encoded, separators kept.
fn encode_key(key: &str) -> String {
    key.split('/').map(encode_segment).collect::<Vec<_>>().join("/")
}

/// Canonical query string (sorted, encoded) of `pairs`.
fn canonical_query(pairs: &[(&str, String)]) -> String {
    let mut q: Vec<(String, String)> = pairs.iter().map(|(k, v)| (encode_segment(k), encode_segment(v))).collect();
    q.sort();
    q.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

/// A listing page of ListObjectsV2: (folders, files, next token).
fn parse_list(doc: &Element) -> (Vec<String>, Vec<(String, u64, Option<u64>)>, Option<String>) {
    let dirs = doc.children_named("CommonPrefixes").filter_map(|p| p.text_of("Prefix").map(str::to_string)).collect();
    let files = doc
        .children_named("Contents")
        .filter_map(|c| {
            let key = c.text_of("Key")?.to_string();
            let size = c.text_of("Size").and_then(|s| s.parse().ok()).unwrap_or(0);
            Some((key, size, c.text_of("LastModified").and_then(iso_date)))
        })
        .collect();
    let truncated = doc.text_of("IsTruncated").is_some_and(|t| t.eq_ignore_ascii_case("true"));
    let token = doc.text_of("NextContinuationToken").filter(|t| truncated && !t.is_empty()).map(str::to_string);
    (dirs, files, token)
}

impl S3Fs {
    pub async fn connect(instance_id: &str, session: &SessionConfig, cfg: &FilesConfig, sink: Arc<dyn TerminalSink>) -> Result<Self> {
        let region = if cfg.region.trim().is_empty() { "us-east-1".to_string() } else { cfg.region.trim().to_string() };
        let (host, https) = if session.host.trim().is_empty() {
            (format!("s3.{region}.amazonaws.com"), true)
        } else {
            (session.host.trim().to_string(), cfg.https)
        };
        let access = session.username.trim().to_string();
        let secret = session.password.clone().unwrap_or_default();
        if access.is_empty() || secret.is_empty() {
            bail!("请填写 Access Key ID 和 Secret Access Key");
        }
        let bucket = Some(cfg.bucket.trim().trim_matches('/').to_string()).filter(|b| !b.is_empty());
        // Bucket subdomains need DNS names; an address (or listing buckets through a forward,
        // whose names are not known yet) goes path style.
        let forwarded_any = crate::node_manager::session_node(session).is_some()
            || session.jump_host.as_ref().is_some_and(|j| j.enabled && !j.host.trim().is_empty())
            || session.proxy.as_ref().is_some_and(crate::net::is_enabled);
        let path_style = cfg.path_style || !virtual_hosted(&host, session.port, https) || (forwarded_any && bucket.is_none());
        let aliases: Vec<String> = match (&bucket, path_style) {
            (Some(b), false) => vec![format!("{b}.{host}")],
            _ => Vec::new(),
        };
        let http = Http::new(instance_id, session, sink, https, &host, session.port, cfg.insecure, &aliases).await?;
        let fs = Self { http: Arc::new(http), region, access, secret, bucket, path_style, host, start: normalize(cfg.path.trim()) };
        // Checks the endpoint and the key now.
        match &fs.bucket {
            Some(b) => {
                let b = b.clone();
                fs.list_page(&b, "", Some("/"), None, 1).await.with_context(|| format!("无法打开存储桶 {b}"))?;
            }
            None => {
                fs.buckets().await?;
            }
        }
        Ok(fs)
    }

    /// (bucket, key) of a pane path; None for the root of a pane without a bucket.
    fn split(&self, path: &str) -> Option<(String, String)> {
        let p = normalize(path);
        let rest = p.trim_start_matches('/');
        match &self.bucket {
            Some(b) => Some((b.clone(), rest.to_string())),
            None if rest.is_empty() => None,
            None => {
                let (b, k) = rest.split_once('/').unwrap_or((rest, ""));
                Some((b.to_string(), k.to_string()))
            }
        }
    }

    /// The pane path of a key in `bucket`.
    fn pane_path(&self, bucket: &str, key: &str) -> String {
        let key = key.trim_end_matches('/');
        match &self.bucket {
            Some(_) => normalize(key),
            None => normalize(&format!("{bucket}/{key}")),
        }
    }

    /// Signed request on `bucket` (None: the service) and `key`.
    fn request(&self, method: Method, bucket: Option<&str>, key: &str, query: &[(&str, String)], body: Vec<u8>, extra: &[(&str, String)]) -> reqwest::RequestBuilder {
        let (host, path) = match bucket {
            None => (None, "/".to_string()),
            Some(b) if self.path_style => (None, format!("/{}/{}", encode_segment(b), encode_key(key))),
            Some(b) => (Some(format!("{b}.{}", self.host)), format!("/{}", encode_key(key))),
        };
        let query_str = canonical_query(query);
        let origin = self.http.origin_for(host.as_deref());
        let url = if query_str.is_empty() { format!("{origin}{path}") } else { format!("{origin}{path}?{query_str}") };
        let host_header = self.http.host_for(host.as_deref());
        let amz_date = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let payload_hash = if body.is_empty() { EMPTY_HASH.to_string() } else { sha256_hex(&body) };
        let mut headers: Vec<(&str, String)> =
            vec![("host", host_header), ("x-amz-content-sha256", payload_hash.clone()), ("x-amz-date", amz_date.clone())];
        headers.extend(extra.iter().cloned());
        let auth = sigv4_authorization(method.as_str(), &path, &query_str, &headers, &payload_hash, &self.access, &self.secret, &self.region, &amz_date);
        let mut req = self.http.request(method, &url, host.as_deref()).header("authorization", auth);
        for (k, v) in headers.into_iter().filter(|(k, _)| *k != "host") {
            req = req.header(k, v);
        }
        if !body.is_empty() {
            req = req.body(body);
        }
        req
    }

    async fn send(&self, what: &str, req: reqwest::RequestBuilder) -> Result<reqwest::Response> {
        let resp = req.send().await.map_err(|e| http::send_error(what, e))?;
        if resp.status().is_success() {
            Ok(resp)
        } else {
            Err(status_error(what, resp).await)
        }
    }

    async fn xml(&self, what: &str, req: reqwest::RequestBuilder) -> Result<Element> {
        let resp = self.send(what, req).await?;
        let body = resp.text().await.map_err(|e| http::send_error(what, e))?;
        xml::parse(&body).with_context(|| format!("{what}: 无法解析服务器返回的内容"))
    }

    async fn buckets(&self) -> Result<Vec<RemoteEntry>> {
        let doc = self.xml("无法列出存储桶", self.request(Method::GET, None, "", &[], Vec::new(), &[])).await?;
        let list = doc
            .child("Buckets")
            .map(|b| {
                b.children_named("Bucket")
                    .filter_map(|x| {
                        let name = x.text_of("Name")?;
                        Some(entry("/", name, "dir", 0, x.text_of("CreationDate").and_then(iso_date)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(list)
    }

    async fn list_page(&self, bucket: &str, prefix: &str, delimiter: Option<&str>, token: Option<&str>, max: u32) -> Result<Element> {
        let mut q = vec![("list-type", "2".to_string()), ("prefix", prefix.to_string()), ("max-keys", max.to_string())];
        if let Some(d) = delimiter {
            q.push(("delimiter", d.to_string()));
        }
        if let Some(t) = token {
            q.push(("continuation-token", t.to_string()));
        }
        self.xml(&format!("无法列出 {bucket}/{prefix}"), self.request(Method::GET, Some(bucket), "", &q, Vec::new(), &[])).await
    }

    /// Every key below `prefix` (no delimiter), with sizes.
    async fn all_keys(&self, bucket: &str, prefix: &str) -> Result<Vec<(String, u64)>> {
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let doc = self.list_page(bucket, prefix, None, token.as_deref(), 1000).await?;
            let (_, files, next) = parse_list(&doc);
            out.extend(files.into_iter().map(|(k, s, _)| (k, s)));
            match next {
                Some(t) => token = Some(t),
                None => return Ok(out),
            }
        }
    }

    async fn delete_keys(&self, bucket: &str, keys: &[String]) -> Result<()> {
        for chunk in keys.chunks(1000) {
            let mut body = String::from(r#"<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>"#);
            for k in chunk {
                body.push_str("<Object><Key>");
                body.push_str(&k.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"));
                body.push_str("</Key></Object>");
            }
            body.push_str("</Delete>");
            let md5 = base64::engine::general_purpose::STANDARD.encode(md5::Md5::digest(body.as_bytes()));
            let req = self.request(Method::POST, Some(bucket), "", &[("delete", String::new())], body.into_bytes(), &[("content-md5", md5)]);
            let doc = self.xml("批量删除失败", req).await?;
            let failed = doc.child("Error");
            if let Some(err) = failed {
                bail!(
                    "无法删除 {}: {} {}",
                    err.text_of("Key").unwrap_or(""),
                    err.text_of("Code").unwrap_or(""),
                    err.text_of("Message").unwrap_or("")
                );
            }
        }
        Ok(())
    }

    async fn copy_object(&self, bucket: &str, from: &str, to: &str) -> Result<()> {
        let source = format!("/{}/{}", encode_segment(bucket), encode_key(from));
        let req = self.request(Method::PUT, Some(bucket), to, &[], Vec::new(), &[("x-amz-copy-source", source)]);
        // CopyObject can fail with 200 and an <Error> body.
        let resp = self.send(&format!("无法复制 {from}"), req).await?;
        let body = resp.text().await.unwrap_or_default();
        if let Ok(doc) = xml::parse(&body) {
            if doc.name.eq_ignore_ascii_case("Error") {
                bail!("无法复制 {from}: {} {}", doc.text_of("Code").unwrap_or(""), doc.text_of("Message").unwrap_or(""));
            }
        }
        Ok(())
    }

    async fn head(&self, bucket: &str, key: &str) -> Result<Option<(u64, Option<u64>)>> {
        let resp = self
            .request(Method::HEAD, Some(bucket), key, &[], Vec::new(), &[])
            .send()
            .await
            .map_err(|e| http::send_error(&format!("无法读取 {key}"), e))?;
        match resp.status() {
            StatusCode::NOT_FOUND => Ok(None),
            s if s.is_success() => {
                let size = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(0);
                let mtime = resp.headers().get("last-modified").and_then(|v| v.to_str().ok()).and_then(http_date);
                Ok(Some((size, mtime)))
            }
            _ => Err(status_error(&format!("无法读取 {key}"), resp).await),
        }
    }
}

async fn status_error(what: &str, resp: reqwest::Response) -> anyhow::Error {
    match resp.status() {
        StatusCode::FORBIDDEN if resp.headers().get("content-length").is_some_and(|v| v == "0") => anyhow::anyhow!("{what}: 没有权限 (HTTP 403)"),
        StatusCode::NOT_FOUND if resp.headers().get("content-length").is_some_and(|v| v == "0") => anyhow::anyhow!("{what}: 不存在 (HTTP 404)"),
        _ => http::error(what, resp).await,
    }
}

impl RemoteFs for S3Fs {
    fn mode(&self) -> &'static str {
        "s3"
    }

    fn route(&self) -> Option<crate::via::ViaRoute> {
        self.http.route.clone()
    }

    fn home(&self) -> Fut<'_, String> {
        Box::pin(async move { Ok(self.start.clone()) })
    }

    fn list<'a>(&'a self, path: &'a str) -> Fut<'a, (String, Vec<RemoteEntry>)> {
        Box::pin(async move {
            let dir = normalize(path);
            let Some((bucket, key)) = self.split(&dir) else {
                return Ok((dir, self.buckets().await?));
            };
            let prefix = if key.is_empty() { String::new() } else { format!("{key}/") };
            let mut out = Vec::new();
            let mut token: Option<String> = None;
            loop {
                let doc = self.list_page(&bucket, &prefix, Some("/"), token.as_deref(), 1000).await?;
                let (dirs, files, next) = parse_list(&doc);
                for d in dirs {
                    let name = d[prefix.len()..].trim_end_matches('/').to_string();
                    if !name.is_empty() {
                        out.push(entry(&dir, &name, "dir", 0, None));
                    }
                }
                for (k, size, mtime) in files {
                    // The folder's own marker object ("a/b/").
                    let name = &k[prefix.len().min(k.len())..];
                    if name.is_empty() || name.contains('/') {
                        continue;
                    }
                    let mut e = entry(&dir, name, "file", size, mtime);
                    e.path = self.pane_path(&bucket, &k);
                    out.push(e);
                }
                match next {
                    Some(t) => token = Some(t),
                    None => break,
                }
            }
            Ok((dir, out))
        })
    }

    fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>> {
        Box::pin(async move {
            let p = normalize(path);
            let (parent, name) = split_remote(&p);
            let Some((bucket, key)) = self.split(&p) else {
                let mut root = entry("/", "", "dir", 0, None);
                root.path = "/".into();
                return Ok(Some(root));
            };
            if key.is_empty() {
                // A bucket: there when it can be listed.
                return match self.list_page(&bucket, "", Some("/"), None, 1).await {
                    Ok(_) => Ok(Some(entry(&parent, &name, "dir", 0, None))),
                    Err(e) if format!("{e:#}").contains("NoSuchBucket") || format!("{e:#}").contains("404") => Ok(None),
                    Err(e) => Err(e),
                };
            }
            if let Some((size, mtime)) = self.head(&bucket, &key).await? {
                return Ok(Some(entry(&parent, &name, "file", size, mtime)));
            }
            let doc = self.list_page(&bucket, &format!("{key}/"), Some("/"), None, 1).await?;
            let (dirs, files, _) = parse_list(&doc);
            Ok((!dirs.is_empty() || !files.is_empty()).then(|| entry(&parent, &name, "dir", 0, None)))
        })
    }

    fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path) else { bail!("不能在这里创建文件夹") };
            if key.is_empty() {
                // A new bucket (the pane lists buckets).
                let body = if self.region == "us-east-1" {
                    Vec::new()
                } else {
                    format!(r#"<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>{}</LocationConstraint></CreateBucketConfiguration>"#, self.region).into_bytes()
                };
                self.send(&format!("无法创建存储桶 {bucket}"), self.request(Method::PUT, Some(&bucket), "", &[], body, &[])).await?;
                return Ok(());
            }
            self.send(&format!("无法创建文件夹 {path}"), self.request(Method::PUT, Some(&bucket), &format!("{key}/"), &[], Vec::new(), &[])).await?;
            Ok(())
        })
    }

    /// Copy and delete: S3 has no rename. Folders move key by key.
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let (Some((fb, fk)), Some((tb, tk))) = (self.split(from), self.split(to)) else { bail!("不能移动存储桶") };
            if fk.is_empty() || tk.is_empty() {
                bail!("不能移动或重命名存储桶");
            }
            if fb != tb {
                bail!("不能在存储桶之间移动（{fb} → {tb}），请下载后再上传");
            }
            if self.head(&fb, &fk).await?.is_some() {
                self.copy_object(&fb, &fk, &tk).await?;
                self.send(&format!("无法删除 {from}"), self.request(Method::DELETE, Some(&fb), &fk, &[], Vec::new(), &[])).await?;
                return Ok(());
            }
            let src = format!("{fk}/");
            let keys = self.all_keys(&fb, &src).await?;
            if keys.is_empty() {
                bail!("{from} 不存在");
            }
            if let Some((k, _)) = keys.iter().find(|(_, s)| *s > 5 << 30) {
                bail!("{k} 超过 5 GB，S3 不能直接复制，请下载后再上传");
            }
            for (k, _) in &keys {
                self.copy_object(&fb, k, &format!("{tk}/{}", &k[src.len()..])).await?;
            }
            self.delete_keys(&fb, &keys.into_iter().map(|(k, _)| k).collect::<Vec<_>>()).await
        })
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path).filter(|(_, k)| !k.is_empty()) else { bail!("不能删除存储桶") };
            self.send(&format!("无法删除 {path}"), self.request(Method::DELETE, Some(&bucket), &key, &[], Vec::new(), &[])).await?;
            Ok(())
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path).filter(|(_, k)| !k.is_empty()) else { bail!("不能删除存储桶") };
            // The marker, when there is one (S3 answers 204 either way).
            self.send(&format!("无法删除 {path}"), self.request(Method::DELETE, Some(&bucket), &format!("{key}/"), &[], Vec::new(), &[])).await?;
            Ok(())
        })
    }

    fn remove_tree<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path).filter(|(_, k)| !k.is_empty()) else { bail!("不能删除存储桶") };
            if self.head(&bucket, &key).await?.is_some() {
                return self.remove_file(path).await;
            }
            let keys: Vec<String> = self.all_keys(&bucket, &format!("{key}/")).await?.into_iter().map(|(k, _)| k).collect();
            self.delete_keys(&bucket, &keys).await
        })
    }

    fn open_read<'a>(&'a self, path: &'a str, offset: u64) -> Fut<'a, Box<dyn Reader>> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path).filter(|(_, k)| !k.is_empty()) else { bail!("{path} 不是文件") };
            let extra: Vec<(&str, String)> = if offset > 0 { vec![("range", format!("bytes={offset}-"))] } else { Vec::new() };
            let resp = self.send(&format!("无法读取 {path}"), self.request(Method::GET, Some(&bucket), &key, &[], Vec::new(), &extra)).await?;
            Ok(Box::new(BodyReader::new(resp)) as Box<dyn Reader>)
        })
    }

    fn open_write<'a>(&'a self, path: &'a str, size: u64) -> Fut<'a, Box<dyn Writer>> {
        Box::pin(async move {
            let Some((bucket, key)) = self.split(path).filter(|(_, k)| !k.is_empty()) else { bail!("不能在这里写入文件") };
            let part = part_size(size);
            Ok(Box::new(S3Writer {
                fs: S3Ref {
                    http: Arc::clone(&self.http),
                    region: self.region.clone(),
                    access: self.access.clone(),
                    secret: self.secret.clone(),
                    bucket: self.bucket.clone(),
                    path_style: self.path_style,
                    host: self.host.clone(),
                },
                bucket,
                key,
                part,
                buf: Vec::new(),
                upload: None,
                etags: Vec::new(),
            }) as Box<dyn Writer>)
        })
    }
}

/// Part size for a file of `size` bytes: 8 MiB, more when that would take too many parts.
pub fn part_size(size: u64) -> u64 {
    let need = size.div_ceil(MAX_PARTS);
    let mib = 1 << 20;
    need.div_ceil(mib).max(1).saturating_mul(mib).max(MIN_PART)
}

/// What a writer needs of the pane (owned: the writer outlives the borrow).
struct S3Ref {
    http: Arc<Http>,
    region: String,
    access: String,
    secret: String,
    bucket: Option<String>,
    path_style: bool,
    host: String,
}

impl S3Ref {
    fn fs(&self) -> S3Fs {
        S3Fs {
            http: Arc::clone(&self.http),
            region: self.region.clone(),
            access: self.access.clone(),
            secret: self.secret.clone(),
            bucket: self.bucket.clone(),
            path_style: self.path_style,
            host: self.host.clone(),
            start: String::new(),
        }
    }
}

struct S3Writer {
    fs: S3Ref,
    bucket: String,
    key: String,
    part: u64,
    buf: Vec<u8>,
    /// UploadId once the file needs more than one part.
    upload: Option<String>,
    etags: Vec<String>,
}

impl S3Writer {
    async fn flush_part(&mut self) -> Result<()> {
        let fs = self.fs.fs();
        if self.upload.is_none() {
            let doc = fs
                .xml(&format!("无法开始上传 {}", self.key), fs.request(Method::POST, Some(&self.bucket), &self.key, &[("uploads", String::new())], Vec::new(), &[]))
                .await?;
            let id = doc.text_of("UploadId").context("服务器没有返回 UploadId")?.to_string();
            self.upload = Some(id);
        }
        let id = self.upload.clone().unwrap_or_default();
        let n = self.etags.len() + 1;
        let body = std::mem::take(&mut self.buf);
        let req = fs.request(Method::PUT, Some(&self.bucket), &self.key, &[("partNumber", n.to_string()), ("uploadId", id)], body, &[]);
        let resp = fs.send(&format!("上传 {} 的第 {n} 块失败", self.key), req).await?;
        let etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        self.etags.push(etag);
        Ok(())
    }
}

impl Writer for S3Writer {
    fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()> {
        Box::pin(async move {
            self.buf.extend_from_slice(data);
            if self.buf.len() as u64 >= self.part {
                let rest = self.buf.split_off(self.part as usize);
                self.flush_part().await?;
                self.buf = rest;
            }
            Ok(())
        })
    }

    fn finish(self: Box<Self>) -> Fut<'static, ()> {
        let mut me = *self;
        Box::pin(async move {
            let fs = me.fs.fs();
            if me.upload.is_none() {
                let body = std::mem::take(&mut me.buf);
                let req = fs.request(Method::PUT, Some(&me.bucket), &me.key, &[], body, &[]);
                fs.send(&format!("无法写入 {}", me.key), req).await?;
                return Ok(());
            }
            if !me.buf.is_empty() {
                if let Err(e) = me.flush_part().await {
                    let id = me.upload.clone().unwrap_or_default();
                    let _ = fs.request(Method::DELETE, Some(&me.bucket), &me.key, &[("uploadId", id)], Vec::new(), &[]).send().await;
                    return Err(e);
                }
            }
            let id = me.upload.clone().unwrap_or_default();
            let mut body = String::from("<CompleteMultipartUpload>");
            for (i, tag) in me.etags.iter().enumerate() {
                body.push_str(&format!("<Part><PartNumber>{}</PartNumber><ETag>{}</ETag></Part>", i + 1, tag.replace('&', "&amp;")));
            }
            body.push_str("</CompleteMultipartUpload>");
            let req = fs.request(Method::POST, Some(&me.bucket), &me.key, &[("uploadId", id)], body.into_bytes(), &[]);
            let resp = fs.send(&format!("无法完成上传 {}", me.key), req).await?;
            // Like CopyObject: an error may come with 200.
            let text = resp.text().await.unwrap_or_default();
            if let Ok(doc) = xml::parse(&text) {
                if doc.name.eq_ignore_ascii_case("Error") {
                    bail!("无法完成上传 {}: {} {}", me.key, doc.text_of("Code").unwrap_or(""), doc.text_of("Message").unwrap_or(""));
                }
            }
            Ok(())
        })
    }

    fn abort(self: Box<Self>) -> BoxFuture<'static, ()> {
        let me = *self;
        Box::pin(async move {
            if let Some(id) = me.upload {
                let fs = me.fs.fs();
                let _ = fs.request(Method::DELETE, Some(&me.bucket), &me.key, &[("uploadId", id)], Vec::new(), &[]).send().await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addressing_style() {
        assert!(virtual_hosted("s3.eu-west-1.amazonaws.com", 443, true));
        assert!(virtual_hosted("oss-cn-hangzhou.aliyuncs.com", 0, true));
        assert!(virtual_hosted("cos.ap-shanghai.myqcloud.com", 443, true));
        // Self-hosted (MinIO on :9000, a company domain), addresses and odd ports: path style.
        assert!(!virtual_hosted("cloud.example.cn", 9000, true));
        assert!(!virtual_hosted("minio.example.com", 443, true));
        assert!(!virtual_hosted("10.0.0.5", 443, true));
        assert!(!virtual_hosted("s3.amazonaws.com", 8443, true));
        assert!(!virtual_hosted("evilamazonaws.com", 443, true));
    }

    #[test]
    fn part_sizes() {
        assert_eq!(part_size(0), MIN_PART);
        assert_eq!(part_size(100 << 20), MIN_PART);
        // 1 TiB / 9000 parts: about 117 MiB, rounded up to whole MiB.
        let p = part_size(1 << 40);
        assert_eq!(p % (1 << 20), 0);
        assert!(p * MAX_PARTS >= 1 << 40);
    }

    #[test]
    fn query_and_keys() {
        assert_eq!(canonical_query(&[("prefix", "a b/".into()), ("list-type", "2".into()), ("delimiter", "/".into())]), "delimiter=%2F&list-type=2&prefix=a%20b%2F");
        assert_eq!(canonical_query(&[("uploads", String::new())]), "uploads=");
        assert_eq!(encode_key("a b/中/x+y"), "a%20b/%E4%B8%AD/x%2By");
    }

    #[test]
    fn parses_list_pages() {
        let doc = xml::parse(
            r#"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok==</NextContinuationToken>
<Contents><Key>d/</Key><Size>0</Size></Contents><Contents><Key>d/a.txt</Key><Size>5</Size><LastModified>2024-12-03T08:00:00.000Z</LastModified></Contents>
<CommonPrefixes><Prefix>d/sub/</Prefix></CommonPrefixes></ListBucketResult>"#,
        )
        .unwrap();
        let (dirs, files, token) = parse_list(&doc);
        assert_eq!(dirs, vec!["d/sub/".to_string()]);
        assert_eq!(files[1], ("d/a.txt".to_string(), 5, Some(1733212800)));
        assert_eq!(token.as_deref(), Some("tok=="));
    }
}
