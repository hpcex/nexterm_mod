use super::{jsonl, metadata, sqlite, App, Session};
use std::collections::{hash_map::Entry as Slot, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) type Homes = Vec<(App, PathBuf)>;
type Catalog = HashMap<(App, String), Entry>;

pub(super) fn homes() -> Homes {
    configured_homes(dirs::home_dir(), |key| {
        env::var_os(key)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    })
}

pub(super) fn configured_homes(
    home: Option<PathBuf>,
    var: impl Fn(&str) -> Option<PathBuf>,
) -> Homes {
    let mut homes = Vec::new();
    let default = |path: &str| home.as_ref().map(|h| h.join(path));
    let mut add = |app, path: Option<PathBuf>| {
        if let Some(path) = path {
            homes.push((app, path));
        }
    };
    add(
        App::Claude,
        var("CLAUDE_CONFIG_DIR").or_else(|| default(".claude")),
    );
    add(App::Codex, var("CODEX_HOME").or_else(|| default(".codex")));
    let agy = var("AGY_HOME")
        .or_else(|| var("ANTIGRAVITY_CLI_HOME"))
        .or_else(|| var("ANTIGRAVITY_HOME"));
    if let Some(dir) = agy {
        add(App::Agy, Some(dir.join("antigravity-cli")));
        add(App::Agy, Some(dir));
    } else {
        add(
            App::Agy,
            var("GEMINI_CLI_HOME")
                .map(|h| h.join(".gemini/antigravity-cli"))
                .or_else(|| default(".gemini/antigravity-cli")),
        );
    }
    let data = var("OPENCODE_DATA_DIR")
        .or_else(|| var("OPENCODE_HOME"))
        .or_else(|| var("XDG_DATA_HOME").map(|p| p.join("opencode")))
        .or_else(|| default(".local/share/opencode"));
    // OpenCode resolves a relative DB filename against its data directory.
    // The override grants access to that file alone, never its siblings.
    let store = match var("OPENCODE_DB_PATH") {
        Some(path) if path == Path::new(":memory:") => None,
        Some(path) if path.is_absolute() => Some(path),
        Some(path) => data.map(|root| root.join(path)),
        None => data.map(|root| root.join("opencode.db")),
    };
    add(App::Opencode, store);
    homes
}

#[derive(Clone)]
pub(super) enum Source {
    Transcript(PathBuf),
    OpenCode(PathBuf),
    Summary,
}

impl Source {
    fn path(&self) -> Option<&Path> {
        match self {
            Source::Transcript(path) | Source::OpenCode(path) => Some(path),
            Source::Summary => None,
        }
    }
}

pub(super) struct Entry {
    pub session: Session,
    pub source: Source,
}

// Canonicalize each configured home once, then verify every discovered file,
// including fixed subdirectories which could be junctions. Never join an RPC id.
pub(super) fn inside(root: &Path, path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    path.starts_with(root).then_some(path)
}

fn canonical_home(app: App, path: &Path) -> Option<PathBuf> {
    // OpenCode's root is one database file. Reject a file-level symlink
    // while still allowing a configured data directory to be redirected.
    if app == App::Opencode && !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    path.canonicalize().ok()
}

fn files(root: &Path, dir: &Path, depth: u8, ext: &str, visit: &mut impl FnMut(&Path)) {
    let Some(dir) = inside(root, dir) else { return };
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for item in entries.flatten() {
        let Ok(kind) = item.file_type() else { continue };
        let path = item.path();
        if kind.is_dir() && depth > 0 {
            files(root, &path, depth - 1, ext, visit);
        } else if kind.is_file() && path.extension().is_some_and(|x| x == ext) {
            if let Some(path) = inside(root, &path) {
                visit(&path)
            }
        }
    }
}

#[derive(PartialEq)]
struct Stamp {
    modified: SystemTime,
    len: u64,
    wal: Option<(SystemTime, u64)>,
}

impl Stamp {
    fn read(app: App, path: &Path) -> Option<Self> {
        let stat = fs::metadata(path).ok().filter(|m| m.is_file())?;
        let wal = if app == App::Opencode || path.extension().is_some_and(|x| x == "db") {
            let mut name = path.as_os_str().to_os_string();
            name.push("-wal");
            fs::metadata(name)
                .ok()
                .and_then(|m| Some((m.modified().ok()?, m.len())))
        } else {
            None
        };
        Some(Self {
            modified: stat.modified().ok()?,
            len: stat.len(),
            wal,
        })
    }

    fn millis(&self) -> i64 {
        self.modified
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    }
}

struct Cached {
    stamp: Stamp,
    sessions: Vec<Session>,
    seen: bool,
}

#[derive(Default)]
pub(super) struct Cache {
    files: HashMap<(App, PathBuf), Cached>,
    sources: HashMap<(App, String), Source>,
}

impl Cache {
    // Avoid walking every project/year again for each page. Reject stale
    // locations after a home change, file replacement or junction redirect.
    pub(super) fn lookup(&mut self, homes: &Homes, app: App, id: &str) -> Option<Source> {
        let key = (app, id.to_owned());
        if let Some(source) = self.sources.get(&key) {
            if let Some(path) = source.path() {
                let in_home = homes.iter().any(|(a, home)| {
                    *a == app
                        && canonical_home(app, home).is_some_and(|root| path.starts_with(root))
                });
                if in_home
                    && path.canonicalize().as_deref().ok() == Some(path)
                    && self
                        .files
                        .get(&(app, path.to_owned()))
                        .is_some_and(|file| Stamp::read(app, path).as_ref() == Some(&file.stamp))
                {
                    return Some(source.clone());
                }
            }
        }
        self.scan(homes, Some(app)).remove(&key).map(|e| e.source)
    }

    fn load(
        &mut self,
        app: App,
        path: &Path,
        read: impl FnOnce(&Stamp) -> Option<Vec<Session>>,
    ) -> &[Session] {
        let Some(stamp) = Stamp::read(app, path) else {
            return &[];
        };
        let slot = self.files.entry((app, path.to_owned()));
        let cached = match slot {
            Slot::Occupied(mut e) if e.get().stamp == stamp => {
                e.get_mut().seen = true;
                e.into_mut()
            }
            slot => {
                let Some(sessions) = read(&stamp) else {
                    return &[];
                };
                slot.insert_entry(Cached {
                    stamp,
                    sessions,
                    seen: true,
                })
                .into_mut()
            }
        };
        &cached.sessions
    }

    pub(super) fn scan(&mut self, homes: &Homes, only: Option<App>) -> Catalog {
        let mut entries = Catalog::new();
        for (app, path) in homes {
            if only.is_some_and(|a| a != *app) {
                continue;
            }
            let Some(root) = canonical_home(*app, path) else {
                continue;
            };
            match app {
                App::Opencode => {
                    for s in self.load(*app, &root, |_| sqlite::sessions(&root, *app).ok()) {
                        entries.insert(
                            (*app, s.id.clone()),
                            Entry {
                                session: s.clone(),
                                source: Source::OpenCode(root.clone()),
                            },
                        );
                    }
                }
                App::Agy => {
                    self.agy(&root, &mut entries);
                }
                App::Claude | App::Codex => {
                    let mut add = |path: &Path| self.transcript(*app, path, &mut entries);
                    if *app == App::Claude {
                        files(&root, &root.join("projects"), 3, "jsonl", &mut add);
                    } else {
                        for dir in ["sessions", "archived_sessions"] {
                            files(&root, &root.join(dir), 3, "jsonl", &mut add);
                        }
                        if let Some(index) = inside(&root, &root.join("session_index.jsonl")) {
                            // The append-only index can outlive a deleted rollout.
                            for row in self.load(*app, &index, |_| metadata::codex_index(&index)) {
                                if let Some(entry) = entries.get_mut(&(*app, row.id.clone())) {
                                    entry.session.overlay(row);
                                }
                            }
                        }
                    }
                }
            }
        }
        self.files.retain(|(app, _), cached| {
            only.is_some_and(|a| a != *app) || std::mem::take(&mut cached.seen)
        });
        self.sources
            .retain(|(app, _), _| only.is_some_and(|a| a != *app));
        for (key, entry) in &mut entries {
            self.sources.insert(key.clone(), entry.source.clone());
            if entry.session.title.is_empty() {
                entry.session.title.clone_from(&entry.session.id);
            }
        }
        entries
    }

    fn transcript(&mut self, app: App, path: &Path, entries: &mut Catalog) {
        let Some(s) = self
            .load(app, path, |stamp| {
                let mut s = Session::from_path(app, path)?;
                jsonl::sample(path, |v| s.observe(&v)).ok()?;
                if s.updated == 0 {
                    s.updated = stamp.millis();
                }
                Some(vec![s])
            })
            .first()
        else {
            return;
        };
        let key = (app, s.id.clone());
        if entries
            .get(&key)
            .is_some_and(|old| old.session.updated >= s.updated)
        {
            return;
        }
        entries.insert(
            key,
            Entry {
                session: s.clone(),
                source: Source::Transcript(path.to_owned()),
            },
        );
    }

    fn agy(&mut self, root: &Path, entries: &mut Catalog) {
        let app = App::Agy;
        if let Some(brain) = inside(root, &root.join("brain")) {
            for dir in fs::read_dir(brain).into_iter().flatten().flatten() {
                let path = dir.path().join(".system_generated/logs/transcript.jsonl");
                if let Some(path) = inside(root, &path) {
                    self.transcript(app, &path, entries);
                }
            }
        }
        let mut merge = |path: &Path| {
            for row in self.load(app, path, |_| {
                if path.extension().is_some_and(|e| e == "db") {
                    sqlite::sessions(path, app).ok()
                } else {
                    metadata::agy_cache(path)
                }
            }) {
                entries
                    .entry((app, row.id.clone()))
                    .and_modify(|e| e.session.overlay(row))
                    .or_insert_with(|| Entry {
                        session: row.clone(),
                        source: Source::Summary,
                    });
            }
        };
        for dir in ["metadata", "conversations/metadata"] {
            files(root, &root.join(dir), 1, "json", &mut merge);
        }
        for name in [
            "metadata.json",
            "metadata_cache.json",
            "cache/conversation_metadata.json",
            "conversation_summaries.json",
            "conversations/metadata.json",
            "conversations/conversation_summaries.db",
            "metadata/conversation_summaries.db",
            "conversation_summaries.db",
        ] {
            if let Some(path) = inside(root, &root.join(name)) {
                merge(&path)
            }
        }
    }
}
