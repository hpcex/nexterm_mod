//! Read-only previews are tied to one pane and one live SFTP session. The UI may
//! select rows and directions, never supply destination paths to the queue.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Context, Result};
use regex::RegexSet;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::AsyncWriteExt;

use crate::sftp::{copy_stream, no_such_file};
use crate::transfer::{join_remote, split_remote, Meter, TransferInfo, TransferOptions, TransferRequest};
use crate::AppContext;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Both,
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    File,
    Dir,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
struct Entry {
    kind: Kind,
    size: u64,
    mtime: Option<u64>,
    #[serde(skip)]
    modified: Option<SystemTime>,
    #[serde(skip)]
    permissions: Option<u32>,
}

fn local_entry(meta: &std::fs::Metadata) -> Entry {
    #[cfg(windows)]
    let link = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT includes junctions
    };
    #[cfg(not(windows))]
    let link = meta.is_symlink();
    let kind = if link {
        Kind::Other
    } else if meta.is_dir() {
        Kind::Dir
    } else if meta.is_file() {
        Kind::File
    } else {
        Kind::Other
    };
    let modified = meta.modified().ok();
    Entry {
        kind,
        size: meta.len(),
        mtime: modified.and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()),
        modified,
        permissions: None,
    }
}

fn remote_entry(meta: &FileAttributes) -> Entry {
    let ty = meta.file_type();
    let kind = if ty.is_dir() {
        Kind::Dir
    } else if ty.is_file() && meta.size.is_some() {
        Kind::File
    } else {
        Kind::Other
    };
    Entry {
        kind,
        size: meta.size.unwrap_or(0),
        mtime: meta.mtime.map(u64::from),
        modified: None,
        permissions: meta.permissions,
    }
}

#[derive(Clone, Serialize)]
struct Row {
    path: String,
    local: Option<Entry>,
    remote: Option<Entry>,
    blocked: Option<&'static str>,
}

#[derive(Default, Clone, Serialize)]
pub(crate) struct Preview {
    rows: Vec<Row>,
    unchanged: usize,
    ignored: usize,
}

struct Roots {
    local: PathBuf,
    remote: String,
    mode: Mode,
    session: Weak<SftpSession>,
}

struct Pending {
    token: String,
    plan: Option<(Arc<Roots>, Vec<Row>)>,
}

fn pending() -> MutexGuard<'static, HashMap<String, Pending>> {
    static PLANS: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    PLANS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn forget(instance_id: &str) {
    pending().remove(instance_id);
}

#[tauri::command]
pub(crate) fn sftp_sync_discard(instance_id: String, token: String) {
    let mut plans = pending();
    if plans.get(&instance_id).is_some_and(|p| p.token == token) {
        plans.remove(&instance_id);
    }
}

async fn session(ctx: &AppContext, id: &str) -> Result<Arc<SftpSession>> {
    ensure!(!ctx.files.ssh(id).is_some_and(|(_, scp)| scp), "sync.session");
    let link = ctx.ssh_link(id).context("sync.session")?;
    crate::sftp::session(id, &link).await.context("sync.session")
}

// Glob syntax only. Match a basename anywhere or a path relative to the roots.
// Directory matches prune both sides before descending.
fn ignores(rules: &str) -> Result<RegexSet> {
    let patterns = rules.lines().map(str::trim).filter(|s| !s.is_empty()).map(|s| {
        let s = s.trim_end_matches('/');
        let mut re = String::from(if s.contains('/') { "^" } else { "(?:^|/)" });
        let mut chars = s.trim_start_matches('/').chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '*' if chars.next_if_eq(&'*').is_some() => {
                    re.push_str(if chars.next_if_eq(&'/').is_some() { "(?:.*/)?" } else { ".*" });
                }
                '*' => re.push_str("[^/]*"),
                '?' => re.push_str("[^/]"),
                _ => re.push_str(&regex::escape(&c.to_string())),
            }
        }
        re.push('$');
        re
    });
    RegexSet::new(patterns).context("sync.pattern")
}

fn local_stat(path: &Path) -> Result<Option<Entry>> {
    match path.symlink_metadata() {
        Ok(meta) => Ok(Some(local_entry(&meta))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| path.display().to_string()),
    }
}

async fn remote_stat(s: &SftpSession, path: &str) -> Result<Option<Entry>> {
    match s.symlink_metadata(path).await {
        Ok(meta) => Ok(Some(remote_entry(&meta))),
        Err(e) if no_such_file(&e) => Ok(None),
        Err(e) => Err(e).with_context(|| path.to_string()),
    }
}

fn local_root(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute() && !path.components().any(|p| p == Component::ParentDir),
        "sync.root"
    );
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if dir.is_absolute() {
            ensure!(
                local_stat(dir)?.is_some_and(|e| e.kind == Kind::Dir),
                "sync.root: {}",
                dir.display()
            );
        }
    }
    Ok(())
}

async fn remote_dir(s: &SftpSession, dir: &str) -> Result<()> {
    ensure!(
        remote_stat(s, dir).await?.is_some_and(|e| e.kind == Kind::Dir) && s.canonicalize(dir).await? == dir,
        "sync.root: {dir}"
    );
    Ok(())
}

fn valid_path(path: &str) -> bool {
    path.split('/').all(crate::zmodem::valid_receive_name)
}

type Listing = BTreeMap<String, (Option<Entry>, Option<Entry>)>;

fn local_listing(dir: &Path) -> Result<Listing> {
    let mut pairs = Listing::new();
    for item in std::fs::read_dir(dir)? {
        let item = item?;
        let name = item.file_name().into_string().map_err(|_| anyhow::anyhow!("sync.encoding"))?;
        let meta = item.path().symlink_metadata()?;
        pairs.insert(name, (Some(local_entry(&meta)), None));
    }
    Ok(pairs)
}

struct Folder {
    path: String,
    local: Option<Entry>,
    remote: Option<Entry>,
}

impl Preview {
    fn compare(&mut self, folder: Folder, pairs: Listing, mode: Mode, ignore: &RegexSet, stack: &mut Vec<Folder>) {
        // Queue only leaves. Parent directories are created by selected children,
        // so skipping an entire subtree never creates its parents.
        if pairs.is_empty() && !folder.path.is_empty() && (folder.local.is_none() || folder.remote.is_none()) {
            self.rows.push(Row {
                path: folder.path,
                local: folder.local,
                remote: folder.remote,
                blocked: None,
            });
            return;
        }
        let mut names = HashSet::new();
        let mut collisions = HashSet::new();
        for name in pairs.keys() {
            let key = name.to_uppercase();
            if !names.insert(key.clone()) {
                collisions.insert(key);
            }
        }
        for (name, (local, remote)) in pairs {
            let path = join_remote(&folder.path, &name);
            if ignore.is_match(&path) {
                self.ignored += 1;
                continue;
            }
            if (mode == Mode::Upload && local.is_none()) || (mode == Mode::Download && remote.is_none()) {
                continue;
            }
            // A second preview may run while a transfer is writing, or after
            // a disconnect left a staged file or recovery backup behind.
            let blocked = if name.starts_with(".nexterm-sync-") {
                Some("staged")
            } else if !crate::zmodem::valid_receive_name(&name) || name.contains('\u{fffd}') {
                Some("name")
            } else if collisions.contains(&name.to_uppercase()) {
                Some("collision")
            } else if [local, remote].into_iter().flatten().any(|e| e.kind == Kind::Other) {
                Some("special")
            } else if matches!((local, remote), (Some(a), Some(b)) if a.kind != b.kind) {
                Some("type")
            } else if local.or(remote).is_some_and(|e| e.kind == Kind::Dir) {
                stack.push(Folder { path, local, remote });
                continue;
            } else if matches!((local, remote), (Some(a), Some(b)) if a.mtime.is_some() && a.mtime == b.mtime && a.size == b.size)
            {
                self.unchanged += 1;
                continue;
            } else {
                None
            };
            self.rows.push(Row {
                path,
                local,
                remote,
                blocked,
            });
        }
    }
}

async fn scan(s: &SftpSession, roots: &Roots, ignore: &RegexSet, active: impl Fn() -> bool) -> Result<Preview> {
    local_root(&roots.local)?;
    ensure!(
        roots.remote.starts_with('/')
            && !roots.remote.contains(['\\', '\0'])
            && !roots.remote.split('/').any(|p| matches!(p, "." | "..")),
        "sync.root"
    );
    let mut preview = Preview::default();
    let mut stack = vec![Folder {
        path: String::new(),
        local: None,
        remote: None,
    }];
    while let Some(folder) = stack.pop() {
        ensure!(active(), "sync.expired");
        let mut pairs = if folder.path.is_empty() || folder.local.is_some() {
            let dir = roots.local.join(&folder.path);
            tokio::task::spawn_blocking(move || {
                local_root(&dir)?;
                local_listing(&dir).with_context(|| dir.display().to_string())
            })
            .await??
        } else {
            Listing::new()
        };
        if folder.path.is_empty() || folder.remote.is_some() {
            let dir = if folder.path.is_empty() {
                roots.remote.clone()
            } else {
                join_remote(&roots.remote, &folder.path)
            };
            remote_dir(s, &dir).await?;
            for file in s.read_dir(dir.as_str()).await.with_context(|| dir.clone())? {
                let name = file.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let slot = &mut pairs.entry(name).or_default().1;
                ensure!(slot.is_none(), "sync.encoding");
                *slot = Some(remote_entry(&file.metadata()));
            }
        }
        preview.compare(folder, pairs, roots.mode, ignore, &mut stack);
    }
    preview.rows.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(preview)
}

#[tauri::command]
pub(crate) async fn sftp_sync_scan(
    ctx: State<'_, AppContext>,
    instance_id: String,
    token: String,
    local_root: String,
    remote_root: String,
    mode: Mode,
    ignore: String,
) -> Result<Preview, String> {
    pending().insert(
        instance_id.clone(),
        Pending {
            token: token.clone(),
            plan: None,
        },
    );
    let result: Result<Preview> = async {
        let s = session(&ctx, &instance_id).await?;
        let roots = Arc::new(Roots {
            local: local_root.into(),
            remote: if remote_root == "/" {
                remote_root
            } else {
                remote_root.trim_end_matches('/').to_owned()
            },
            mode,
            session: Arc::downgrade(&s),
        });
        let preview = scan(&s, &roots, &ignores(&ignore)?, || {
            pending().get(&instance_id).is_some_and(|p| p.token == token)
        })
        .await?;
        let mut plans = pending();
        let p = plans
            .get_mut(&instance_id)
            .filter(|p| p.token == token)
            .context("sync.expired")?;
        p.plan = Some((roots, preview.rows.clone()));
        Ok(preview)
    }
    .await;
    result.map_err(|e| {
        sftp_sync_discard(instance_id, token);
        format!("{e:#}")
    })
}

#[derive(Deserialize)]
pub(crate) struct Choice {
    index: usize,
    direction: Mode,
}

pub(crate) struct Item {
    roots: Arc<Roots>,
    row: Row,
}

fn selected_jobs(id: &str, roots: Arc<Roots>, rows: Vec<Row>, choices: Vec<Choice>) -> Result<Vec<(TransferRequest, Arc<Item>)>> {
    let mut used = HashSet::new();
    choices
        .into_iter()
        .map(|choice| {
            let row = rows.get(choice.index).context("sync.expired")?;
            ensure!(
                used.insert(choice.index) && row.blocked.is_none() && valid_path(&row.path),
                "sync.expired"
            );
            let upload = choice.direction == Mode::Upload;
            ensure!(
                choice.direction != Mode::Both && (roots.mode == Mode::Both || roots.mode == choice.direction),
                "sync.expired"
            );
            let src = if upload { row.local } else { row.remote }.context("sync.expired")?;
            let req = TransferRequest {
                instance_id: id.to_owned(),
                direction: if upload { "upload" } else { "download" }.into(),
                local_path: roots
                    .local
                    .join(row.path.split('/').collect::<PathBuf>())
                    .to_string_lossy()
                    .into_owned(),
                remote_path: join_remote(&roots.remote, &row.path),
                is_dir: src.kind == Kind::Dir,
                options: TransferOptions {
                    protocol: "sftp".into(),
                    preserve_times: true,
                    conflict: "skip".into(),
                    cleanup: None,
                },
            };
            Ok((
                req,
                Arc::new(Item {
                    roots: roots.clone(),
                    row: row.clone(),
                }),
            ))
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn sftp_sync_apply(
    instance_id: String,
    token: String,
    choices: Vec<Choice>,
) -> Result<Vec<TransferInfo>, String> {
    let (roots, rows) = {
        let mut plans = pending();
        plans
            .get_mut(&instance_id)
            .filter(|p| p.token == token)
            .and_then(|p| p.plan.take())
            .ok_or("sync.expired")?
    };
    let jobs = selected_jobs(&instance_id, roots, rows, choices).map_err(|e| e.to_string())?;
    Ok(crate::transfer_hub()?.enqueue_jobs(jobs.into_iter().map(|(req, item)| (req, Some(item)))))
}

impl Item {
    pub(crate) fn relative_path(&self) -> &str {
        &self.row.path
    }

    /// Only directories below the chosen roots can be created. A sibling job
    /// may win the mkdir race, so always inspect the resulting directory.
    async fn check(&self, s: &SftpSession, req: &TransferRequest, create: bool, m: &Meter) -> Result<()> {
        let mut local = self.roots.local.clone();
        let mut remote = self.roots.remote.clone();
        local_root(&local)?;
        remote_dir(s, &remote).await?;
        let mut parts = self.row.path.split('/').peekable();
        while let Some(name) = parts.next() {
            if parts.peek().is_none() {
                break;
            }
            local.push(name);
            remote = join_remote(&remote, name);
            ensure!(!m.ctl.is_cancelled(), crate::transfer::Cancelled);
            if create && req.direction == "download" && local_stat(&local)?.is_none() {
                if let Err(e) = std::fs::create_dir(&local) {
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(e.into());
                    }
                }
            }
            ensure!(local_stat(&local)?.is_some_and(|e| e.kind == Kind::Dir), "sync.changed");
            if create && req.direction == "upload" && remote_stat(s, &remote).await?.is_none() {
                if let Err(e) = s.create_dir(remote.as_str()).await {
                    if remote_stat(s, &remote).await?.is_none() {
                        return Err(e.into());
                    }
                }
            }
            remote_dir(s, &remote).await?;
        }
        ensure!(remote_stat(s, &req.remote_path).await? == self.row.remote, "sync.changed");
        ensure!(local_stat(Path::new(&req.local_path))? == self.row.local, "sync.changed");
        ensure!(!m.ctl.is_cancelled(), crate::transfer::Cancelled);
        Ok(())
    }

    pub(crate) async fn execute(&self, ctx: &AppContext, req: &TransferRequest, m: &mut Meter) -> Result<()> {
        let s = session(ctx, &req.instance_id).await?;
        ensure!(Weak::ptr_eq(&self.roots.session, &Arc::downgrade(&s)), "sync.expired");
        self.transfer(&s, req, m).await
    }

    async fn transfer(&self, s: &SftpSession, req: &TransferRequest, m: &mut Meter) -> Result<()> {
        m.checkpoint().await?;
        let upload = req.direction == "upload";
        let source = if upload { self.row.local } else { self.row.remote }.context("sync.changed")?;
        m.set_total(if req.is_dir { 0 } else { source.size }, 1);
        m.begin_file(&self.row.path);
        self.check(s, req, true, m).await?;
        if req.is_dir {
            if upload {
                s.create_dir(req.remote_path.as_str()).await?;
            } else {
                std::fs::create_dir(&req.local_path)?;
            }
        } else if upload {
            self.upload(s, req, source, m).await?;
        } else {
            self.download(s, req, source, m).await?;
        }
        m.end_file();
        Ok(())
    }

    async fn download(&self, s: &SftpSession, req: &TransferRequest, source: Entry, m: &mut Meter) -> Result<()> {
        let local = Path::new(&req.local_path);
        let mut src = s.open(req.remote_path.as_str()).await?;
        let temp = tempfile::Builder::new()
            .prefix(".nexterm-sync-")
            .tempfile_in(local.parent().context("sync.root")?)?;
        let mut dst = tokio::fs::File::from_std(temp.reopen()?);
        copy_stream(&mut src, &mut dst, m).await?;
        dst.flush().await?;
        drop(dst);
        ensure!(m.transferred == source.size, "sync.changed");
        if let Some(secs) = source.mtime {
            temp.as_file()
                .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(secs))?;
        }
        m.checkpoint().await?;
        self.check(s, req, false, m).await?;
        if self.row.local.is_some() {
            temp.persist(local)?;
        } else {
            temp.persist_noclobber(local)?;
        }
        Ok(())
    }

    async fn upload(&self, s: &SftpSession, req: &TransferRequest, source: Entry, m: &mut Meter) -> Result<()> {
        let mut src = tokio::fs::File::open(&req.local_path).await?;
        let remote = req.remote_path.as_str();
        let (dir, _) = split_remote(remote);
        let temp = join_remote(&dir, &format!(".nexterm-sync-{}", uuid::Uuid::new_v4()));
        let mut dst = s
            .open_with_flags_and_attributes(
                temp.as_str(),
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                FileAttributes {
                    permissions: Some(0o600),
                    ..FileAttributes::empty()
                },
            )
            .await?;
        let result: Result<()> = async {
            copy_stream(&mut src, &mut dst, m).await?;
            dst.flush().await?;
            ensure!(m.transferred == source.size, "sync.changed");
            let mtime = source.mtime.and_then(|t| u32::try_from(t).ok());
            let permissions = self.row.remote.and_then(|e| e.permissions).map(|p| p & 0o777);
            if mtime.is_some() || permissions.is_some() {
                dst.set_metadata(FileAttributes {
                    mtime,
                    atime: mtime,
                    permissions,
                    ..FileAttributes::empty()
                })
                .await?;
            }
            dst.shutdown().await?;
            m.checkpoint().await?;
            self.check(s, req, false, m).await?;
            publish(s, &temp, remote, self.row.remote).await
        }
        .await;
        drop(dst);
        if result.is_err() && remote_dir(s, &dir).await.is_ok() {
            let _ = s.remove_file(temp).await;
        }
        result
    }
}

async fn publish(s: &SftpSession, temp: &str, target: &str, expected: Option<Entry>) -> Result<()> {
    if expected.is_none() {
        // SFTP v3 RENAME must fail if the new name already exists.
        s.rename(temp, target).await?;
        return Ok(());
    }
    // v3 cannot atomically replace an existing file. Check the moved file
    // again so a concurrent edit cannot silently disappear with the backup.
    let backup = format!("{temp}.bak");
    s.rename(target, backup.as_str())
        .await
        .with_context(|| format!("sync.backup: {backup}"))?;
    let result: Result<()> = async {
        ensure!(remote_stat(s, &backup).await? == expected, "sync.changed");
        s.rename(temp, target).await?;
        Ok(())
    }
    .await;
    if let Err(e) = result {
        if s.rename(backup.as_str(), target).await.is_err() {
            bail!("sync.backup: {backup}: {e}");
        }
        return Err(e);
    }
    s.remove_file(backup.as_str())
        .await
        .with_context(|| format!("sync.backup: {backup}"))
}
