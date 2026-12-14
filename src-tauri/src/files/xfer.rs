//! Transfers, previews and deletes for any [`RemoteFs`] (FTP, WebDAV, S3): the same steps as
//! `sftp.rs` does on SFTP (conflict handling, folders, kept times), on the trait's
//! primitives.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::RemoteFs;
use crate::sftp::RemoteEntry;
use crate::transfer::{
    join_remote, local_component, numbered_name, part_path, resolve_local, set_local_times, split_remote, unix_secs, walk_local, ConflictInfo,
    Meter, Resolution,
};

const CHUNK: usize = 256 * 1024;

/// A folder with everything inside, depth first (folders after their contents).
pub async fn remove_tree<F: RemoteFs + ?Sized>(fs: &F, path: &str) -> Result<()> {
    let Some(top) = fs.stat(path).await? else {
        bail!("{} 不存在", path);
    };
    if top.kind != "dir" {
        return fs.remove_file(path).await;
    }
    let mut stack = vec![(path.to_string(), false)];
    while let Some((dir, emptied)) = stack.pop() {
        if emptied {
            fs.remove_dir(&dir).await?;
            continue;
        }
        stack.push((dir.clone(), true));
        let (_, entries) = fs.list(&dir).await?;
        for e in entries {
            if e.kind == "dir" {
                stack.push((e.path, false));
            } else {
                fs.remove_file(&e.path).await?;
            }
        }
    }
    Ok(())
}

/// A new empty file; fails when something is already there.
pub async fn touch<F: RemoteFs + ?Sized>(fs: &F, path: &str) -> Result<()> {
    if fs.stat(path).await?.is_some() {
        bail!("{} 已存在", path);
    }
    fs.open_write(path, 0).await?.finish().await
}

/// Rename refusing to replace what is there.
pub async fn rename<F: RemoteFs + ?Sized>(fs: &F, from: &str, to: &str) -> Result<()> {
    // The Windows node performs a no-replace rename and handles case-only edits.
    if fs.node_identity().is_none() && fs.stat(to).await?.is_some() {
        bail!("{} 已存在", to);
    }
    fs.rename(from, to).await
}

/// Existing remote target: None when it is skipped, else the path to write.
async fn resolve_remote<F: RemoteFs + ?Sized>(fs: &F, path: &str, size: u64, mtime: Option<u64>, is_dir: bool, m: &mut Meter) -> Result<Option<String>> {
    let Some(dst) = fs.stat(path).await? else {
        return Ok(Some(path.to_string()));
    };
    let dst_dir = dst.kind == "dir";
    if is_dir && dst_dir {
        return Ok(Some(path.to_string()));
    }
    let info = ConflictInfo {
        path: path.to_string(),
        is_dir: dst_dir,
        src_size: size,
        src_mtime: mtime,
        dst_size: if dst_dir { 0 } else { dst.size },
        dst_mtime: dst.mtime,
    };
    match m.resolve(info).await? {
        Resolution::Skip => Ok(None),
        Resolution::Overwrite if dst_dir != is_dir => bail!("目标 {} 已存在且类型不同，无法覆盖", path),
        Resolution::Overwrite => Ok(Some(path.to_string())),
        Resolution::Rename => {
            let (dir, name) = split_remote(path);
            for n in 1..10000 {
                let candidate = join_remote(&dir, &numbered_name(&name, n));
                if fs.stat(&candidate).await?.is_none() {
                    return Ok(Some(candidate));
                }
            }
            bail!("找不到可用的文件名 {}", path)
        }
    }
}

async fn ensure_remote_dir<F: RemoteFs + ?Sized>(fs: &F, path: &str) -> Result<()> {
    match fs.stat(path).await? {
        Some(e) if e.kind == "dir" => Ok(()),
        Some(_) => bail!("{} 已存在且不是文件夹", path),
        None => fs.mkdir(path).await,
    }
}

/// Copy one local file to `remote` (replacing it).
pub async fn put_file<F: RemoteFs + ?Sized>(fs: &F, local: &Path, remote: &str, m: &mut Meter) -> Result<()> {
    let meta = std::fs::metadata(local).with_context(|| format!("无法读取 {}", local.display()))?;
    let mut src = tokio::fs::File::open(local).await.with_context(|| format!("无法读取 {}", local.display()))?;
    let mut dst = fs.open_write(remote, meta.len()).await?;
    let mut buf = vec![0u8; CHUNK];
    let copied: Result<()> = async {
        loop {
            m.checkpoint().await?;
            let n = src.read(&mut buf).await.with_context(|| format!("无法读取 {}", local.display()))?;
            if n == 0 {
                break;
            }
            dst.write(&buf[..n]).await.with_context(|| format!("写入 {} 失败", remote))?;
            m.add(n as u64);
        }
        Ok(())
    }
    .await;
    if let Err(e) = copied {
        dst.abort().await;
        return Err(e);
    }
    if let Err(e) = m.checkpoint().await {
        dst.abort().await;
        return Err(e);
    }
    if let Some(warning) = dst.finish_with_warning().await.with_context(|| format!("写入 {} 失败", remote))? {
        m.warn(warning);
    }
    if m.preserve_times {
        if let Some(mtime) = unix_secs(meta.modified()) {
            let _ = fs.set_mtime(remote, mtime).await;
        }
    }
    Ok(())
}

/// Upload a local file or folder to the remote path `remote` (folder + name).
pub async fn upload<F: RemoteFs + ?Sized>(fs: &F, local: &Path, remote: &str, m: &mut Meter) -> Result<()> {
    let meta = std::fs::metadata(local).with_context(|| format!("无法读取 {}", local.display()))?;
    if meta.is_file() {
        m.set_total(meta.len(), 1);
        let Some(target) = resolve_remote(fs, remote, meta.len(), unix_secs(meta.modified()), false, m).await? else {
            m.skip_file(meta.len());
            return Ok(());
        };
        m.begin_file(&split_remote(&target).1);
        put_file(fs, local, &target, m).await?;
        m.end_file();
        return Ok(());
    }
    let tree = walk_local(local).with_context(|| format!("无法读取 {}", local.display()))?;
    m.set_total(tree.total, tree.files.len() as u32);
    let Some(root) = resolve_remote(fs, remote, 0, None, true, m).await? else {
        m.skip_file(tree.total);
        return Ok(());
    };
    ensure_remote_dir(fs, &root).await?;
    for (rel, _) in &tree.dirs {
        m.checkpoint().await?;
        ensure_remote_dir(fs, &join_remote(&root, &rel.join("/"))).await?;
    }
    for f in &tree.files {
        m.checkpoint().await?;
        let target = join_remote(&root, &f.rel.join("/"));
        let mtime = std::fs::metadata(&f.path).ok().and_then(|x| unix_secs(x.modified()));
        let Some(target) = resolve_remote(fs, &target, f.size, mtime, false, m).await? else {
            m.skip_file(f.size);
            continue;
        };
        m.begin_file(&f.rel.join("/"));
        put_file(fs, &f.path, &target, m).await?;
        m.end_file();
    }
    Ok(())
}

/// Copy one remote file to `local` through a temporary file.
pub async fn get_file<F: RemoteFs + ?Sized>(fs: &F, remote: &str, local: &Path, mtime: Option<u64>, m: &mut Meter) -> Result<()> {
    let mut src = fs.open_read(remote, 0).await?;
    let part = part_path(local);
    #[cfg(windows)]
    let mut protected = None;
    #[cfg(windows)]
    let mut dst = if fs.node_identity().is_some() {
        let (pending, file) = nexterm_core::node::windows_files::PendingFile::create(local)
            .with_context(|| format!("无法写入 {}", local.display()))?;
        protected = Some(pending);
        tokio::fs::File::from_std(file)
    } else {
        tokio::fs::File::create(&part).await.with_context(|| format!("无法写入 {}", local.display()))?
    };
    #[cfg(not(windows))]
    let mut dst = tokio::fs::File::create(&part).await?;
    let mut buf = vec![0u8; CHUNK];
    let copied: Result<()> = async {
        loop {
            m.checkpoint().await?;
            let n = src.read(&mut buf).await.with_context(|| format!("读取 {} 失败", remote))?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await?;
            m.add(n as u64);
        }
        dst.flush().await?;
        Ok(())
    }
    .await;
    drop(dst);
    let copied = match copied {
        Ok(()) => src.finish().await.with_context(|| format!("读取 {} 失败", remote)),
        Err(e) => Err(e),
    };
    #[cfg(windows)]
    if let Some(pending) = protected {
        copied?;
        m.checkpoint().await?;
        if let Some(warning) = tokio::task::spawn_blocking(move || pending.commit()).await?? {
            m.warn(warning);
        }
        if m.preserve_times { set_local_times(local, mtime, None); }
        return Ok(());
    }
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    if std::fs::metadata(local).is_ok() {
        std::fs::remove_file(local).with_context(|| format!("无法覆盖 {}", local.display()))?;
    }
    std::fs::rename(&part, local).with_context(|| format!("无法写入 {}", local.display()))?;
    if m.preserve_times {
        set_local_times(local, mtime, None);
    }
    Ok(())
}

/// Download a remote file or folder to the local path `local` (folder + name).
pub async fn download<F: RemoteFs + ?Sized>(fs: &F, remote: &str, local: &Path, m: &mut Meter) -> Result<()> {
    let node = fs.node_identity().is_some();
    if node && crate::files::node::is_root(remote) {
        bail!("不能下载整个磁盘，请选择具体目录");
    }
    let Some(top) = fs.stat(remote).await? else {
        bail!("{} 不存在", remote);
    };
    if top.kind != "dir" {
        m.set_total(top.size, 1);
        let Some(target) = resolve_local(local, top.size, top.mtime, false, m).await? else {
            m.skip_file(top.size);
            return Ok(());
        };
        m.begin_file(&split_remote(remote).1);
        get_file(fs, remote, &target, top.mtime, m).await?;
        m.end_file();
        return Ok(());
    }
    let Some(root) = resolve_local(local, 0, None, true, m).await? else {
        m.skip_file(0);
        return Ok(());
    };
    // List everything first for the totals.
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<(RemoteEntry, PathBuf, String)> = Vec::new();
    let mut stack = vec![(remote.to_string(), root.clone(), String::new())];
    let mut total = 0u64;
    while let Some((dir, target, rel)) = stack.pop() {
        m.checkpoint().await?;
        let (_, entries) = fs.list(&dir).await?;
        for e in entries {
            if node && (!matches!(e.kind.as_str(), "file" | "dir") || local_component(&e.name).as_deref() != Some(&e.name)) {
                let reason = match e.kind.as_str() {
                    "link" => "不跟随目录联接或符号链接",
                    "unreadable" => "无法读取条目属性",
                    _ => "Windows 无法处理该名称或类型",
                };
                m.skip_file(0);
                bail!("目录下载不完整，已在写入前停止。跳过 {}（{}）", e.path, reason);
            }
            let Some(local_name) = local_component(&e.name) else { continue };
            let child_rel = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
            if e.kind == "dir" {
                dirs.push(target.join(&local_name));
                stack.push((e.path.clone(), target.join(&local_name), child_rel));
            } else if e.kind == "file" {
                total += e.size;
                files.push((e, target.join(&local_name), child_rel));
            }
        }
    }
    m.set_total(total, files.len() as u32);
    std::fs::create_dir_all(&root).with_context(|| format!("无法创建文件夹 {}", root.display()))?;
    for path in &dirs {
        std::fs::create_dir_all(path).with_context(|| format!("无法创建文件夹 {}", path.display()))?;
    }
    for (e, path, rel) in &files {
        m.checkpoint().await?;
        let Some(target) = resolve_local(path, e.size, e.mtime, false, m).await? else {
            m.skip_file(e.size);
            continue;
        };
        m.begin_file(rel);
        get_file(fs, &e.path, &target, e.mtime, m).await?;
        m.end_file();
    }
    Ok(())
}

/// At most `limit` bytes of a remote file; "TOO_LARGE:<size>" above it (like `sftp::read_limited`).
/// With `head`, a bigger file gives its first `limit` bytes instead.
pub async fn read_limited<F: RemoteFs + ?Sized>(fs: &F, path: &str, limit: u64, head: bool) -> Result<Vec<u8>> {
    let Some(e) = fs.stat(path).await? else {
        bail!("{} 不存在", path);
    };
    if e.kind == "dir" {
        bail!("{} 是文件夹", path);
    }
    if e.size > limit && !head {
        bail!("TOO_LARGE:{}", e.size);
    }
    let mut src = fs.open_range(path, 0, head.then_some(limit)).await?;
    let mut out = Vec::with_capacity(e.size.min(limit) as usize);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = src.read(&mut buf).await.with_context(|| format!("读取 {} 失败", path))?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
        if out.len() as u64 > limit {
            // A file that grew since stat still stops at the limit (the rest is not read).
            drop(src);
            if head {
                out.truncate(limit as usize);
                return Ok(out);
            }
            bail!("TOO_LARGE:{}", out.len());
        }
    }
    src.finish().await?;
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    //! An in-memory [`RemoteFs`] exercising the generic transfers.
    use super::*;
    use crate::files::{entry, normalize, Fut, Reader, Writer};
    use crate::transfer::Policy;
    use futures_util::future::BoxFuture;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    pub struct MemFs {
        /// path -> Some(bytes) for files, None for folders.
        pub items: Arc<Mutex<BTreeMap<String, Option<Vec<u8>>>>>,
    }

    impl MemFs {
        pub fn new() -> Self {
            let fs = Self::default();
            fs.items.lock().unwrap().insert("/".into(), None);
            fs
        }
    }

    struct MemReader(Vec<u8>, usize);
    impl Reader for MemReader {
        fn read<'a>(&'a mut self, buf: &'a mut [u8]) -> Fut<'a, usize> {
            Box::pin(async move {
                let n = (self.0.len() - self.1).min(buf.len());
                buf[..n].copy_from_slice(&self.0[self.1..self.1 + n]);
                self.1 += n;
                Ok(n)
            })
        }
        fn finish(self: Box<Self>) -> Fut<'static, ()> {
            Box::pin(async { Ok(()) })
        }
    }

    struct MemWriter(Arc<Mutex<BTreeMap<String, Option<Vec<u8>>>>>, String, Vec<u8>);
    impl Writer for MemWriter {
        fn write<'a>(&'a mut self, data: &'a [u8]) -> Fut<'a, ()> {
            self.2.extend_from_slice(data);
            Box::pin(async { Ok(()) })
        }
        fn finish(self: Box<Self>) -> Fut<'static, ()> {
            let me = *self;
            me.0.lock().unwrap().insert(me.1, Some(me.2));
            Box::pin(async { Ok(()) })
        }
        fn abort(self: Box<Self>) -> BoxFuture<'static, ()> {
            Box::pin(async {})
        }
    }

    impl RemoteFs for MemFs {
        fn mode(&self) -> &'static str {
            "mem"
        }
        fn home(&self) -> Fut<'_, String> {
            Box::pin(async { Ok("/".to_string()) })
        }
        fn list<'a>(&'a self, path: &'a str) -> Fut<'a, (String, Vec<RemoteEntry>)> {
            Box::pin(async move {
                let dir = normalize(path);
                let items = self.items.lock().unwrap();
                let prefix = if dir == "/" { "/".to_string() } else { format!("{dir}/") };
                let list = items
                    .iter()
                    .filter(|(p, _)| p.starts_with(&prefix) && p.len() > prefix.len() && !p[prefix.len()..].contains('/'))
                    .map(|(p, v)| {
                        let name = &p[prefix.len()..];
                        entry(&dir, name, if v.is_some() { "file" } else { "dir" }, v.as_ref().map_or(0, |b| b.len() as u64), Some(1000))
                    })
                    .collect();
                Ok((dir, list))
            })
        }
        fn stat<'a>(&'a self, path: &'a str) -> Fut<'a, Option<RemoteEntry>> {
            Box::pin(async move {
                let p = normalize(path);
                let items = self.items.lock().unwrap();
                Ok(items.get(&p).map(|v| {
                    let (dir, name) = split_remote(&p);
                    entry(&dir, &name, if v.is_some() { "file" } else { "dir" }, v.as_ref().map_or(0, |b| b.len() as u64), Some(1000))
                }))
            })
        }
        fn mkdir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
            Box::pin(async move {
                self.items.lock().unwrap().insert(normalize(path), None);
                Ok(())
            })
        }
        fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> Fut<'a, ()> {
            Box::pin(async move {
                let mut items = self.items.lock().unwrap();
                let (from, to) = (normalize(from), normalize(to));
                let moved: Vec<_> = items.keys().filter(|k| **k == from || k.starts_with(&format!("{from}/"))).cloned().collect();
                for k in moved {
                    let v = items.remove(&k).unwrap();
                    items.insert(format!("{to}{}", &k[from.len()..]), v);
                }
                Ok(())
            })
        }
        fn remove_file<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
            Box::pin(async move {
                self.items.lock().unwrap().remove(&normalize(path));
                Ok(())
            })
        }
        fn remove_dir<'a>(&'a self, path: &'a str) -> Fut<'a, ()> {
            Box::pin(async move {
                let p = normalize(path);
                let mut items = self.items.lock().unwrap();
                if items.keys().any(|k| k.starts_with(&format!("{p}/"))) {
                    bail!("not empty");
                }
                items.remove(&p);
                Ok(())
            })
        }
        fn open_read<'a>(&'a self, path: &'a str, _offset: u64) -> Fut<'a, Box<dyn Reader>> {
            Box::pin(async move {
                let data = self.items.lock().unwrap().get(&normalize(path)).cloned().flatten().context("no file")?;
                Ok(Box::new(MemReader(data, 0)) as Box<dyn Reader>)
            })
        }
        fn open_write<'a>(&'a self, path: &'a str, _size: u64) -> Fut<'a, Box<dyn Writer>> {
            Box::pin(async move { Ok(Box::new(MemWriter(Arc::clone(&self.items), normalize(path), Vec::new())) as Box<dyn Writer>) })
        }
    }

    fn local_tree(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nexterm-xfer-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src/sub/deeper")).unwrap();
        std::fs::write(dir.join("src/a.txt"), b"alpha").unwrap();
        std::fs::write(dir.join("src/sub/b.bin"), vec![7u8; 300_000]).unwrap();
        std::fs::write(dir.join("src/sub/deeper/c"), b"").unwrap();
        dir
    }

    #[test]
    fn folder_round_trip_and_conflicts() {
        tauri::async_runtime::block_on(async {
            let fs = MemFs::new();
            let dir = local_tree("rt");
            let mut m = Meter::detached(Policy::Overwrite, true);
            upload(&fs, &dir.join("src"), "/up", &mut m).await.unwrap();
            assert_eq!(m.files_done, 3);
            assert_eq!(m.transferred, 300_005);
            {
                let items = fs.items.lock().unwrap();
                assert_eq!(items.get("/up/a.txt").cloned().flatten().unwrap(), b"alpha");
                assert_eq!(items.get("/up/sub/b.bin").cloned().flatten().unwrap().len(), 300_000);
                assert!(items.contains_key("/up/sub/deeper"));
            }

            // Rename policy: the second upload of a file gets "a (1).txt".
            let mut m = Meter::detached(Policy::Rename, false);
            upload(&fs, &dir.join("src/a.txt"), "/up/a.txt", &mut m).await.unwrap();
            assert!(fs.items.lock().unwrap().contains_key("/up/a (1).txt"));
            // Skip policy leaves it alone.
            let mut m = Meter::detached(Policy::Skip, false);
            upload(&fs, &dir.join("src/a.txt"), "/up/a.txt", &mut m).await.unwrap();
            assert_eq!(m.skipped, 1);

            let mut m = Meter::detached(Policy::Overwrite, false);
            download(&fs, "/up", &dir.join("down"), &mut m).await.unwrap();
            assert_eq!(std::fs::read(dir.join("down/a.txt")).unwrap(), b"alpha");
            assert_eq!(std::fs::read(dir.join("down/sub/b.bin")).unwrap().len(), 300_000);
            assert!(dir.join("down/sub/deeper/c").is_file());
            assert!(!part_path(&dir.join("down/a.txt")).exists());

            assert_eq!(read_limited(&fs, "/up/a.txt", 100, false).await.unwrap(), b"alpha");
            assert_eq!(read_limited(&fs, "/up/sub/b.bin", 100, false).await.unwrap_err().to_string(), "TOO_LARGE:300000");
            assert_eq!(read_limited(&fs, "/up/sub/b.bin", 100, true).await.unwrap().len(), 100);

            touch(&fs, "/up/new").await.unwrap();
            assert!(touch(&fs, "/up/new").await.is_err());
            assert!(rename(&fs, "/up/new", "/up/a.txt").await.is_err());
            rename(&fs, "/up/sub", "/up/moved").await.unwrap();
            assert!(fs.items.lock().unwrap().contains_key("/up/moved/deeper/c"));

            remove_tree(&fs, "/up").await.unwrap();
            assert_eq!(fs.items.lock().unwrap().len(), 1);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }
}
