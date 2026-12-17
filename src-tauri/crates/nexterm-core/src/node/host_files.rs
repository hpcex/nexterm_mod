//! Windows node filesystem. The virtual root lists drives, with only ancestors of
//! configured roots visible when the policy is restricted. Do not follow name-surrogate reparse points.
use std::fs::{self, Metadata};
use std::io::{self, ErrorKind};
use std::os::windows::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, DuplexStream};
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

use super::files::{Entry, FileRpc, FileStream, COMMIT, MAX_RECORD};
use super::host::Inner;
use super::policy::Policy;
use super::proto::OpenErr;
use super::windows_files::{redirects, rename_new, PendingFile};
use crate::net::BoxedStream;

fn drive_allowed(letter: u8) -> bool {
    let drive = [letter as u16, 58, 92, 0];
    // Local removable, fixed, optical or RAM drive. Exclude network and unavailable drives.
    matches!(unsafe { GetDriveTypeW(drive.as_ptr()) }, 2 | 3 | 5 | 6)
}

fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let base = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !["LPT", "COM"].iter().any(|p| base.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n)))
}

/// Accept only /X:/... with literal components. Reject UNC, device paths, ADS and traversal.
fn native(path: &str) -> Result<PathBuf> {
    let mut parts = path.strip_prefix('/').context("需要绝对路径")?.split('/');
    let drive = parts.next().unwrap_or("");
    let b = drive.as_bytes();
    ensure!(b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':', "无效盘符");
    let letter = b[0].to_ascii_uppercase();
    ensure!(drive_allowed(letter), "磁盘不可用或不支持网络驱动器");
    let mut out = PathBuf::from(format!("{}:\\", letter as char));
    for part in parts {
        ensure!(valid_name(part), "无效的 Windows 文件名：{part}");
        out.push(part);
    }
    Ok(out)
}

fn wire(path: &Path) -> Result<String> {
    let p = path.to_str().context("无效的 Windows 路径")?;
    let s = p.strip_prefix(r"\\?\").unwrap_or(p).replace('\\', "/");
    Ok(format!("/{}", s.trim_end_matches('/')))
}

fn verify(path: &Path, missing_leaf: bool) -> Result<()> {
    let mut component = PathBuf::new();
    for part in path.components() {
        component.push(part);
        if !component.is_absolute() {
            continue;
        }
        match fs::symlink_metadata(&component) {
            Ok(meta) => ensure!(!redirects(&component, &meta)?, "不允许通过重解析点访问：{}", component.display()),
            Err(e) if missing_leaf && component == path && e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

struct Access {
    roots: Vec<PathBuf>,
}

impl Access {
    fn new(policy: &Policy, inner: Option<&Inner>) -> Result<Self> {
        let mut roots = Vec::new();
        for root in &policy.file_roots {
            let resolve = || -> Result<PathBuf> {
                let p = Path::new(root);
                ensure!(p.is_absolute(), "file_roots 需要绝对路径");
                let p = native(&wire(p)?)?;
                verify(&p, false)?;
                ensure!(p.is_dir(), "file_roots 必须指向目录");
                Ok(fs::canonicalize(p)?)
            };
            let resolved = resolve();
            // Recheck on each request, but log only transitions for each host.
            if let Some(inner) = inner {
                let mut offline = inner.offline_file_roots.lock().unwrap_or_else(|e| e.into_inner());
                match &resolved {
                    Err(e) if offline.insert(root.clone()) => {
                        inner.audit.record(&super::audit::AuditEvent::open(
                            "",
                            "policy",
                            "files",
                            root,
                            Err(&format!("共享目录不可用：{e:#}")),
                        ));
                    }
                    Ok(_) if offline.remove(root) => {
                        inner.audit.record(&super::audit::AuditEvent::open("", "policy", "files", root, Ok(())));
                    }
                    _ => {}
                }
            }
            if let Ok(p) = resolved {
                roots.push(p);
            }
        }
        ensure!(policy.file_roots.is_empty() || !roots.is_empty(), "所有共享目录均不可用，已拒绝文件访问");
        Ok(Self { roots })
    }

    // Resolve existing components with the filesystem's own case rules, including
    // case-sensitive Windows folders. Keep the spelling of a new leaf.
    fn canonical(&self, path: &str, missing_leaf: bool) -> Result<PathBuf> {
        let p = native(path)?;
        verify(&p, missing_leaf)?;
        match fs::canonicalize(&p) {
            Ok(real) => Ok(real),
            Err(e) if missing_leaf && e.kind() == ErrorKind::NotFound => {
                Ok(fs::canonicalize(p.parent().context("磁盘不可用")?)?.join(p.file_name().context("缺少文件名")?))
            }
            Err(e) => Err(e.into()),
        }
    }

    fn allowed(&self, p: &Path) -> bool {
        self.roots.is_empty() || self.roots.iter().any(|r| p.starts_with(r))
    }

    fn resolve(&self, path: &str, change: bool, missing_leaf: bool) -> Result<PathBuf> {
        let p = self.canonical(path, missing_leaf)?;
        ensure!(self.allowed(&p), "路径不在允许的目录内");
        if change {
            ensure!(p.parent().is_some() && !self.roots.iter().any(|r| r.starts_with(&p)), "不能修改磁盘或共享根目录");
        }
        Ok(p)
    }

    fn home(&self) -> Result<String> {
        if let Some(root) = self.roots.first() {
            return wire(root);
        }
        Ok(dirs::home_dir().and_then(|p| wire(&p).ok()).filter(|p| self.resolve(p, false, false).is_ok()).unwrap_or_else(|| "/".into()))
    }

    /// Synthetic parents show just the next path component, never their real contents.
    fn virtual_children(&self, path: &str) -> Result<Option<Vec<Entry>>> {
        let mut names = std::collections::BTreeSet::new();
        if path == "/" {
            let mask = unsafe { GetLogicalDrives() };
            for l in b'A'..=b'Z' {
                if mask & (1 << (l - b'A')) != 0 && drive_allowed(l) {
                    let drive = format!("{}:", l as char);
                    if self.roots.is_empty() || self.roots.iter().any(|r| wire(r).is_ok_and(|s| s.starts_with(&format!("/{drive}")))) {
                        names.insert(drive);
                    }
                }
            }
        } else {
            if self.roots.is_empty() {
                return Ok(None);
            }
            let p = self.canonical(path, true)?;
            if self.allowed(&p) {
                return Ok(None);
            }
            for r in &self.roots {
                if let Ok(rest) = r.strip_prefix(&p) {
                    if let Some(name) = rest.iter().next() {
                        names.insert(name.to_string_lossy().into_owned());
                    }
                }
            }
            ensure!(!names.is_empty(), "路径不在允许的目录内");
        }
        Ok(Some(names.into_iter().map(|name| Entry { name, kind: "dir".into(), size: 0, mtime: None }).collect()))
    }
}

fn entry(path: &Path, name: String, m: Metadata) -> Entry {
    let kind = match redirects(path, &m) {
        Err(_) => "unreadable",
        Ok(true) => "link",
        Ok(false) if m.is_dir() => "dir",
        Ok(false) => "file",
    };
    Entry {
        name,
        kind: kind.into(),
        size: m.len(),
        mtime: m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()),
    }
}

pub(super) async fn rpc(policy: Policy, req: FileRpc, inner: Arc<Inner>) -> Result<Value> {
    let write = !matches!(req, FileRpc::Home | FileRpc::Stat { .. } | FileRpc::Folder { .. });
    policy.check_files(write)?;
    tokio::task::spawn_blocking(move || {
        let access = Access::new(&policy, Some(&inner))?;
        match req {
            FileRpc::Home => return Ok(json!(access.home()?)),
            FileRpc::Folder { path } => {
                let virtual_dir = access.virtual_children(&path)?.is_some();
                let path = if path == "/" {
                    path
                } else {
                    let p = access.canonical(&path, false)?;
                    ensure!(p.is_dir(), "目标不是目录");
                    wire(&p)?
                };
                return Ok(json!({"path":path,"virtual":virtual_dir,"writable":!virtual_dir && policy.check_files(true).is_ok()}));
            }
            FileRpc::Stat { path } => {
                let name = path.rsplit('/').next().unwrap_or("").to_owned();
                if access.virtual_children(&path)?.is_some() {
                    return Ok(json!(Entry { name, kind: "dir".into(), size: 0, mtime: None }));
                }
                let p = access.resolve(&path, false, true)?;
                match fs::symlink_metadata(&p) {
                    Ok(m) => return Ok(json!(entry(&p, name, m))),
                    Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Value::Null),
                    Err(e) => return Err(e.into()),
                }
            }
            FileRpc::CreateEmpty { path } => {
                let file = access.resolve(&path, true, true)?;
                fs::OpenOptions::new().write(true).create_new(true).open(file)?;
            }
            FileRpc::Mkdir { path } => fs::create_dir(access.resolve(&path, true, true)?)?,
            FileRpc::Rename { from, to } => {
                let from = access.resolve(&from, true, false)?;
                let resolved = access.resolve(&to, true, true)?;
                ensure!(resolved == from || !resolved.try_exists()?, "目标已存在");
                // Keep the desired leaf, even when canonicalize found the old casing.
                rename_new(&from, &native(&to)?)?;
            }
            FileRpc::RemoveFile { path } => fs::remove_file(access.resolve(&path, true, false)?)?,
            FileRpc::RemoveDir { path } => fs::remove_dir(access.resolve(&path, true, false)?)?,
            FileRpc::RemoveTree { path } => {
                let p = access.resolve(&path, true, false)?;
                // A pre-stream client cannot observe completion of a long recursive delete.
                ensure!(!p.is_dir(), "删除目录需要升级 Nexterm 控制端");
                fs::remove_file(p)?;
            }
            FileRpc::SetMtime { path, time } => {
                let p = access.resolve(&path, true, false)?;
                let t = UNIX_EPOCH.checked_add(Duration::from_secs(time)).context("无效的修改时间")?;
                fs::OpenOptions::new().write(true).open(p)?.set_modified(t)?;
            }
        }
        Ok(Value::Null)
    })
    .await?
}

enum Listing {
    Virtual(Vec<Entry>),
    Directory(tokio::fs::ReadDir),
}

async fn list(source: Listing, mut pipe: DuplexStream) -> Result<()> {
    let mut out = tokio::io::BufWriter::with_capacity(64 * 1024, &mut pipe);
    async fn send(out: &mut (impl AsyncWriteExt + Unpin), e: Entry) -> Result<()> {
        let data = serde_json::to_vec(&e)?;
        ensure!(data.len() <= MAX_RECORD, "目录项过长");
        out.write_u32(data.len() as u32).await?;
        out.write_all(&data).await?;
        Ok(())
    }
    match source {
        Listing::Virtual(entries) => {
            for e in entries {
                send(&mut out, e).await?;
            }
        }
        Listing::Directory(mut entries) => {
            while let Some(item) = entries.next_entry().await? {
                let name = match item.file_name().into_string() {
                    Ok(name) if valid_name(&name) => name,
                    name => {
                        let shown = match name {
                            Ok(n) => n,
                            Err(n) => {
                                use std::os::windows::ffi::OsStrExt;
                                let units: Vec<String> = n.encode_wide().map(|u| format!("{u:04X}")).collect();
                                format!("[UTF-16 {}]", units.join("-"))
                            }
                        };
                        send(&mut out, Entry { name: shown, kind: "unsupported".into(), size: 0, mtime: None }).await?;
                        continue;
                    }
                };
                let m = match item.metadata().await {
                    Ok(m) => m,
                    Err(_) => {
                        send(&mut out, Entry { name, kind: "unreadable".into(), size: 0, mtime: None }).await?;
                        continue;
                    }
                };
                send(&mut out, entry(&item.path(), name, m)).await?;
            }
        }
    }
    out.write_u32(0).await?;
    out.flush().await?;
    Ok(())
}

async fn reply(pipe: &mut DuplexStream, result: Result<()>) -> Result<()> {
    let msg = result.as_ref().err().map(|e| format!("{e:#}")).unwrap_or_default();
    pipe.write_u32(msg.len() as u32).await?;
    pipe.write_all(msg.as_bytes()).await?;
    result
}

async fn upload_reply(mut pipe: DuplexStream, result: Result<Option<String>>) -> Result<()> {
    match result {
        Ok(warning) => {
            // v2 readers stop at zero. New readers can consume a UTF-8 warning up to EOF.
            let mut frame = vec![0; 4];
            if let Some(message) = warning {
                frame.extend_from_slice(message.as_bytes());
            }
            pipe.write_all(&frame).await?;
            pipe.shutdown().await?;
            Ok(())
        }
        Err(error) => {
            // Keep the read half open while the mux forwards the failure. Otherwise
            // a concurrent upload can tear down the bridge before the reply leaves.
            let result = reply(&mut pipe, Err(error)).await;
            let _ = pipe.shutdown().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), tokio::io::copy(&mut pipe, &mut tokio::io::sink())).await;
            result
        }
    }
}

async fn upload(mut pipe: DuplexStream, target: PathBuf, size: u64, pending: (PendingFile, fs::File)) -> Result<()> {
    let (temp, file) = pending;
    let outcome: Result<Option<String>> = async {
        let mut dst = tokio::io::BufWriter::with_capacity(128 * 1024, tokio::fs::File::from_std(file));
        let copied = tokio::io::copy(&mut (&mut pipe).take(size), &mut dst).await?;
        ensure!(copied == size && pipe.read_u8().await? == COMMIT, "上传未完成");
        dst.flush().await?;
        dst.get_ref().sync_all().await?;
        drop(dst);
        tokio::task::spawn_blocking(move || {
            verify(&native(&wire(&target)?)?, true).context("重新检查上传路径")?;
            temp.commit()
        })
        .await?
    }
    .await;
    upload_reply(pipe, outcome).await
}

// Opening a deletion stream is only a preflight. Wait for an explicit commit,
// then return the final status over the stream, outside the metadata RPC timeout.
// Dropping the client stops the walk between entries. Never follow a junction.
async fn delete(mut pipe: DuplexStream, target: PathBuf) -> Result<()> {
    ensure!(pipe.read_u8().await? == COMMIT, "删除未确认");
    let walk = async {
        let mut pending = vec![(target, false)];
        while let Some((path, empty)) = pending.pop() {
            if empty {
                tokio::fs::remove_dir(&path).await.with_context(|| format!("无法删除 {}", path.display()))?;
                continue;
            }
            let meta = tokio::fs::symlink_metadata(&path).await?;
            if meta.is_dir() && !redirects(&path, &meta)? {
                let mut children = tokio::fs::read_dir(&path).await?;
                pending.push((path, true));
                while let Some(child) = children.next_entry().await? {
                    pending.push((child.path(), false));
                }
            } else if meta.is_dir() || meta.file_type().is_symlink_dir() {
                tokio::fs::remove_dir(&path).await.with_context(|| format!("无法删除 {}", path.display()))?;
            } else {
                tokio::fs::remove_file(&path).await.with_context(|| format!("无法删除 {}", path.display()))?;
            }
        }
        Ok(())
    };
    let outcome = tokio::select! {
        biased;
        _ = pipe.read_u8() => anyhow::bail!("删除已中断，部分项目可能已经删除"),
        result = walk => result,
    };
    reply(&mut pipe, outcome).await
}

pub(super) async fn open(
    policy: Policy,
    request: FileStream,
    inner: Arc<Inner>,
    dev: &str,
    auth: &str,
) -> Result<(BoxedStream, Value), OpenErr> {
    policy.check_files(matches!(request, FileStream::Write { .. } | FileStream::RemoveTree { .. }))?;
    let result: Result<(BoxedStream, Value)> = async {
        let writable = policy.check_files(true).is_ok();
        let host = inner.clone();
        let access = tokio::task::spawn_blocking(move || Access::new(&policy, Some(&host))).await??;
        let (client, mut pipe) = tokio::io::duplex(256 * 1024);
        let info = match request {
            FileStream::List { path } => {
                // Open first: permission and path errors must reach OPEN_ERR rather than appear as a truncated listing.
                let source = if let Some(entries) = access.virtual_children(&path)? {
                    Listing::Virtual(entries)
                } else {
                    let p = access.resolve(&path, false, false)?;
                    Listing::Directory(tokio::fs::read_dir(p).await?)
                };
                let virtual_dir = matches!(source, Listing::Virtual(_));
                let canonical = if path == "/" { path } else { wire(&access.canonical(&path, false)?)? };
                tokio::spawn(list(source, pipe));
                json!({"path":canonical,"virtual":virtual_dir,"writable":writable && !virtual_dir})
            }
            FileStream::RemoveTree { path } => {
                let target = access.resolve(&path, true, false)?;
                let (dev, auth) = (dev.to_owned(), auth.to_owned());
                tokio::spawn(async move {
                    let result = delete(pipe, target).await.map_err(|e| format!("{e:#}"));
                    let mut event = super::audit::AuditEvent::open(
                        &dev,
                        &auth,
                        "files",
                        &format!("RemoveTree {path}"),
                        result.as_ref().map(|_| ()).map_err(String::as_str),
                    );
                    event.kind = super::audit::EventKind::FileResult;
                    inner.audit.record(&event);
                });
                Value::Null
            }
            FileStream::Read { path, offset, length } => {
                let p = access.resolve(&path, false, false)?;
                let mut src = tokio::fs::File::open(&p).await?;
                let meta = src.metadata().await?;
                ensure!(meta.is_file() && offset <= meta.len(), "无效文件或偏移量");
                let size = (meta.len() - offset).min(length.unwrap_or(u64::MAX));
                src.seek(io::SeekFrom::Start(offset)).await?;
                tokio::spawn(async move {
                    let mut reader = tokio::io::BufReader::with_capacity(128 * 1024, src.take(size));
                    tokio::io::copy_buf(&mut reader, &mut pipe).await
                });
                json!({ "size": size })
            }
            FileStream::Write { path, size } => {
                let p = access.resolve(&path, true, true)?;
                ensure!(!p.is_dir(), "不能覆盖目录");
                let target = p.clone();
                let pending = tokio::task::spawn_blocking(move || PendingFile::create(&target)).await??;
                tokio::spawn(upload(pipe, p, size, pending));
                json!({"uploadWarnings":true})
            }
        };
        Ok((Box::new(client) as BoxedStream, info))
    }
    .await;
    result.map_err(|e| OpenErr::new(OpenErr::CONNECT_FAILED, format!("{e:#}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_and_roots() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("子 目录");
        fs::create_dir(&folder).unwrap();
        let policy = Policy { file_roots: vec![folder.display().to_string()], ..Policy::default() };
        let access = Access::new(&policy, None).unwrap();
        let home = wire(&fs::canonicalize(&folder).unwrap()).unwrap();
        let parent = wire(&fs::canonicalize(root.path()).unwrap()).unwrap();
        assert_eq!(access.home().unwrap(), home);
        assert_eq!(access.virtual_children(&parent).unwrap().unwrap()[0].name, "子 目录");
        assert!(access.resolve(&home, false, false).is_ok());
        assert!(access.resolve(&home, true, false).is_err());
        assert!(access.resolve(&parent, false, false).is_err());
        assert!(access.resolve(&format!("{home}2"), false, true).is_err());
        assert!(access.resolve(&format!("{home}/ok.txt"), true, true).is_ok());
        for suffix in ["../up", ".", "sub\\name", "file:stream", "nul.txt", "COM1", "a.", "a ", "x\0y", "Lpt².bin", "a/b/c"] {
            assert!(access.resolve(&format!("{home}/{suffix}"), true, true).is_err(), "{suffix}");
        }
        for invalid in ["", "/", "C:rel", "//host/share", r"\\?\D:\ok", "/C:relative", "/C:/../x"] {
            assert!(native(invalid).is_err(), "{invalid}");
        }
        assert!(Access::new(&Policy { file_roots: vec!["relative".into()], ..Policy::default() }, None).is_err());
    }

    #[test]
    fn canonical_case_and_unavailable_roots() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("Shared");
        fs::create_dir(&folder).unwrap();
        fs::create_dir(folder.join("Sub")).unwrap();
        let missing = temp.path().join("Offline").display().to_string();
        let mut policy = Policy { file_roots: vec![missing, temp.path().join("shared").display().to_string()], ..Policy::default() };
        let a = Access::new(&policy, None).unwrap();
        let folder = fs::canonicalize(folder).unwrap();
        assert_eq!(a.home().unwrap(), wire(&folder).unwrap());
        let root = wire(&folder).unwrap().to_ascii_lowercase();
        assert!(a.resolve(&root, true, false).is_err());
        let child = a.resolve(&format!("{root}/sub"), false, false).unwrap();
        assert_eq!(wire(&child).unwrap(), wire(&folder.join("Sub")).unwrap());
        policy.file_roots.pop();
        assert!(Access::new(&policy, None).is_err());
    }

    #[tokio::test]
    async fn offline_root_audit_is_per_outage() {
        use crate::node::{
            host::NodeHost,
            host_store::{NodeConfig, NodeStore},
            id::Identity,
        };
        let tmp = tempfile::tempdir().unwrap();
        let host =
            NodeHost::from_parts(NodeStore::new(tmp.path().join("node")), NodeConfig::default(), Identity::generate().unwrap(), None)
                .unwrap();
        let root = tmp.path().join("removable");
        let policy = Policy { file_roots: vec![root.display().to_string()], ..Policy::default() };
        let check = || Access::new(&policy, Some(&host.inner)).is_ok();
        assert!(!check() && !check());
        fs::create_dir(&root).unwrap();
        assert!(check() && check());
        fs::remove_dir(&root).unwrap();
        assert!(!check() && !check());
        let log = fs::read_to_string(host.inner.audit.path()).unwrap();
        assert_eq!(log.matches("共享目录不可用").count(), 2);
        assert_eq!(log.matches("removable").count(), 3);
    }

    #[tokio::test]
    async fn delete_requires_commit_and_reports_completion() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("folder");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("keep"), "data").unwrap();
        let (client, pipe) = tokio::io::duplex(256);
        drop(client);
        assert!(delete(pipe, target.clone()).await.is_err());
        assert!(target.join("keep").is_file());
        let (mut client, pipe) = tokio::io::duplex(256);
        client.write_u8(COMMIT).await.unwrap();
        delete(pipe, target.clone()).await.unwrap();
        assert_eq!(client.read_u32().await.unwrap(), 0);
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn upload_reply_preserves_v2_status_and_delivers_early_errors() {
        let (mut client, pipe) = tokio::io::duplex(256);
        upload_reply(pipe, Ok(Some("left.bak".into()))).await.unwrap();
        assert_eq!(client.read_u32().await.unwrap(), 0);
        let mut warning = String::new();
        client.read_to_string(&mut warning).await.unwrap();
        assert_eq!(warning, "left.bak");
        let (mut client, pipe) = tokio::io::duplex(64);
        let task = tokio::spawn(upload_reply(pipe, Err(anyhow::anyhow!("disk full"))));
        client.write_all(&[1; 512]).await.unwrap();
        assert_eq!(client.read_u32().await.unwrap(), 9);
        let mut msg = String::new();
        client.read_to_string(&mut msg).await.unwrap();
        assert_eq!(msg, "disk full");
        drop(client);
        assert!(task.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn short_or_uncommitted_upload_keeps_original() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("original");
        fs::write(&target, "original").unwrap();
        for bytes in [b"".as_slice(), b"123", b"1234", b"1234\x00"] {
            let (mut writer, pipe) = tokio::io::duplex(1024);
            writer.write_all(bytes).await.unwrap();
            writer.shutdown().await.unwrap();
            assert!(upload(pipe, target.clone(), 4, PendingFile::create(&target).unwrap()).await.is_err());
            assert_eq!(fs::read(&target).unwrap(), b"original");
            assert_eq!(dir.path().read_dir().unwrap().count(), 1);
        }
    }
}
