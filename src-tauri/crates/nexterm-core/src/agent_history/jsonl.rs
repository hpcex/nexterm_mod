//! JSONL is append-only in practice. Sample bounded regions for the catalog,
//! then walk complete rows newest first until the requested page fills.
use serde_json::Value;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

pub(super) const SAMPLE: usize = 128 * 1024;
const BLOCK: usize = 64 * 1024;
pub(super) const MAX_LINE: usize = 4 * 1024 * 1024;

fn parse(row: &[u8]) -> Option<Value> {
    serde_json::from_slice(row.strip_prefix(b"\xef\xbb\xbf").unwrap_or(row)).ok()
}

pub(super) fn sample(path: &Path, mut visit: impl FnMut(Value)) -> io::Result<()> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let mut buf = vec![0; len.min((2 * SAMPLE) as u64) as usize];
    if len <= buf.len() as u64 {
        file.read_exact(&mut buf)?;
        buf.split(|b| *b == b'\n').filter_map(parse).for_each(visit);
    } else {
        buf.truncate(SAMPLE);
        file.read_exact(&mut buf)?;
        if let Some(end) = buf.iter().rposition(|b| *b == b'\n') {
            buf[..end]
                .split(|b| *b == b'\n')
                .filter_map(parse)
                .for_each(&mut visit);
        }
        file.seek(SeekFrom::Start(len - SAMPLE as u64))?;
        file.read_exact(&mut buf)?;
        buf.split(|b| *b == b'\n')
            .skip(1)
            .filter_map(parse)
            .for_each(visit);
    }
    Ok(())
}

/// Assemble a split row in reverse byte order to avoid quadratic prepending.
/// A damaged row, oversized attachment or partial write never hides older rows.
pub(super) fn backwards(path: &Path, mut visit: impl FnMut(Value) -> bool) -> io::Result<()> {
    let mut file = File::open(path)?;
    let mut pos = file.metadata()?.len();
    let mut block = vec![0; BLOCK];
    let mut row = Vec::new();
    let mut oversized = false;
    while pos > 0 {
        let n = pos.min(BLOCK as u64) as usize;
        pos -= n as u64;
        file.seek(SeekFrom::Start(pos))?;
        file.read_exact(&mut block[..n])?;
        let mut chunks = block[..n].rsplit(|b| *b == b'\n').peekable();
        while let Some(chunk) = chunks.next() {
            oversized |= row.len() + chunk.len() > MAX_LINE;
            let complete = chunks.peek().is_some() || pos == 0;
            if !oversized {
                let value = if complete && row.is_empty() {
                    parse(chunk)
                } else {
                    row.extend(chunk.iter().rev());
                    if complete {
                        row.reverse();
                        parse(&row)
                    } else {
                        None
                    }
                };
                if value.is_some_and(&mut visit) {
                    return Ok(());
                }
            }
            if complete {
                row.clear();
                oversized = false;
            }
        }
    }
    Ok(())
}
