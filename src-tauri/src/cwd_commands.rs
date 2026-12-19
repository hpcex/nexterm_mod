//! Small, read-only completion source. Never send discovery traffic to the terminal.
use std::time::Duration;

use crate::AppContext;

const SCRIPTS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "py", "js", "mjs", "cjs", "ts", "rb", "pl", "php", "ps1", "bat",
    "cmd", "exe", "com",
];
const MAX_NAMES: usize = 256;
const TIMEOUT: Duration = Duration::from_secs(3);

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name.len() <= 1024
        && !name.contains(['/', '\\', '\u{fffd}'])
        && !name.chars().any(char::is_control)
}

// Accept drive paths only. In particular, an OSC from a terminal program must not
// cause Windows to contact a UNC server or open a device path. Git Bash uses /c/...
fn local_path(cwd: &str, git_bash: bool) -> Option<String> {
    let path = cwd.replace('\\', "/");
    let b = path.as_bytes();
    if git_bash && b.len() >= 2 && b[0] == b'/' && b[1].is_ascii_alphabetic() {
        if b.len() == 2 || b[2] == b'/' {
            return Some(format!("{}:/{}", b[1] as char, path.get(3..).unwrap_or("")));
        }
    }
    let path = path.strip_prefix('/').unwrap_or(&path);
    let b = path.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && &b[1..3] == b":/" && !path[3..].contains(':'))
        .then(|| path.to_owned())
}

fn local_names(path: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(path) else {
        return vec![];
    };
    entries
        .take(4096)
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let (_, ext) = name.rsplit_once('.')?;
            (valid_name(&name)
                && SCRIPTS.iter().any(|s| ext.eq_ignore_ascii_case(s))
                && entry.file_type().ok()?.is_file())
            .then_some(name)
        })
        .take(MAX_NAMES)
        .collect()
}

// POSIX sh on the existing SSH exec channel or the same default WSL distro as
// the pane. No typed input or filenames go into the script. Only the absolute
// directory is interpolated, as a literal. Limit the pipe even for huge folders.
fn list_script(cwd: &str) -> Option<String> {
    if !cwd.starts_with('/') || cwd.len() > 4096 || cwd.chars().any(char::is_control) {
        return None;
    }
    let dir = crate::transfer::shell_quote(cwd);
    let mut cmd = format!(
        r#"export PATH=/usr/bin:/bin LC_ALL=C
cd {dir} || exit 1
find . -maxdepth 1 -type f \( -perm -100 -o -perm -010 -o -perm -001"#
    );
    for ext in SCRIPTS {
        cmd.push_str(&format!(" -o -iname '*.{ext}'"));
    }
    cmd.push_str(r#" \) -print0 2>/dev/null | head -c 32768"#);
    Some(cmd)
}

fn posix_names(stdout: &str) -> Vec<String> {
    // Require complete NUL-delimited records, including the last one (head may truncate).
    stdout
        .split_inclusive('\0')
        .filter_map(|record| record.strip_suffix('\0')?.strip_prefix("./"))
        .filter(|name| valid_name(name))
        .take(MAX_NAMES)
        .map(str::to_owned)
        .collect()
}

#[tauri::command]
pub(crate) async fn directory_commands(
    ctx: tauri::State<'_, AppContext>,
    instance_id: String,
    cwd: String,
) -> Result<Vec<String>, ()> {
    let pane = ctx.connections.pane_runtime(&instance_id).ok_or(())?;
    if pane.status != "connected" || (pane.on_node && pane.protocol != "ssh") {
        return Err(());
    }
    let read = async {
        match pane.protocol.as_str() {
            "powershell" | "cmd" | "gitbash" | "custom" => {
                let path = local_path(&cwd, pane.protocol == "gitbash")?;
                tokio::task::spawn_blocking(move || local_names(&path))
                    .await
                    .ok()
            }
            "ssh" => {
                let script = list_script(&cwd)?;
                let link = ctx.connections.ssh_link(&instance_id).ok()?;
                Some(posix_names(&link.exec_output(&script).await.ok()?))
            }
            "wsl" => {
                let script = list_script(&cwd)?;
                let mut cmd = tokio::process::Command::new("wsl.exe");
                cmd.args(["--exec", "/bin/sh", "-c", &script]);
                #[cfg(windows)]
                cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                let output = cmd.kill_on_drop(true).output().await.ok()?;
                output
                    .status
                    .success()
                    .then(|| posix_names(&String::from_utf8_lossy(&output.stdout)))
            }
            _ => None,
        }
    };
    tokio::time::timeout(TIMEOUT, read)
        .await
        .ok()
        .flatten()
        .ok_or(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_local_drives_and_git_bash_mounts_only() {
        assert_eq!(local_path(r"C:\a b\中", false).unwrap(), "C:/a b/中");
        assert_eq!(local_path("/D:/x", false).unwrap(), "D:/x");
        assert_eq!(local_path("/d/tool", true).unwrap(), "d:/tool");
        assert_eq!(local_path("/d", true).unwrap(), "d:/");
        for bad in [r"\\server\share", r"\\?\C:\dir", "/var", "C:relative", ""] {
            assert_eq!(local_path(bad, true), None);
        }
    }

    #[test]
    fn reads_only_direct_regular_script_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        for file in [
            "test.PS1",
            "hello world.exe",
            "测试.py",
            "notes.txt",
            ".hidden.cmd",
        ] {
            std::fs::write(dir.join(file), b"").unwrap();
        }
        std::fs::create_dir(dir.join("nested.bat")).unwrap();
        std::fs::write(dir.join("nested.bat/child.exe"), b"").unwrap();
        let mut names = local_names(dir.to_str().unwrap());
        names.sort();
        assert_eq!(names, ["hello world.exe", "test.PS1", "测试.py"]);
    }

    #[test]
    fn directory_is_literal_and_records_are_bounded_and_complete() {
        assert!(list_script("relative").is_none());
        assert!(list_script("/path\nx").is_none());
        let cmd = list_script("/a b/'$(x); %").unwrap();
        assert!(cmd.contains(r#"cd '/a b/'\''$(x); %' || exit 1"#));
        assert!(cmd.contains("-maxdepth 1"));
        assert_eq!(
            posix_names("noise\0./run me\0./bad\nname\0./foo/x\0./中.py\0./partial"),
            ["run me", "中.py"]
        );
        assert_eq!(posix_names(&"./app\0".repeat(500)).len(), MAX_NAMES);
    }
}
