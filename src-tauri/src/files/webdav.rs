//! WebDAV file panes: PROPFIND (Depth 1) lists a folder, MKCOL / MOVE / DELETE change it, GET
//! and PUT move files (PUT streams with a Content-Length, nginx and IIS refuse chunked
//! uploads). Basic authentication; the root is the session's `base_path`.

use std::sync::Arc;

use anyhow::{bail, Context, Result};
use futures_util::future::BoxFuture;
use reqwest::{Method, StatusCode};
use tokio::sync::mpsc;

use super::http::{self, Http};
use super::{entry, normalize, Fut, Reader, RemoteFs, Writer};
use crate::manager::TerminalSink;
use crate::models::{FilesConfig, SessionConfig};
use crate::sftp::RemoteEntry;
use crate::sync::encode_segment;
use crate::transfer::split_remote;

pub struct DavFs {
    http: Http,
    /// URL path of the root without the trailing slash ("" or "/dav").
    base: String,
    user: String,
    pass: String,
    start: String,
}

const PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;

/// Percent-decoding of a URL path (invalid escapes stay as they are).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
            if let Some(v) = hex {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Encoded URL path of a file path below `base`.
fn url_path(base: &str, path: &str, dir: bool) -> String {
    let p = normalize(path);
    let mut out = String::from(base);
    for seg in p.split('/').filter(|s| !s.is_empty()) {
        out.push('/');
        out.push_str(&encode_segment(seg));
    }
    if out.is_empty() || dir {
        out.push('/');
    }
    out
}

/// The file path of an `href` of a PROPFIND response (absolute URL or path, encoded).
fn href_path(base: &str, href: &str) -> Option<String> {
    let mut path = href.trim();
    if let Some(i) = path.find("://") {
        let rest = &path[i + 3..];
        path = rest.find('/').map(|j| &rest[j..]).unwrap_or("/");
    }
    let path = percent_decode(path.split(['?', '#']).next().unwrap_or(path));
    let base_dec = percent_decode(base);
    let rel = path.strip_prefix(&base_dec)?;
    if !rel.is_empty() && !rel.starts_with('/') {
        return None;
    }
    Some(normalize(rel))
}

/// RFC 1123 date ("Tue, 03 Dec 2024 08:00:00 GMT") as Unix seconds.
fn http_date(s: &str) -> Option<u64> {
    chrono::DateTime::parse_from_rfc2822(s.trim().replace("GMT", "+0000").trim()).ok().map(|d| d.timestamp().max(0) as u64)
}

/// The entries of a multistatus document; `(path, entry)` with the folder itself included.
fn parse_multistatus(base: &str, body: &str) -> Result<Vec<RemoteEntry>> {
    let root = super::xml::parse(body).context("WebDAV 服务器返回的内容无法解析")?;
    let mut out = Vec::new();
    for r in root.children_named("response") {
        let Some(href) = r.text_of("href") else { continue };
        let Some(path) = href_path(base, href) else { continue };
        // The first propstat that succeeded (servers list missing properties as 404).
        let ok = r
            .children_named("propstat")
            .find(|p| p.text_of("status").is_none_or(|s| s.contains(" 200")))
            .and_then(|p| p.child("prop"));
        let Some(prop) = ok else { continue };
        let dir = prop.child("resourcetype").is_some_and(|t| t.child("collection").is_some());
        let size = prop.text_of("getcontentlength").and_then(|s| s.parse().ok()).unwrap_or(0);
        let mtime = prop.text_of("getlastmodified").and_then(http_date);
        let (parent, name) = split_remote(&path);
        let mut e = entry(&parent, &name, if dir { "dir" } else { "file" }, if dir { 0 } else { size }, mtime);
        e.path = path;
        out.push(e);
    }
    Ok(out)
}

impl DavFs {
    pub async fn connect(instance_id: &str, session: &SessionConfig, cfg: &FilesConfig, sink: Arc<dyn TerminalSink>) -> Result<Self> {
        let host = session.host.trim();
        let http = Http::new(instance_id, session, sink, cfg.https, host, session.port, cfg.insecure, &[]).await?;
        let base = normalize(&cfg.base_path);
        let base = if base == "/" { String::new() } else { base };
        let fs = Self {
            http,
            base,
            user: session.username.trim().to_string(),
            pass: session.password.clone().unwrap_or_default(),
            start: normalize(cfg.path.trim()),
        };
        // Checks the address and the login now.
        let resp = fs.propfind("/", true, "0").await?;
        if resp.status() != StatusCode::MULTI_STATUS {
            return Err(fs.status_error("无法打开 WebDAV 根目录", resp).await);
        }
        Ok(fs)
    }

    fn url(&self, path: &str, dir: bool) -> String {
        format!("{}{}", self.http.origin_for(None), url_path(&self.base, path, dir))
    }

    fn req(&self, method: Method, path: &str, dir: bool) -> reqwest::RequestBuilder {
        let r = self.http.request(method, &self.url(path, dir), None);
        if self.user.is_empty() && self.pass.is_empty() {
            r
        } else {
            r.basic_auth(&self.user, Some(&self.pass))
        }
    }

    async fn send(&self, what: &str, req: reqwest::RequestBuilder) -> Result<reqwest::Response> {
        req.send().await.map_err(|e| http::send_error(what, e))
    }

    async fn status_error(&self, what: &str, resp: reqwest::Response) -> anyhow::Error {
        match resp.status() {
            StatusCode::UNAUTHORIZED => anyhow::anyhow!("{what}: 用户名或密码错误 (HTTP 401)"),
            StatusCode::FORBIDDEN => anyhow::anyhow!("{what}: 没有权限 (HTTP 403)"),
            StatusCode::NOT_FOUND => anyhow::anyhow!("{what}: 不存在 (HTTP 404)"),
            _ => http::error(what, resp).await,
        }
    }

    async fn propfind(&self, path: &str, dir: bool, depth: &str) -> Result<reqwest::Response> {
        let req = self
            .req(Method::from_bytes(b"PROPFIND").expect("method"), path, dir)
            .header("Depth", depth)
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND);
        self.send(&format!("无法读取 {path}"), req).await
    }
}

fn redirected(s: StatusCode) -> bool {
    matches!(s.as_u16(), 301 | 302 | 307 | 308)
}

impl RemoteFs for DavFs {
    fn mode(&self) -> &'static str {
        "webdav"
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
            let resp = self.propfind(&dir, true, "1").await?;
            if resp.status() != StatusCode::MULTI_STATUS {
                return Err(self.status_error(&format!("无法列出 {dir}"), resp).await);
            }
            let body = resp.text().await.map_err(|e| http::send_error("读取目录失败", e))?;
            let mut all = parse_multistatus(&self.base, &body)?;
            // The folder itself is listed too.
            all.retain(|e| e.path != dir);
            Ok((dir, all))
        })
    }

    fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>> {
        Box::pin(async move {
            let p = normalize(path);
            let mut resp = self.propfind(&p, p == "/", "0").await?;
            if redirected(resp.status()) {
                resp = self.propfind(&p, true, "0").await?;
            }
            match resp.status() {
                StatusCode::NOT_FOUND => Ok(None),
                StatusCode::MULTI_STATUS => {
                    let body = resp.text().await.map_err(|e| http::send_error("读取属性失败", e))?;
                    let found = parse_multistatus(&self.base, &body)?;
                    Ok(found.into_iter().next().map(|mut e| {
                        e.path = p.clone();
                        e.name = split_remote(&p).1;
                        e
                    }))
                }
                _ => Err(self.status_error(&format!("无法读取 {p}"), resp).await),
            }
        })
    }

    fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let resp = self.send(&format!("无法创建文件夹 {path}"), self.req(Method::from_bytes(b"MKCOL").expect("method"), path, true)).await?;
            match resp.status().as_u16() {
                200 | 201 | 204 => Ok(()),
                405 => bail!("无法创建文件夹 {path}: 已存在"),
                409 => bail!("无法创建文件夹 {path}: 上级文件夹不存在"),
                _ => Err(self.status_error(&format!("无法创建文件夹 {path}"), resp).await),
            }
        })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let dir = self.stat(from).await?.is_some_and(|e| e.kind == "dir");
            let req = self
                .req(Method::from_bytes(b"MOVE").expect("method"), from, dir)
                .header("Destination", self.url(to, dir))
                .header("Overwrite", "F");
            let resp = self.send(&format!("无法将 {from} 移动到 {to}"), req).await?;
            match resp.status().as_u16() {
                200 | 201 | 204 => Ok(()),
                412 => bail!("{to} 已存在"),
                _ => Err(self.status_error(&format!("无法将 {from} 移动到 {to}"), resp).await),
            }
        })
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            let resp = self.send(&format!("无法删除 {path}"), self.req(Method::DELETE, path, false)).await?;
            match resp.status().as_u16() {
                200 | 202 | 204 | 404 => Ok(()),
                _ => Err(self.status_error(&format!("无法删除 {path}"), resp).await),
            }
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        self.remove_tree(path)
    }

    /// DELETE of a collection removes everything inside (RFC 4918 9.6.1).
    fn remove_tree<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(async move {
            if normalize(path) == "/" {
                bail!("不能删除根目录");
            }
            let resp = self.send(&format!("无法删除 {path}"), self.req(Method::DELETE, path, true)).await?;
            match resp.status().as_u16() {
                200 | 202 | 204 | 404 => Ok(()),
                207 => bail!("无法删除 {path}: 部分内容删除失败"),
                _ => Err(self.status_error(&format!("无法删除 {path}"), resp).await),
            }
        })
    }

    fn open_read<'a>(&'a self, path: &'a str, offset: u64) -> Fut<'a, Box<dyn Reader>> {
        Box::pin(async move {
            let mut req = self.req(Method::GET, path, false);
            if offset > 0 {
                req = req.header("Range", format!("bytes={offset}-"));
            }
            let resp = self.send(&format!("无法读取 {path}"), req).await?;
            if !resp.status().is_success() {
                return Err(self.status_error(&format!("无法读取 {path}"), resp).await);
            }
            Ok(Box::new(BodyReader::new(resp)) as Box<dyn Reader>)
        })
    }

    fn open_write<'a>(&'a self, path: &'a str, size: u64) -> Fut<'a, Box<dyn Writer>> {
        Box::pin(async move {
            let (tx, rx) = mpsc::channel::<std::io::Result<Vec<u8>>>(4);
            let body = reqwest::Body::wrap_stream(futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|x| (x, rx)) }));
            let req = self.req(Method::PUT, path, false).header(reqwest::header::CONTENT_LENGTH, size).body(body);
            let what = format!("无法写入 {path}");
            let task = tokio::spawn(async move { req.send().await.map_err(|e| http::send_error(&what, e)) });
            Ok(Box::new(PutWriter { tx: Some(tx), task, path: path.to_string(), user_err: None }) as Box<dyn Writer>)
        })
    }
}

/// A response body read chunk by chunk.
pub(crate) struct BodyReader {
    resp: reqwest::Response,
    buf: Vec<u8>,
    pos: usize,
}

impl BodyReader {
    pub(crate) fn new(resp: reqwest::Response) -> Self {
        Self { resp, buf: Vec::new(), pos: 0 }
    }
}

impl Reader for BodyReader {
    fn read<'a>(&'a mut self, out: &'a mut [u8]) -> Fut<'a, usize> {
        Box::pin(async move {
            while self.pos >= self.buf.len() {
                match self.resp.chunk().await.map_err(|e| http::send_error("下载中断", e))? {
                    Some(c) => {
                        self.buf = c.to_vec();
                        self.pos = 0;
                    }
                    None => return Ok(0),
                }
            }
            let n = (self.buf.len() - self.pos).min(out.len());
            out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        })
    }

    fn finish(self: Box<Self>) -> Fut<'static, ()> {
        Box::pin(async { Ok(()) })
    }
}

struct PutWriter {
    tx: Option<mpsc::Sender<std::io::Result<Vec<u8>>>>,
    task: tokio::task::JoinHandle<Result<reqwest::Response>>,
    path: String,
    user_err: Option<String>,
}

impl PutWriter {
    async fn outcome(task: tokio::task::JoinHandle<Result<reqwest::Response>>, path: &str) -> Result<()> {
        let resp = task.await.context("上传任务已中断")??;
        match resp.status().as_u16() {
            200 | 201 | 204 => Ok(()),
            401 => bail!("无法写入 {path}: 用户名或密码错误 (HTTP 401)"),
            403 => bail!("无法写入 {path}: 没有权限 (HTTP 403)"),
            409 => bail!("无法写入 {path}: 上级文件夹不存在"),
            _ => Err(http::error(&format!("无法写入 {path}"), resp).await),
        }
    }
}

impl Writer for PutWriter {
    fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()> {
        Box::pin(async move {
            if let Some(e) = &self.user_err {
                bail!("{e}");
            }
            let Some(tx) = &self.tx else { bail!("写入已结束") };
            if tx.send(Ok(data.to_vec())).await.is_err() {
                // The request ended early: its answer says why.
                self.tx = None;
                let task = std::mem::replace(&mut self.task, tokio::spawn(async { bail!("已结束") }));
                let e = match Self::outcome(task, &self.path).await {
                    Ok(()) => anyhow::anyhow!("服务器提前结束了上传"),
                    Err(e) => e,
                };
                self.user_err = Some(format!("{e:#}"));
                return Err(e);
            }
            Ok(())
        })
    }

    fn finish(self: Box<Self>) -> Fut<'static, ()> {
        let me = *self;
        Box::pin(async move {
            if let Some(e) = me.user_err {
                bail!("{e}");
            }
            drop(me.tx);
            Self::outcome(me.task, &me.path).await
        })
    }

    fn abort(self: Box<Self>) -> BoxFuture<'static, ()> {
        let me = *self;
        Box::pin(async move {
            // An error item makes the body fail, so the server never sees a complete file.
            if let Some(tx) = me.tx {
                let _ = tx.send(Err(std::io::Error::other("cancelled"))).await;
            }
            me.task.abort();
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_and_hrefs() {
        assert_eq!(url_path("", "/", true), "/");
        assert_eq!(url_path("", "/", false), "/");
        assert_eq!(url_path("/dav", "/a b/中.txt", false), "/dav/a%20b/%E4%B8%AD.txt");
        assert_eq!(url_path("/dav", "/x", true), "/dav/x/");
        assert_eq!(href_path("/dav", "/dav/a%20b/"), Some("/a b".into()));
        assert_eq!(href_path("/dav", "https://h:8443/dav/x/%E4%B8%AD.txt"), Some("/x/中.txt".into()));
        assert_eq!(href_path("/dav", "/dav/"), Some("/".into()));
        assert_eq!(href_path("/dav", "/davx/a"), None);
        assert_eq!(href_path("", "/a"), Some("/a".into()));
        assert_eq!(percent_decode("%zz%4"), "%zz%4");
    }

    #[test]
    fn parses_listing() {
        let body = r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
<d:response><d:href>/dav/docs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/dav/docs/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>Tue, 03 Dec 2024 08:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
<d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
<d:response><d:href>/dav/docs/a%2Bb.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>42</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>"#;
        let list = parse_multistatus("/dav", body).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!((list[0].path.as_str(), list[0].kind.as_str()), ("/docs", "dir"));
        assert_eq!((list[1].name.as_str(), list[1].kind.as_str(), list[1].mtime), ("sub", "dir", Some(1733212800)));
        assert_eq!((list[2].name.as_str(), list[2].size, list[2].path.as_str()), ("a+b.txt", 42, "/docs/a+b.txt"));
    }
}
