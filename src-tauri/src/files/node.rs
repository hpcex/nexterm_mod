//! Files of the Windows node that owns a terminal. Pin operations to the PTY's
//! authenticated mux. Resumed jobs and edits must also match its identity key.
use std::sync::{Arc, OnceLock, Weak};

use anyhow::{ensure, Context, Result};
use nexterm_core::node::{
    files::{Entry, FileRpc, FileStream, COMMIT, MAX_RECORD},
    mux::Mux,
    proto::{Hello, OpenRequest},
    stream::NodeStream,
};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};

use super::{Fut, Reader, RemoteFs, Writer};
use crate::sftp::RemoteEntry;

pub type Slot = Arc<OnceLock<Arc<NodeFs>>>;

pub struct NodeFs {
    mux: Mux,
    epoch: String,
    identity: [u8; 32],
    session: Weak<()>,
    enabled: bool,
    current_protocol: bool,
    read_only: bool,
}

pub fn bind(slot: &Slot, mux: Mux, hello: &Hello, identity: [u8; 32]) -> Option<Arc<()>> {
    if hello.os != "windows" {
        return None;
    }
    let session = Arc::new(());
    let _ = slot.set(Arc::new(NodeFs {
        mux,
        epoch: uuid::Uuid::new_v4().to_string(),
        identity,
        session: Arc::downgrade(&session),
        enabled: hello.caps.iter().any(|c| c == "files"),
        current_protocol: hello.policy["fileProtocol"].as_u64().unwrap_or(0) >= 2,
        read_only: hello.policy["files"] == "read",
    }));
    Some(session)
}

/// Native drive paths are also accepted by MCP. The panel uses /C:/... internally.
pub fn path_of(path: &str) -> String {
    let path = path.replace('\\', "/");
    let b = path.as_bytes();
    let mut path = if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' { format!("/{path}") } else { path };
    if path.as_bytes().get(2) == Some(&b':') && path.starts_with('/') && path.as_bytes()[1].is_ascii_alphabetic() {
        path[1..2].make_ascii_uppercase();
    }
    if path == "/" {
        path
    } else {
        path.trim_end_matches('/').into()
    }
}

pub fn is_root(path: &str) -> bool {
    let p = path_of(path);
    p == "/" || (p.len() == 3 && p.starts_with('/') && p.ends_with(':'))
}

fn remote(dir: &str, e: Entry) -> Result<RemoteEntry> {
    ensure!(!e.name.is_empty() && !matches!(e.name.as_str(), "." | "..") && !e.name.contains(['/', '\\', '\0']), "无效的节点目录项");
    Ok(super::entry(dir, &e.name, &e.kind, e.size, e.mtime))
}

impl NodeFs {
    pub fn epoch(&self) -> Result<&str> {
        self.check()?;
        Ok(&self.epoch)
    }

    pub async fn destination(&self, dir: &str) -> Result<String> {
        ensure!(!self.read_only, "节点文件只读");
        let v = self.rpc(FileRpc::Folder { path: path_of(dir) }).await?;
        ensure!(v["writable"] == true, "请选择节点上允许写入的实际目录");
        Ok(v["path"].as_str().context("缺少节点目录")?.into())
    }

    fn check(&self) -> Result<()> {
        ensure!(self.session.upgrade().is_some() && !self.mux.is_closed(), "节点终端已断开");
        ensure!(self.enabled, "节点未提供文件通道，请升级 Nexterm Node 或检查文件访问权限");
        ensure!(self.current_protocol, "请更新 Nexterm Node 以支持完整目录列表和安全替换，终端仍可使用");
        Ok(())
    }

    async fn rpc(&self, request: FileRpc) -> Result<Value> {
        self.check()?;
        Ok(self.mux.rpc("files", serde_json::to_value(request)?).await?)
    }

    fn change(&self, request: FileRpc) -> Fut<'_, ()> {
        Box::pin(async move {
            self.rpc(request).await?;
            Ok(())
        })
    }

    async fn stream(&self, request: FileStream) -> Result<(NodeStream, Value)> {
        self.check()?;
        let (stream, ok) = self.mux.open(OpenRequest::Files { request }).await?;
        Ok((stream, ok.info))
    }
}

impl RemoteFs for NodeFs {
    fn node_identity(&self) -> Option<[u8; 32]> {
        Some(self.identity)
    }

    fn node_epoch(&self) -> Option<&str> {
        Some(&self.epoch)
    }

    fn mode(&self) -> &'static str {
        if self.read_only {
            "node_read"
        } else {
            "node"
        }
    }

    fn home(&self) -> Fut<'_, String> {
        Box::pin(async move { Ok(serde_json::from_value(self.rpc(FileRpc::Home).await?)?) })
    }

    fn list<'a>(&'a self, path: &'a str) -> Fut<'a, (String, Vec<RemoteEntry>)> {
        Box::pin(async move {
            let listing = self.browser_list(path).await?;
            ensure!(!listing.virtual_dir, "请先进入共享目录再下载");
            Ok((listing.path, listing.entries))
        })
    }

    fn browser_list<'a>(&'a self, path: &'a str) -> Fut<'a, crate::sftp::Listing> {
        Box::pin(async move {
            let path = path_of(path);
            let (stream, info) = self.stream(FileStream::List { path: path.clone() }).await?;
            let path = info["path"].as_str().unwrap_or(&path).to_string();
            let virtual_dir = path == "/" || info["virtual"] == true;
            let mut reader = BufReader::with_capacity(64 * 1024, stream);
            let mut entries = Vec::new();
            loop {
                let n = reader.read_u32().await.context("目录读取中断")? as usize;
                if n == 0 {
                    break;
                }
                ensure!(n <= MAX_RECORD, "目录项过长");
                let mut buf = vec![0; n];
                reader.read_exact(&mut buf).await?;
                entries.push(remote(&path, serde_json::from_slice(&buf)?)?);
            }
            Ok(crate::sftp::Listing {
                path,
                entries,
                virtual_dir,
                node_epoch: Some(self.epoch.clone()),
                mode: if !virtual_dir && info["writable"] == false { "node_read".into() } else { self.mode().into() },
            })
        })
    }

    fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>> {
        Box::pin(async move {
            let path = path_of(path);
            let v = self.rpc(FileRpc::Stat { path: path.clone() }).await?;
            let item: Option<Entry> = serde_json::from_value(v)?;
            Ok(item.map(|e| RemoteEntry { path, ..super::entry("", &e.name, &e.kind, e.size, e.mtime) }))
        })
    }

    fn touch<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        self.change(FileRpc::CreateEmpty { path: path_of(path) })
    }

    fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        self.change(FileRpc::Mkdir { path: path_of(path) })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()> {
        self.change(FileRpc::Rename { from: path_of(from), to: path_of(to) })
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        self.change(FileRpc::RemoveFile { path: path_of(path) })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        self.change(FileRpc::RemoveDir { path: path_of(path) })
    }

    fn remove_tree<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
        // The node must reject volume roots and protected folders before any recursion.
        Box::pin(async move {
            let (mut stream, _) = self.stream(FileStream::RemoveTree { path: path_of(path) }).await?;
            // No commit until OPEN_OK. Do not half-close: disconnect cancels the walk.
            stream.write_u8(COMMIT).await?;
            read_result(&mut stream, "未收到删除结果，部分项目可能已删除，请刷新核实").await
        })
    }

    fn set_mtime<'a>(&'a self, path: &'a str, time: u64) -> Fut<'a, ()> {
        self.change(FileRpc::SetMtime { path: path_of(path), time })
    }

    fn open_read<'a>(&'a self, path: &'a str, offset: u64) -> Fut<'a, Box<dyn Reader>> {
        self.open_range(path, offset, None)
    }

    fn open_range<'a>(&'a self, path: &'a str, offset: u64, length: Option<u64>) -> Fut<'a, Box<dyn Reader>> {
        Box::pin(async move {
            let (stream, info) = self.stream(FileStream::Read { path: path_of(path), offset, length }).await?;
            let left = info["size"].as_u64().context("节点未返回文件大小")?;
            Ok(Box::new(NodeReader { stream, left }) as Box<dyn Reader>)
        })
    }

    fn open_write<'a>(&'a self, path: &'a str, size: u64) -> Fut<'a, Box<dyn Writer>> {
        Box::pin(async move {
            let (stream, info) = self.stream(FileStream::Write { path: path_of(path), size }).await?;
            Ok(Box::new(NodeWriter::new(stream, size, self.session.clone(), info["uploadWarnings"] == true)) as Box<dyn Writer>)
        })
    }
}

async fn read_result(stream: &mut (impl tokio::io::AsyncRead + Unpin), missing: &'static str) -> Result<()> {
    let n = stream.read_u32().await.context(missing)? as usize;
    if n == 0 {
        return Ok(());
    }
    ensure!(n <= MAX_RECORD, "无效的节点响应");
    let mut buf = vec![0; n];
    stream.read_exact(&mut buf).await.context(missing)?;
    Err(NodeFileError(String::from_utf8_lossy(&buf).into_owned()).into())
}

#[derive(Debug)]
struct NodeFileError(String);

impl std::fmt::Display for NodeFileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for NodeFileError {}

struct NodeReader {
    stream: NodeStream,
    left: u64,
}

impl Reader for NodeReader {
    fn read<'a>(&'a mut self, buf: &'a mut [u8]) -> Fut<'a, usize> {
        Box::pin(async move {
            if self.left == 0 || buf.is_empty() {
                return Ok(0);
            }
            let n = self.stream.read(buf).await?;
            ensure!(n != 0 && n as u64 <= self.left, "节点文件读取不完整");
            self.left -= n as u64;
            Ok(n)
        })
    }
    fn finish(self: Box<Self>) -> Fut<'static, ()> {
        Box::pin(async move {
            ensure!(self.left == 0, "节点文件读取中断");
            Ok(())
        })
    }
}

struct NodeWriter<S> {
    stream: tokio::io::WriteHalf<S>,
    reply: Fut<'static, Option<String>>,
    left: u64,
    session: Weak<()>,
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static> NodeWriter<S> {
    fn new(stream: S, left: u64, session: Weak<()>, warnings: bool) -> Self {
        let (mut reader, stream) = tokio::io::split(stream);
        // One persistent future keeps a partially received status frame across writes.
        let reply = Box::pin(async move {
            read_result(&mut reader, "未收到节点上传确认").await?;
            if !warnings {
                return Ok(None);
            }
            let mut buf = Vec::new();
            let mut limited = reader.take(MAX_RECORD as u64 + 1);
            let read = limited.read_to_end(&mut buf);
            match tokio::time::timeout(std::time::Duration::from_secs(3), read).await {
                Ok(Ok(0)) => Ok(None),
                Ok(Ok(n)) if n <= MAX_RECORD => Ok(Some(String::from_utf8_lossy(&buf).into_owned())),
                _ => Ok(Some("文件已写入，未能确认备份清理结果".into())),
            }
        });
        Self { stream, reply, left, session }
    }

    async fn write_error(&mut self, error: std::io::Error) -> anyhow::Error {
        match tokio::time::timeout(std::time::Duration::from_secs(2), &mut self.reply).await {
            Ok(Err(reason)) if reason.is::<NodeFileError>() => reason,
            _ => error.into(),
        }
    }
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static> Writer for NodeWriter<S> {
    fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()> {
        Box::pin(async move {
            ensure!(data.len() as u64 <= self.left, "上传期间文件长度发生变化");
            tokio::select! {
                biased;
                early = &mut self.reply => {
                    early?;
                    anyhow::bail!("节点提前确认了未提交的文件");
                }
                result = self.stream.write_all(data) => {
                    if let Err(error) = result {
                        return Err(self.write_error(error).await);
                    }
                }
            }
            self.left -= data.len() as u64;
            Ok(())
        })
    }
    fn finish(self: Box<Self>) -> Fut<'static, ()> {
        Box::pin(async move { self.finish_with_warning().await.map(|_| ()) })
    }
    fn finish_with_warning(mut self: Box<Self>) -> Fut<'static, Option<String>> {
        Box::pin(async move {
            ensure!(self.left == 0, "上传期间文件长度发生变化");
            ensure!(self.session.upgrade().is_some(), "节点终端已断开");
            if let Err(e) = self.stream.write_u8(COMMIT).await {
                return Err(self.write_error(e).await);
            }
            // A complete acknowledgement takes precedence over a failed half-close.
            if let Err(error) = self.stream.shutdown().await {
                return tokio::time::timeout(std::time::Duration::from_secs(4), &mut self.reply)
                    .await
                    .unwrap_or_else(|_| Err(error.into()));
            }
            self.reply.await
        })
    }
    fn abort(self: Box<Self>) -> futures_util::future::BoxFuture<'static, ()> {
        Box::pin(async move {
            drop(self);
        })
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::files::xfer;
    use crate::transfer::{Meter, Policy};
    use nexterm_core::node::{
        client::{Auth, ClientConfig, NodeClient},
        host::{DirectState, NodeHost},
        host_store::{DirectConfig, NodeConfig, NodeStore},
        id::Identity,
    };
    use std::time::Duration;

    #[tokio::test]
    async fn node_upload_prefers_early_write_failure_and_keeps_commit_warning() {
        let live = Arc::new(());
        let (client, mut node) = tokio::io::duplex(16);
        let mut writer = NodeWriter::new(client, 1024, Arc::downgrade(&live), true);
        let server = tokio::spawn(async move {
            assert_eq!(node.read_u8().await.unwrap(), 5);
            node.write_u32(9).await.unwrap();
            node.write_all(b"disk full").await.unwrap();
            node.shutdown().await.unwrap();
        });
        let error = tokio::time::timeout(Duration::from_secs(3), writer.write(&[5; 1024])).await.unwrap().unwrap_err();
        assert_eq!(error.to_string(), "disk full");
        server.await.unwrap();
        for warnings in [false, true] {
            let (client, mut node) = tokio::io::duplex(32);
            let writer = Box::new(NodeWriter::new(client, 0, Arc::downgrade(&live), warnings));
            let server = tokio::spawn(async move {
                assert_eq!(node.read_u8().await.unwrap(), COMMIT);
                node.write_u32(0).await.unwrap();
                if warnings {
                    node.write_all(b"left.bak").await.unwrap();
                }
            });
            assert_eq!(writer.finish_with_warning().await.unwrap().as_deref(), warnings.then_some("left.bak"));
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn old_node_does_not_receive_file_requests() {
        let ((tx, rx), (_tx, mut peer)) = nexterm_core::node::mux::memory_link(4);
        let (mux, _events) = Mux::controller(tx, rx, Default::default());
        let hello = Hello { os: "windows".into(), caps: vec!["pty".into()], ..Default::default() };
        let files = Slot::default();
        let _scope = bind(&files, mux.clone(), &hello, [9; 32]).unwrap();
        let fs = files.get().unwrap();
        assert!(fs.home().await.unwrap_err().to_string().contains("升级"));
        assert!(fs.open_write("/C:/test", 0).await.is_err());
        let legacy = Slot::default();
        let old = Hello { os: "windows".into(), caps: vec!["files".into()], ..Default::default() };
        let _old = bind(&legacy, mux.clone(), &old, [8; 32]).unwrap();
        assert!(legacy.get().unwrap().remove_tree("/C:/test").await.unwrap_err().to_string().contains("更新"));
        assert!(peer.try_recv().is_err());
        mux.close("done");
    }

    #[tokio::test]
    async fn staged_generation_and_retry_identity_are_distinct() {
        let ((tx, rx), _peer) = nexterm_core::node::mux::memory_link(4);
        let (mux, _events) = Mux::controller(tx, rx, Default::default());
        let hello =
            Hello { os: "windows".into(), caps: vec!["files".into()], policy: serde_json::json!({"fileProtocol":2}), ..Default::default() };
        let a = Slot::default();
        let b = Slot::default();
        let session = bind(&a, mux.clone(), &hello, [1; 32]).unwrap();
        let _new = bind(&b, mux.clone(), &hello, [1; 32]).unwrap();
        let fs = a.get().unwrap();
        let current = b.get().unwrap();
        assert_ne!(fs.epoch().unwrap(), current.epoch().unwrap());
        drop(session);
        assert!(fs.epoch().is_err());
        assert!(crate::transfer::same_node(Some([1; 32]), Some(current.as_ref())));
        assert!(!crate::transfer::same_node(Some([2; 32]), Some(current.as_ref())));
        assert!(!crate::transfer::same_node(Some([1; 32]), None));
        mux.close("done");
    }

    #[tokio::test]
    async fn direct_powershell_and_node_files() {
        let tmp = tempfile::tempdir().unwrap();
        let shared = tmp.path().join("shared");
        std::fs::create_dir(&shared).unwrap();
        let mut config = NodeConfig { direct: DirectConfig { enabled: true, port: 0, bind: "127.0.0.1".into() }, ..Default::default() };
        config.auth.require_confirm = false;
        config.default_policy.file_roots = vec![shared.display().to_string()];
        let host = NodeHost::from_parts(NodeStore::new(tmp.path().join("node")), config, Identity::generate().unwrap(), None).unwrap();
        let h = host.clone();
        let run = tokio::spawn(async move { h.run().await });
        let addr = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let DirectState::Listening { addr, .. } = host.status().direct {
                    break addr;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let auth = Auth::Password(host.one_time_code().unwrap());
        let (_, client) = NodeClient::connect_direct(&addr, auth, None, ClientConfig::default()).await.unwrap();
        let (mut shell, _) = client
            .mux
            .open(OpenRequest::Pty {
                shell: "powershell".into(),
                command: None,
                cwd: Some(shared.display().to_string()),
                startup_command: Some("Write-Output (41*37)".into()),
                env: vec![],
                cols: 100,
                rows: 30,
                shell_integration: true,
            })
            .await
            .unwrap();
        let files = Slot::default();
        let session = bind(&files, client.mux.clone(), &client.hello, client.identity_pub).unwrap();
        let fs = files.get().unwrap().as_ref();
        assert_eq!(fs.node_identity(), Some(client.identity_pub));
        let home = fs.home().await.unwrap();
        let outside = path_of(&tmp.path().join("outside").display().to_string());
        assert!(fs.mkdir(&outside).await.is_err());
        assert!(!tmp.path().join("outside").exists());
        let canonical = std::fs::canonicalize(&shared).unwrap();
        let expected = canonical.to_str().unwrap().trim_start_matches(r"\\?\");
        assert_eq!(home, path_of(expected));
        let root = fs.browser_list("/").await.unwrap();
        assert!(root.virtual_dir && !root.entries.is_empty());
        assert!(fs.destination("/").await.is_err());
        assert!(fs.list("/").await.is_err());
        let drive = &home[..3];
        assert!(fs.browser_list(drive).await.unwrap().virtual_dir);
        assert!(fs.destination(drive).await.is_err());
        assert_eq!(fs.destination(&home.to_ascii_uppercase()).await.unwrap(), home);
        assert_eq!(fs.browser_list(&home.to_ascii_lowercase()).await.unwrap().path, home);
        assert!(fs.remove_tree(&home.to_ascii_lowercase()).await.is_err());
        assert_eq!(fs.browser_list(&home).await.unwrap().node_epoch.as_deref(), Some(fs.epoch().unwrap()));
        assert!(fs.open_write(&format!("{home}/missing/file"), 5).await.is_err());
        assert!(fs.open_write(&format!("{home}/nul.txt"), 0).await.is_err());
        let local = tmp.path().join("test");
        std::fs::create_dir_all(local.join("empty")).unwrap();
        let file = "你好 ' a.txt";
        let data = vec![0x5a; 8 * 1024 * 1024 + 61];
        std::fs::write(local.join(file), &data).unwrap();
        std::fs::write(local.join("zero"), []).unwrap();
        let folder = format!("{home}/测试");
        let path = format!("{folder}/{file}");
        let mut meter = Meter::detached(Policy::Overwrite, true);
        let mut second = Meter::detached(Policy::Overwrite, false);
        let other = format!("{home}/other");
        let source = local.join(file);
        let check_shell = async {
            let mut output = Vec::new();
            let mut buf = [0; 4096];
            loop {
                let n = shell.read(&mut buf).await.unwrap();
                assert!(n > 0);
                if buf[..n].windows(4).any(|b| b == b"\x1b[6n") {
                    shell.write_all(b"\x1b[1;1R").await.unwrap();
                }
                output.extend_from_slice(&buf[..n]);
                if String::from_utf8_lossy(&output).contains("1517") {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(40), async {
            let (a, b, _) =
                tokio::join!(xfer::upload(fs, &local, &folder, &mut meter), xfer::upload(fs, &source, &other, &mut second), check_shell);
            a.unwrap();
            b.unwrap();
        })
        .await
        .unwrap();
        assert_eq!(fs.list(&folder).await.unwrap().1.len(), 3);
        assert_eq!(xfer::read_limited(fs, &path, 300, true).await.unwrap(), data[..300]);
        let mut tail = fs.open_read(&path, data.len() as u64 - 1).await.unwrap();
        let mut byte = [0];
        assert_eq!(tail.read(&mut byte).await.unwrap(), 1);
        assert_eq!(byte[0], 0x5a);
        tail.finish().await.unwrap();
        let existing = tmp.path().join("existing.txt");
        let alias = tmp.path().join("alias.txt");
        std::fs::write(&existing, b"keep").unwrap();
        std::fs::hard_link(&existing, &alias).unwrap();
        let err = xfer::download(fs, &path, &existing, &mut Meter::detached(Policy::Overwrite, false)).await.unwrap_err();
        assert!(format!("{err:#}").contains("硬链接"));
        assert_eq!(std::fs::read(&alias).unwrap(), b"keep");
        assert_eq!(std::fs::read(&existing).unwrap(), b"keep");
        let download = tmp.path().join("download");
        xfer::download(fs, &folder, &download, &mut meter).await.unwrap();
        assert_eq!(std::fs::read(download.join(file)).unwrap(), data);
        assert!(download.join("empty").is_dir());
        assert_eq!(std::fs::metadata(download.join("zero")).unwrap().len(), 0);
        let mut skip = Meter::detached(Policy::Skip, false);
        std::fs::write(&source, "replacement").unwrap();
        xfer::upload(fs, &source, &other, &mut skip).await.unwrap();
        assert_eq!(std::fs::metadata(shared.join("other")).unwrap().len(), data.len() as u64);
        // A Windows file opened without delete sharing cannot be replaced.
        use std::os::windows::fs::OpenOptionsExt;
        let locked = std::fs::OpenOptions::new().read(true).share_mode(1).open(shared.join("other")).unwrap();
        assert!(xfer::put_file(fs, &source, &other, &mut second).await.is_err());
        assert_eq!(std::fs::metadata(shared.join("other")).unwrap().len(), data.len() as u64);
        drop(locked);
        xfer::put_file(fs, &source, &other, &mut second).await.unwrap();
        assert_eq!(std::fs::read(shared.join("other")).unwrap(), b"replacement");
        assert_eq!(fs.list(&home).await.unwrap().1.len(), 2);
        xfer::rename(fs, &other, &format!("{home}/OTHER")).await.unwrap();
        assert!(fs.list(&home).await.unwrap().1.iter().any(|e| e.name == "OTHER"));
        fs.rename(&other, &format!("{home}/moved")).await.unwrap();
        let empty = format!("{home}/empty.txt");
        fs.touch(&empty).await.unwrap();
        assert_eq!(std::fs::metadata(shared.join("empty.txt")).unwrap().len(), 0);
        assert!(fs.touch(&format!("{home}/moved")).await.is_err());
        assert_eq!(std::fs::read(shared.join("moved")).unwrap(), b"replacement");
        fs.remove_file(&empty).await.unwrap();
        let locked_target = shared.join("locked.txt");
        std::fs::write(&locked_target, "keep").unwrap();
        let mut permissions = std::fs::metadata(&locked_target).unwrap().permissions();
        let saved = permissions.clone();
        permissions.set_readonly(true);
        std::fs::set_permissions(&locked_target, permissions).unwrap();
        assert!(fs.open_write(&format!("{home}/locked.txt"), 10).await.err().unwrap().to_string().contains("只读"));
        std::fs::set_permissions(&locked_target, saved).unwrap();
        assert_eq!(std::fs::read(locked_target).unwrap(), b"keep");
        let mut cancelled = Meter::detached(Policy::Overwrite, false);
        let ctl = cancelled.ctl.clone();
        use crate::transfer::tests_support::{CANCEL, PAUSE, RUN};
        ctl.set(PAUSE);
        let mut paused = Box::pin(xfer::put_file(fs, &source, &path, &mut cancelled));
        assert!(tokio::time::timeout(Duration::from_millis(120), &mut paused).await.is_err());
        ctl.set(CANCEL);
        assert!(crate::transfer::is_cancelled(&paused.await.unwrap_err()));
        assert_eq!(std::fs::read(shared.join("测试").join(file)).unwrap(), data);
        ctl.set(PAUSE);
        let mut resume = Box::pin(xfer::put_file(fs, &source, &path, &mut cancelled));
        assert!(tokio::time::timeout(Duration::from_millis(120), &mut resume).await.is_err());
        ctl.set(RUN);
        resume.await.unwrap();
        assert_eq!(std::fs::read(shared.join("测试").join(file)).unwrap(), b"replacement");
        assert_eq!(fs.list(&folder).await.unwrap().1.len(), 3);
        let bad = std::fs::canonicalize(shared.join("测试")).unwrap().join("bad.");
        std::fs::write(&bad, b"bad").unwrap();
        let listing = fs.list(&folder).await.unwrap();
        assert!(listing.1.iter().any(|e| e.name == "bad." && e.kind == "unsupported"));
        let mut strict = Meter::detached(Policy::Overwrite, false);
        let out = tmp.path().join("incomplete");
        let err = xfer::download(fs, &folder, &out, &mut strict).await.unwrap_err();
        assert_eq!(strict.skipped, 1);
        assert!(err.to_string().contains("bad.") && !out.exists(), "{err}");
        assert!(xfer::download(fs, drive, &out, &mut strict).await.is_err());
        std::fs::remove_file(&bad).unwrap();
        let external = tmp.path().join("external");
        std::fs::create_dir(&external).unwrap();
        std::fs::write(external.join("kept"), "outside").unwrap();
        let junction = shared.join("测试").join("junction");
        let result = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:NX_LINK -Target $env:NX_TARGET | Out-Null",
            ])
            .env("NX_LINK", &junction)
            .env("NX_TARGET", &external)
            .output()
            .unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        let entries = fs.list(&folder).await.unwrap().1;
        assert!(entries.iter().any(|e| e.name == "junction" && e.kind == "link"));
        assert!(fs.list(&format!("{folder}/junction")).await.is_err());
        let err = xfer::download(fs, &folder, &out, &mut strict).await.unwrap_err();
        assert!(err.to_string().contains("junction") && !out.exists());
        let wof = shared.join("compressed.txt");
        std::fs::write(&wof, vec![b'x'; 500_000]).unwrap();
        let status = std::process::Command::new("compact.exe").args(["/c", "/exe:xpress4k"]).arg(&wof).output().unwrap();
        assert!(status.status.success(), "compact.exe failed: {}", String::from_utf8_lossy(&status.stderr));
        {
            let compressed = format!("{home}/compressed.txt");
            assert_eq!(fs.stat(&compressed).await.unwrap().unwrap().kind, "file");
            let dst = tmp.path().join("decompressed");
            xfer::download(fs, &compressed, &dst, &mut meter).await.unwrap();
            assert_eq!(std::fs::read(dst).unwrap(), vec![b'x'; 500_000]);
            xfer::put_file(fs, &source, &compressed, &mut second).await.unwrap();
            assert_eq!(std::fs::read(&wof).unwrap(), b"replacement");
        }
        fs.remove_tree(&folder).await.unwrap();
        assert!(fs.stat(&folder).await.unwrap().is_none());
        assert_eq!(std::fs::read(external.join("kept")).unwrap(), b"outside");
        drop(session);
        assert!(fs.home().await.is_err());
        drop(shell);
        client.mux.close("done");
        host.shutdown();
        run.await.unwrap();
    }
}
