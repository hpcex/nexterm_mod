//! File names from display names, like Bruno (`bruno-common/src/utils/naming.ts`).

use std::path::Path;

use anyhow::{bail, Result};

fn invalid(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 0x20
}

/// Illegal characters become `-`; leading whitespace and hyphens and trailing dots and
/// whitespace are removed. Windows device names get a `_` suffix. Empty: `untitled`.
pub fn sanitize_name(name: &str) -> String {
    let replaced: String = name.chars().map(|c| if invalid(c) { '-' } else { c }).collect();
    let trimmed = replaced.trim_start_matches(|c: char| c.is_whitespace() || c == '-');
    let trimmed = trimmed.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    let mut out: String = trimmed.chars().take(200).collect();
    if out.is_empty() {
        out = "untitled".into();
    }
    if is_reserved(&out) {
        out.push('_');
    }
    out
}

fn is_reserved(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT")) && upper.len() == 4 && upper.as_bytes()[3].is_ascii_digit())
}

/// Bruno's `validateName`.
pub fn valid_name(name: &str) -> bool {
    if name.is_empty() || name.chars().count() > 255 || is_reserved(name) {
        return false;
    }
    let first = name.chars().next().unwrap();
    let last = name.chars().last().unwrap();
    !(first.is_whitespace() || first == '-' || invalid(first))
        && !name.chars().any(invalid)
        && !(last == '.' || last.is_whitespace() || invalid(last))
}

/// `<stem><ext>` in `dir`, or `<stem> (2)<ext>` ... when taken (case-insensitive, as on Windows).
pub fn unique_file(dir: &Path, stem: &str, ext: &str) -> Result<String> {
    let taken = |name: &str| -> bool {
        std::fs::read_dir(dir)
            .map(|it| it.flatten().any(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(name)))
            .unwrap_or(false)
    };
    let first = format!("{stem}{ext}");
    if !taken(&first) {
        return Ok(first);
    }
    for n in 2..200 {
        let candidate = format!("{stem} ({n}){ext}");
        if !taken(&candidate) {
            return Ok(candidate);
        }
    }
    bail!("同名的条目太多：{stem}")
}
