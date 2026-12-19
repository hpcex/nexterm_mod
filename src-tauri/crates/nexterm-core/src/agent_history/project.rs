//! Resolve on the machine that owns the history. Never run git, follow a
//! gitdir pointer or change the recorded working directory used for resume.
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path};

#[derive(Default)]
pub(super) struct Projects(HashMap<String, Option<Project>>);

struct Project {
    root: String,
    worktree: Option<String>,
}

impl Projects {
    fn get(&mut self, cwd: &str) -> Option<&Project> {
        self.0
            .entry(cwd.into())
            .or_insert_with(|| discover(cwd))
            .as_ref()
    }

    pub(super) fn root(&mut self, cwd: &str) -> Option<&str> {
        self.get(cwd).map(|p| p.root.as_str())
    }

    pub(super) fn annotate(&mut self, cwd: &str, row: &mut Value) {
        if let Some(project) = self.get(cwd) {
            row["projectRoot"] = Value::String(project.root.clone());
            if let Some(tree) = &project.worktree {
                row["worktree"] = Value::String(tree.clone());
            }
        }
    }
}

fn discover(cwd: &str) -> Option<Project> {
    let path = Path::new(cwd);
    if !path.is_absolute() || cwd.starts_with("//") || cwd.starts_with("\\\\") {
        return None;
    }
    for dir in path.ancestors().take(64) {
        let marker = dir.join(".git");
        let Ok(meta) = marker.symlink_metadata() else {
            continue;
        };
        let here = dir.to_str()?.to_owned();
        if meta.is_dir() {
            return Some(Project {
                root: here,
                worktree: None,
            });
        }
        if meta.is_file() && meta.len() <= 4096 {
            let mut line = String::new();
            fs::File::open(marker)
                .ok()?
                .take(4097)
                .read_to_string(&mut line)
                .ok()?;
            let pointer = line.trim().strip_prefix("gitdir: ")?;
            let target = dir.join(pointer);
            let mut normal = std::path::PathBuf::new();
            for part in target.components() {
                if part == Component::ParentDir {
                    normal.pop();
                } else {
                    normal.push(part);
                }
            }
            // Only the standard .git/worktrees/<id> layout denotes a linked
            // checkout. Submodules and separate gitdirs keep their own identity.
            if let Some(common) = normal.parent().and_then(Path::parent) {
                if common.ends_with(".git") && normal.parent()?.ends_with("worktrees") {
                    return Some(Project {
                        root: common.parent()?.to_str()?.to_owned(),
                        worktree: Some(here),
                    });
                }
            }
            return Some(Project {
                root: here,
                worktree: None,
            });
        }
        break;
    }
    None
}
