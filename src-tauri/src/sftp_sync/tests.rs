use super::*;
use crate::transfer::Policy;
use russh_sftp::protocol::{Attrs, Data, File, Handle, Name, Status, StatusCode};
use std::fs;

#[test]
fn ignore_rules_match_segments_and_relative_paths() {
    let rules = ignores(".git/\n*.tmp\nbuild/*/x?.txt\n**/cache/**\n/a\nlogs/[test].txt").unwrap();
    for matched in [
        ".git",
        "dir/.git",
        "d/a.tmp",
        "build/a/xy.txt",
        "cache/b",
        "a/cache/b/c",
        "a",
        "logs/[test].txt",
    ] {
        assert!(rules.is_match(matched), "{matched}");
    }
    for kept in ["a/.gitignore", "x.tmp2", "build/a/b/x1.txt", "dir/a", "logs/t.txt"] {
        assert!(!rules.is_match(kept), "{kept}");
    }
}

#[test]
fn rejects_traversal_drive_names_and_streams() {
    for path in [
        "", "/a", "a/", "a//b", "a/./b", "../x", "a/../b", r"x\y", "c:x", "x:y", "nul.txt", "lpt1", "a. ", "dir/x.",
    ] {
        assert!(!valid_path(path), "{path}");
    }
    assert!(valid_path(".hidden/目录/my file"));
    assert!(local_root(Path::new("../")).is_err());
}

fn attr(mode: u32, size: u64) -> FileAttributes {
    FileAttributes {
        permissions: Some(mode),
        size: Some(size),
        mtime: Some(100),
        atime: Some(100),
        ..FileAttributes::empty()
    }
}

fn roots(path: &Path, mode: Mode) -> Arc<Roots> {
    Arc::new(Roots {
        local: path.to_path_buf(),
        remote: "/data".into(),
        mode,
        session: Weak::new(),
    })
}

#[test]
fn one_way_diff_and_invalid_choices() {
    let f = Some(remote_entry(&attr(0o100644, 2)));
    let dir = Some(remote_entry(&attr(0o40755, 0)));
    let mut newer = f.unwrap();
    newer.mtime = Some(101);
    let mut unknown = newer;
    unknown.mtime = None;
    let mut p = Preview::default();
    let mut stack = vec![];
    p.compare(
        Folder {
            path: String::new(),
            local: None,
            remote: None,
        },
        Listing::from([
            ("same".into(), (f, f)),
            (".nexterm-sync-a.bak".into(), (f, None)),
            ("unknown".into(), (Some(unknown), Some(unknown))),
            ("changed".into(), (Some(newer), f)),
            ("local".into(), (f, None)),
            ("remote".into(), (None, f)),
            ("mixed".into(), (f, dir)),
            ("Case".into(), (dir, None)),
            ("case".into(), (None, dir)),
        ]),
        Mode::Upload,
        &ignores("").unwrap(),
        &mut stack,
    );
    assert_eq!(p.unchanged, 1);
    assert_eq!(p.rows.remove(0).blocked, Some("staged"));
    assert_eq!(p.rows.len(), 5);
    assert!(stack.is_empty());
    assert_eq!(p.rows[0].blocked, Some("collision"));
    assert_eq!(p.rows[3].blocked, Some("type"));
    let root = roots(Path::new("local"), Mode::Upload);
    let choose = |i, direction| Choice { index: i, direction };
    let select = |choices| selected_jobs("p", root.clone(), p.rows.clone(), choices);
    assert!(select(vec![choose(0, Mode::Upload)]).is_err());
    assert!(select(vec![choose(1, Mode::Download)]).is_err());
    assert!(select(vec![choose(2, Mode::Upload), choose(2, Mode::Upload)]).is_err());
    assert!(select(vec![choose(44, Mode::Upload)]).is_err());
    let jobs = select(vec![choose(1, Mode::Upload), choose(2, Mode::Upload)]).unwrap();
    assert_eq!(jobs[0].0.remote_path, "/data/changed");
    assert_eq!(jobs[1].0.remote_path, "/data/local");
    assert_eq!(jobs[1].0.options.protocol, "sftp");
}

// No network, account or daemon. This read-only in-memory peer rejects all writes
// and has no implementation of stat (following links) or readlink.
struct ReadOnlyPeer {
    listed: HashSet<String>,
}

impl russh_sftp::server::Handler for ReadOnlyPeer {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        let attrs = match path.as_str() {
            "/data" | "/data/sub" => attr(0o40755, 0),
            "/data/sub/file" | "/data/conflict" => attr(0o100644, 5),
            _ => return Err(StatusCode::NoSuchFile),
        };
        Ok(Attrs { id, attrs })
    }
    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, StatusCode> {
        Ok(Name {
            id,
            files: vec![File::new(path, FileAttributes::empty())],
        })
    }
    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
        self.listed.remove(&path);
        Ok(Handle { id, handle: path })
    }
    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, StatusCode> {
        if !self.listed.insert(handle.clone()) {
            return Err(StatusCode::Eof);
        }
        let files = match handle.as_str() {
            "/data" => vec![
                File::new("sub", attr(0o40755, 0)),
                File::new("conflict", attr(0o100644, 5)),
                File::new("loop", attr(0o120777, 0)),
                File::new("ignored", attr(0o40755, 0)),
                File::new("../bad", attr(0o40755, 0)),
            ],
            "/data/sub" => vec![File::new("file", attr(0o100644, 5))],
            _ => return Err(StatusCode::PermissionDenied),
        };
        Ok(Name { id, files })
    }
    async fn open(&mut self, id: u32, filename: String, flags: OpenFlags, _: FileAttributes) -> Result<Handle, StatusCode> {
        if flags.bits() != OpenFlags::READ.bits() {
            return Err(StatusCode::PermissionDenied);
        }
        Ok(Handle { id, handle: filename })
    }
    async fn read(&mut self, id: u32, _: String, offset: u64, _: u32) -> Result<Data, StatusCode> {
        if offset != 0 {
            return Err(StatusCode::Eof);
        }
        Ok(Data {
            id,
            data: b"hello".to_vec(),
        })
    }
    async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }
}

async fn peer() -> SftpSession {
    let (client, server) = tokio::io::duplex(64 * 1024);
    russh_sftp::server::run(server, ReadOnlyPeer { listed: HashSet::new() }).await;
    SftpSession::new(client).await.unwrap()
}

#[tokio::test]
async fn read_only_preview_and_guarded_download() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let root = roots(dir, Mode::Both);
    let s = peer().await;
    let rules = ignores("ignored\n*.tmp").unwrap();
    fs::create_dir(dir.join("empty")).unwrap();
    fs::write(dir.join("conflict"), b"keep").unwrap();
    fs::write(dir.join("a.tmp"), b"ignored").unwrap();
    let preview = scan(&s, &root, &rules, || true).await.unwrap();
    assert!(!dir.join("sub").exists());
    assert_eq!(fs::read(dir.join("conflict")).unwrap(), b"keep");
    assert_eq!(preview.ignored, 2);
    assert_eq!(preview.rows.len(), 5);
    assert_eq!(preview.rows[0].blocked, Some("name"));
    assert_eq!(preview.rows[3].blocked, Some("special"));
    assert_eq!(preview.rows[4].path, "sub/file");
    let jobs = selected_jobs(
        "p",
        root.clone(),
        preview.rows,
        vec![
            Choice {
                index: 2,
                direction: Mode::Upload,
            },
            Choice {
                index: 4,
                direction: Mode::Download,
            },
            Choice {
                index: 1,
                direction: Mode::Download,
            },
        ],
    )
    .unwrap();
    assert!(jobs[0].0.is_dir);
    let mut m = Meter::detached(Policy::Skip, true);
    let (req, item) = &jobs[1];
    item.transfer(&s, req, &mut m).await.unwrap();
    assert_eq!((m.transferred, m.files_done), (5, 1));
    assert_eq!(fs::read(dir.join("sub/file")).unwrap(), b"hello");
    let after = scan(&s, &root, &rules, || true).await.unwrap();
    assert_eq!(after.unchanged, 1);
    // A retry cannot silently reuse a "missing target" decision.
    assert!(item.transfer(&s, req, &mut m).await.is_err());
    let (req, item) = &jobs[2];
    fs::write(dir.join("conflict"), b"changed after preview").unwrap();
    assert!(item.transfer(&s, req, &mut m).await.is_err());
    assert_eq!(fs::read(dir.join("conflict")).unwrap(), b"changed after preview");
    assert!(scan(&s, &root, &rules, || false).await.is_err());
}

#[tokio::test]
async fn one_way_download_replaces_only_selected_conflict() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let s = peer().await;
    let root = roots(dir, Mode::Download);
    fs::write(dir.join("conflict"), b"old").unwrap();
    fs::write(dir.join("local"), b"untouched").unwrap();
    let p = scan(&s, &root, &ignores("ignored").unwrap(), || true).await.unwrap();
    assert!(p.rows.iter().all(|r| r.path != "local"));
    let index = p.rows.iter().position(|r| r.path == "conflict").unwrap();
    let (req, item) = selected_jobs(
        "p",
        root,
        p.rows,
        vec![Choice {
            index,
            direction: Mode::Download,
        }],
    )
    .unwrap()
    .pop()
    .unwrap();
    item.transfer(&s, &req, &mut Meter::detached(Policy::Skip, true))
        .await
        .unwrap();
    assert_eq!(fs::read(dir.join("conflict")).unwrap(), b"hello");
    assert_eq!(fs::read(dir.join("local")).unwrap(), b"untouched");
    assert!(!dir.join("sub").exists());
}

// Simulate only the name changes around a failed replacement. The peer has
// no open/write support and never receives file data.
struct RenamePeer {
    moves: Arc<Mutex<Vec<(String, String)>>>,
    fail_restore: bool,
}

impl russh_sftp::server::Handler for RenamePeer {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }
    async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, StatusCode> {
        Ok(Attrs {
            id,
            attrs: attr(0o100644, 5),
        })
    }
    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, StatusCode> {
        self.moves.lock().unwrap().push((from.clone(), to));
        if from == "/temp" || (from == "/temp.bak" && self.fail_restore) {
            return Err(StatusCode::Failure);
        }
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }
}

#[tokio::test]
async fn failed_publication_restores_or_reports_backup_and_detects_races() {
    for (size, fail_restore) in [(5, false), (5, true), (4, false)] {
        let (client, server) = tokio::io::duplex(16 * 1024);
        let moves = Arc::new(Mutex::new(Vec::new()));
        russh_sftp::server::run(
            server,
            RenamePeer {
                moves: moves.clone(),
                fail_restore,
            },
        )
        .await;
        let s = SftpSession::new(client).await.unwrap();
        let expected = remote_entry(&attr(0o100644, size));
        let err = publish(&s, "/temp", "/original", Some(expected))
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(err.contains("sync.backup: /temp.bak"), fail_restore);
        assert_eq!(err.contains("sync.changed"), size != 5);
        let moves = moves.lock().unwrap();
        assert_eq!(moves[0], ("/original".into(), "/temp.bak".into()));
        assert_eq!(moves.last().unwrap(), &("/temp.bak".into(), "/original".into()));
        assert_eq!(moves.len(), if size == 5 { 3 } else { 2 });
    }
}

#[tokio::test]
async fn expired_or_discarded_preview_cannot_be_submitted() {
    let id = "sync-test-expiry".to_string();
    pending().insert(
        id.clone(),
        Pending {
            token: "next".into(),
            plan: Some((roots(Path::new("x"), Mode::Both), vec![])),
        },
    );
    sftp_sync_discard(id.clone(), "old".into());
    assert!(sftp_sync_apply(id.clone(), "old".into(), vec![]).await.is_err());
    assert!(pending().get(&id).unwrap().plan.is_some());
    sftp_sync_discard(id.clone(), "next".into());
    assert!(sftp_sync_apply(id, "next".into(), vec![]).await.is_err());
}
