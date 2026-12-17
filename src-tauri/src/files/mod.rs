//! File manager panes (protocol `files`): a session that is only a file browser, over
//! SFTP / SCP (an SSH login without a shell), FTP / FTPS, WebDAV or S3.
//!
//! The panes do not go through `ConnectionManager`: [`FileManager`] keeps one entry per
//! `instance_id`, like `db::DbManager`. SFTP / SCP panes hold an `SshLink` and reuse what the
//! SSH file panel already has (`sftp::Fs`); the other protocols implement [`RemoteFs`], and
//! `xfer.rs` builds transfers, previews and editing on top of it. The browser, the transfer
//! queue and editing look the pane up here first (`lib.rs::with_sftp`, `transfer.rs`).

pub mod ftp;
pub mod node;
mod ftp_list;
mod http;
#[cfg(test)]
mod live_tests;
pub mod s3;
pub mod webdav;
pub mod xfer;
mod xml;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{bail, Result};
use futures_util::future::BoxFuture;
use serde::Serialize;

use crate::manager::TerminalSink;
use crate::models::{FilesConfig, SessionConfig};
use crate::sftp::RemoteEntry;
use crate::ssh_conn::SshLink;

pub type Fut<'a, T> = BoxFuture<'a, Result<T>>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A remote file system other than SFTP / SCP. Paths are absolute and POSIX-like ("/a/b").
///
/// Boxed futures: the callers are generic code spawned on the runtime, which otherwise cannot
/// prove the futures `Send` (CLAUDE.md).
pub trait RemoteFs: Send + Sync {
    /// "ftp" | "webdav" | "s3": `Listing::mode`, what the browser offers depends on it.
    fn mode(&self) -> &'static str;
    /// A node transfer or local edit may resume only against the authenticated original node.
    fn node_identity(&self) -> Option<[u8; 32]> { None }
    fn node_epoch(&self) -> Option<&str> { None }
    /// The folder the browser starts in.
    fn home(&self) -> Fut<'_, String>;
    /// The entries of a folder, and its canonical path.
    fn list<'a>(&'a self, path: &'a str) -> Fut<'a, (String, Vec<RemoteEntry>)>;
    fn browser_list<'a>(&'a self, path: &'a str) -> Fut<'a, crate::sftp::Listing> {
        Box::pin(async move {
            let (path, entries) = self.list(path).await?;
            Ok(crate::sftp::Listing { path, entries, virtual_dir: false, node_epoch: None, mode: self.mode().into() })
        })
    }
    /// None: nothing there.
    fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>>;
    fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()>;
    /// Create an empty file without replacing an existing one.
    fn touch<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(xfer::touch(self, path))
    }
    /// Move a file or folder (`to` must not exist).
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()>;
    fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()>;
    /// An empty folder.
    fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()>;
    /// A folder with everything inside (the generic walk; S3 deletes by prefix).
    fn remove_tree<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        Box::pin(xfer::remove_tree(self, path))
    }
    fn chmod<'a>(&'a self, path: &'a str, _mode: u32) -> Fut<'a, ()> {
        Box::pin(async move { bail!("{} 不支持修改权限（{}）", self.mode().to_uppercase(), path) })
    }
    /// Read a file from `offset`.
    fn open_read<'a>(&'a self, path: &'a str, offset: u64) -> Fut<'a, Box<dyn Reader>>;
    /// A preview may cap the number of bytes sent over the wire.
    fn open_range<'a>(&'a self, path: &'a str, offset: u64, _length: Option<u64>) -> Fut<'a, Box<dyn Reader>> {
        self.open_read(path, offset)
    }
    /// Write a file of `size` bytes (replacing what is there).
    fn open_write<'a>(&'a self, path: &'a str, size: u64) -> Fut<'a, Box<dyn Writer>>;
    /// Keep a file's modification time after an upload; ignored where it cannot be set.
    fn set_mtime<'a>(&'a self, _path: &'a str, _mtime: u64) -> Fut<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    /// The saved SSH session gone through, to show in the pane (`Dialer::via_route`).
    fn route(&self) -> Option<crate::via::ViaRoute> {
        None
    }
}

pub trait Reader: Send {
    /// 0 at the end.
    fn read<'a>(&'a mut self, buf: &'a mut [u8]) -> Fut<'a, usize>;
    /// After the last read (FTP reads the transfer's final reply).
    fn finish(self: Box<Self>) -> Fut<'static, ()>;
}

pub trait Writer: Send {
    fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()>;
    /// Complete the file; it exists only once this succeeds (S3, WebDAV).
    fn finish(self: Box<Self>) -> Fut<'static, ()>;
    /// A committed file can still have a cleanup warning.
    fn finish_with_warning(self: Box<Self>) -> Fut<'static, Option<String>> {
        let finish = self.finish();
        Box::pin(async move { finish.await.map(|_| None) })
    }
    /// Give up (cancelled, failed): S3 drops the multipart upload.
    fn abort(self: Box<Self>) -> BoxFuture<'static, ()>;
}

/// An entry built by a backend.
pub(crate) fn entry(dir: &str, name: &str, kind: &str, size: u64, mtime: Option<u64>) -> RemoteEntry {
    RemoteEntry {
        name: name.to_string(),
        path: crate::transfer::join_remote(dir, name),
        kind: kind.to_string(),
        link_dir: false,
        link_target: None,
        size,
        mtime,
        atime: None,
        mode: None,
        uid: None,
        gid: None,
        user: None,
        group: None,
    }
}

/// "/a/b/" -> "/a/b"; "" -> "/"; always absolute, no "." / ".." left.
pub fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    format!("/{}", parts.join("/"))
}

// ---------------------------------------------------------------------------------------
// Panes

pub enum Backend {
    /// SFTP / SCP: an SSH login without a shell.
    Ssh { link: SshLink, scp: bool },
    Remote(Arc<dyn RemoteFs>),
}

struct Pane {
    backend: Backend,
    label: String,
    /// Ends the connection watcher with the pane.
    _watch: Option<tauri::async_runtime::JoinHandle<()>>,
}

#[derive(Debug, Clone)]
pub struct PaneStatus {
    pub label: String,
    pub backend: String,
    pub target: String,
    /// "connecting" | "connected" | "error"
    pub status: &'static str,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesInfo {
    /// "sftp" | "scp" | "ftp" | "ftps" | "webdav" | "s3"
    pub backend: String,
    /// Folder to open first (the session's, else the home folder).
    pub start: String,
    /// The saved SSH session gone through (`SessionConfig::via`) and how it was reached.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<crate::via::ViaRoute>,
}

type Panes = Arc<Mutex<HashMap<String, Arc<Pane>>>>;
type Statuses = Arc<Mutex<HashMap<String, PaneStatus>>>;

#[derive(Default)]
pub struct FileManager {
    panes: Panes,
    statuses: Statuses,
    /// Newest connect attempt per pane (numbered by the frontend, see `DbManager`).
    attempts: Mutex<HashMap<String, u64>>,
    next: AtomicU64,
}

pub fn config_of(session: &SessionConfig) -> FilesConfig {
    let mut cfg = session.files.clone().unwrap_or_default();
    cfg.backend = cfg.backend.trim().to_ascii_lowercase();
    if cfg.backend.is_empty() {
        cfg.backend = "sftp".into();
    }
    cfg
}

fn target_of(session: &SessionConfig, cfg: &FilesConfig) -> String {
    if cfg.backend == "s3" && session.host.trim().is_empty() {
        return format!("s3.{}.amazonaws.com", if cfg.region.trim().is_empty() { "us-east-1" } else { cfg.region.trim() });
    }
    if session.port > 0 {
        format!("{}:{}", session.host.trim(), session.port)
    } else {
        session.host.trim().to_string()
    }
}

impl FileManager {
    fn pane(&self, instance_id: &str) -> Option<Arc<Pane>> {
        lock(&self.panes).get(instance_id).cloned()
    }

    /// The SSH connection of an SFTP / SCP pane, and whether it is SCP only.
    pub fn ssh(&self, instance_id: &str) -> Option<(SshLink, bool)> {
        match &self.pane(instance_id)?.backend {
            Backend::Ssh { link, scp } if !link.is_closed() => Some((Arc::clone(link), *scp)),
            _ => None,
        }
    }

    pub fn remote(&self, instance_id: &str) -> Option<Arc<dyn RemoteFs>> {
        match &self.pane(instance_id)?.backend {
            Backend::Remote(fs) => Some(Arc::clone(fs)),
            Backend::Ssh { .. } => None,
        }
    }

    pub fn is_pane(&self, instance_id: &str) -> bool {
        lock(&self.statuses).contains_key(instance_id)
    }

    pub fn label(&self, instance_id: &str) -> Option<String> {
        self.pane(instance_id).map(|p| p.label.clone())
    }

    pub fn statuses(&self) -> Vec<(String, PaneStatus)> {
        lock(&self.statuses).iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    pub fn disconnect(&self, instance_id: &str) {
        lock(&self.statuses).remove(instance_id);
        lock(&self.attempts).remove(instance_id);
        if let Some(p) = lock(&self.panes).remove(instance_id) {
            if let Some(w) = &p._watch {
                w.abort();
            }
        }
    }

    pub async fn connect(&self, instance_id: &str, session: SessionConfig, sink: Arc<dyn TerminalSink>) -> Result<FilesInfo> {
        let attempt = self.next.fetch_add(1, Ordering::Relaxed);
        self.connect_attempt(instance_id, session, sink, attempt).await
    }

    /// Connect as attempt `attempt`; an older attempt than one already started is refused.
    pub async fn connect_attempt(&self, instance_id: &str, session: SessionConfig, sink: Arc<dyn TerminalSink>, attempt: u64) -> Result<FilesInfo> {
        let cfg = config_of(&session);
        {
            let mut attempts = lock(&self.attempts);
            if attempts.get(instance_id).is_some_and(|newest| *newest > attempt) {
                bail!("已被新的连接取代");
            }
            attempts.insert(instance_id.to_string(), attempt);
            if let Some(p) = lock(&self.panes).remove(instance_id) {
                if let Some(w) = &p._watch {
                    w.abort();
                }
            }
            lock(&self.statuses).insert(
                instance_id.to_string(),
                PaneStatus { label: session.label.clone(), backend: cfg.backend.clone(), target: target_of(&session, &cfg), status: "connecting", error: None },
            );
        }
        let current = || lock(&self.attempts).get(instance_id) == Some(&attempt);
        sink.emit_state(instance_id, "connecting", None);
        crate::sftp::forget(instance_id);
        let result = open_backend(instance_id, &session, &cfg, &sink).await;
        if !current() {
            bail!("已被新的连接取代");
        }
        if let Some(s) = lock(&self.statuses).get_mut(instance_id) {
            s.status = if result.is_ok() { "connected" } else { "error" };
            s.error = result.as_ref().err().map(|e| format!("{e:#}"));
        }
        match result {
            Ok(backend) => {
                let start = cfg.path.trim().to_string();
                let route = match &backend {
                    Backend::Ssh { link, .. } => link.via_route(),
                    Backend::Remote(fs) => fs.route(),
                };
                let watch = match &backend {
                    Backend::Ssh { link, .. } => Some(watch_ssh(
                        instance_id.to_string(),
                        Arc::clone(link),
                        Arc::clone(&sink),
                        Arc::clone(&self.panes),
                        Arc::clone(&self.statuses),
                    )),
                    Backend::Remote(_) => None,
                };
                lock(&self.panes).insert(instance_id.to_string(), Arc::new(Pane { backend, label: session.label.clone(), _watch: watch }));
                sink.emit_state(instance_id, "connected", None);
                Ok(FilesInfo { backend: cfg.backend, start, route })
            }
            Err(e) => {
                sink.emit_state(instance_id, "error", Some(format!("{e:#}")));
                Err(e)
            }
        }
    }

}

/// Tell the pane when its SSH connection ends (server restart, network gone, idle timeout).
fn watch_ssh(instance_id: String, link: SshLink, sink: Arc<dyn TerminalSink>, panes: Panes, statuses: Statuses) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if link.is_closed() {
                break;
            }
        }
        crate::sftp::forget(&instance_id);
        {
            let mut panes = lock(&panes);
            let same = panes.get(&instance_id).is_some_and(|p| matches!(&p.backend, Backend::Ssh { link: l, .. } if Arc::ptr_eq(l, &link)));
            if !same {
                return;
            }
            panes.remove(&instance_id);
            if let Some(s) = lock(&statuses).get_mut(&instance_id) {
                s.status = "error";
                s.error = Some("SSH 连接已断开".into());
            }
        }
        sink.emit_state(&instance_id, "disconnected", Some("SSH 连接已断开".into()));
    })
}

async fn open_backend(instance_id: &str, session: &SessionConfig, cfg: &FilesConfig, sink: &Arc<dyn TerminalSink>) -> Result<Backend> {
    if session.host.trim().is_empty() && cfg.backend != "s3" {
        bail!("未设置服务器地址");
    }
    match cfg.backend.as_str() {
        "sftp" | "scp" => {
            let link = crate::ssh_conn::connect_link(instance_id, session, sink).await?;
            let scp = cfg.backend == "scp";
            if !scp {
                // Fails now when the server has neither SFTP nor a shell to fall back to.
                crate::sftp::fs(instance_id, &link).await?;
            }
            Ok(Backend::Ssh { link, scp })
        }
        "ftp" | "ftps" => Ok(Backend::Remote(Arc::new(ftp::FtpFs::connect(instance_id, session, cfg, Arc::clone(sink)).await?))),
        "webdav" => Ok(Backend::Remote(Arc::new(webdav::DavFs::connect(instance_id, session, cfg, Arc::clone(sink)).await?))),
        "s3" => Ok(Backend::Remote(Arc::new(s3::S3Fs::connect(instance_id, session, cfg, Arc::clone(sink)).await?))),
        other => bail!("不支持的文件协议：{other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_paths() {
        assert_eq!(normalize(""), "/");
        assert_eq!(normalize("/"), "/");
        assert_eq!(normalize("a/b/"), "/a/b");
        assert_eq!(normalize("/a/./b/../c"), "/a/c");
        assert_eq!(normalize("/../x"), "/x");
        assert_eq!(normalize("//a//b"), "/a/b");
    }
}
