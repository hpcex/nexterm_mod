//! Append-only audit log of the remote node (`<data>/node_audit.log`): one JSON object
//! per line for every handshake (success or failure), stream open and stream close.
//! Rotates at 10 MB, keeping `node_audit.log.1` (newest) … `node_audit.log.5` (oldest).

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

pub const FILE_NAME: &str = "node_audit.log";
pub const DEFAULT_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const DEFAULT_KEEP: usize = 5;

/// Event kinds, written as the `type` field (`handshake` / `handshake_failed` / `open` /
/// `close`); the stream type (`tcp`, `serial`, ...) goes in `stream`.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    Handshake,
    HandshakeFailed,
    FileResult,
    Open,
    Close,
}

/// One audit line. Field names follow the design doc (`bytesIn`, `bytesOut`, ...).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    /// RFC 3339 UTC with milliseconds; filled by [`AuditLog::write`] when empty.
    pub time: String,
    /// Device ID or name; empty when unknown (e.g. a failed handshake).
    pub device: String,
    /// `device` | `one_time` | `permanent`; empty when unknown.
    pub auth: String,
    #[serde(rename = "type")]
    pub kind: EventKind,
    /// Stream type for open / close (`tcp`, `serial`, `adb`, `pty`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    /// What was opened (`10.0.0.5:22`, `COM3`, `pty:powershell`) or the peer address of a handshake.
    pub target: String,
    /// `ok`, or the denial / error message.
    pub result: String,
    pub bytes_in: u64,
    pub bytes_out: u64,
    /// Milliseconds the stream was open (close events).
    pub duration: u64,
}

impl AuditEvent {
    fn base(kind: EventKind, device: &str, auth: &str) -> Self {
        AuditEvent {
            time: String::new(),
            device: device.into(),
            auth: auth.into(),
            kind,
            stream: None,
            target: String::new(),
            result: "ok".into(),
            bytes_in: 0,
            bytes_out: 0,
            duration: 0,
        }
    }

    pub fn handshake(device: &str, auth: &str, peer: &str) -> Self {
        AuditEvent { target: peer.into(), ..Self::base(EventKind::Handshake, device, auth) }
    }

    pub fn handshake_failed(device: &str, auth: &str, peer: &str, reason: &str) -> Self {
        AuditEvent {
            target: peer.into(),
            result: reason.into(),
            ..Self::base(EventKind::HandshakeFailed, device, auth)
        }
    }

    /// `result`: `Ok(())` or the error / denial message.
    pub fn open(device: &str, auth: &str, stream: &str, target: &str, result: Result<(), &str>) -> Self {
        AuditEvent {
            stream: Some(stream.into()),
            target: target.into(),
            result: result.err().unwrap_or("ok").into(),
            ..Self::base(EventKind::Open, device, auth)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn close(
        device: &str,
        auth: &str,
        stream: &str,
        target: &str,
        bytes_in: u64,
        bytes_out: u64,
        duration: std::time::Duration,
    ) -> Self {
        AuditEvent {
            stream: Some(stream.into()),
            target: target.into(),
            bytes_in,
            bytes_out,
            duration: duration.as_millis().min(u64::MAX as u128) as u64,
            ..Self::base(EventKind::Close, device, auth)
        }
    }
}

struct Inner {
    file: Option<File>,
    size: u64,
}

/// Thread-safe appender with size-based rotation.
pub struct AuditLog {
    path: PathBuf,
    max_bytes: u64,
    keep: usize,
    inner: Mutex<Inner>,
}

impl AuditLog {
    /// `<dir>/node_audit.log` with the default limits. The caller usually passes
    /// `paths::data_dir()`.
    pub fn new(dir: &Path) -> Self {
        Self::with_limits(dir, DEFAULT_MAX_BYTES, DEFAULT_KEEP)
    }

    pub fn with_limits(dir: &Path, max_bytes: u64, keep: usize) -> Self {
        AuditLog {
            path: dir.join(FILE_NAME),
            max_bytes: max_bytes.max(1),
            keep,
            inner: Mutex::new(Inner { file: None, size: 0 }),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Appends one event (filling `time` when empty). Rotates first when the line would
    /// push the file over the limit (a non-empty file is never left above it, except
    /// for a single line larger than the limit).
    pub fn write(&self, event: &AuditEvent) -> std::io::Result<()> {
        let mut ev = event.clone();
        if ev.time.is_empty() {
            ev.time = now_rfc3339();
        }
        let mut line = serde_json::to_vec(&ev).map_err(std::io::Error::other)?;
        line.push(b'\n');

        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.file.is_none() {
            self.open(&mut inner)?;
        }
        if inner.size > 0 && inner.size + line.len() as u64 > self.max_bytes {
            inner.file = None;
            self.rotate()?;
            self.open(&mut inner)?;
        }
        let file = inner.file.as_mut().expect("opened above");
        if let Err(e) = file.write_all(&line) {
            inner.file = None; // reopen next time
            return Err(e);
        }
        inner.size += line.len() as u64;
        Ok(())
    }

    /// Writes and logs failures to stderr instead of returning them (auditing must not
    /// break a connection).
    pub fn record(&self, event: &AuditEvent) {
        if let Err(e) = self.write(event) {
            eprintln!("[node] 写入审计日志失败：{e}");
        }
    }

    fn open(&self, inner: &mut Inner) -> std::io::Result<()> {
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(&self.path)?;
        inner.size = file.metadata()?.len();
        inner.file = Some(file);
        Ok(())
    }

    fn rotated(&self, n: usize) -> PathBuf {
        let mut s = self.path.clone().into_os_string();
        s.push(format!(".{n}"));
        PathBuf::from(s)
    }

    /// `.log` → `.log.1` → … → `.log.<keep>`; the oldest is dropped.
    fn rotate(&self) -> std::io::Result<()> {
        if self.keep == 0 {
            return match fs::remove_file(&self.path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            };
        }
        let _ = fs::remove_file(self.rotated(self.keep));
        for n in (1..self.keep).rev() {
            let from = self.rotated(n);
            if from.exists() {
                fs::rename(&from, self.rotated(n + 1))?;
            }
        }
        fs::rename(&self.path, self.rotated(1))
    }
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nexterm-audit-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn line_format() {
        let dir = temp_dir("fmt");
        let log = AuditLog::new(&dir);
        log.write(&AuditEvent::handshake("laptop", "device", "1.2.3.4:5")).unwrap();
        log.write(&AuditEvent::handshake_failed("", "one_time", "1.2.3.4:5", "密码错误")).unwrap();
        log.write(&AuditEvent::open("laptop", "device", "tcp", "10.0.0.5:22", Ok(()))).unwrap();
        log.write(&AuditEvent::open("laptop", "device", "tcp", "8.8.8.8:22", Err("denied"))).unwrap();
        log.write(&AuditEvent::close(
            "laptop",
            "device",
            "tcp",
            "10.0.0.5:22",
            10,
            20,
            std::time::Duration::from_millis(1500),
        ))
        .unwrap();
        let text = fs::read_to_string(dir.join(FILE_NAME)).unwrap();
        let lines: Vec<serde_json::Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0]["type"], "handshake");
        assert_eq!(lines[0]["result"], "ok");
        assert!(lines[0]["time"].as_str().unwrap().ends_with('Z'));
        assert_eq!(lines[1]["type"], "handshake_failed");
        assert_eq!(lines[1]["result"], "密码错误");
        assert_eq!(lines[3]["result"], "denied");
        let close = &lines[4];
        assert_eq!(close["type"], "close");
        assert_eq!(close["bytesIn"], 10);
        assert_eq!(close["bytesOut"], 20);
        assert_eq!(close["duration"], 1500);
        assert_eq!(close["stream"], "tcp");
        for k in ["time", "device", "auth", "type", "target", "result", "bytesIn", "bytesOut", "duration"] {
            assert!(close.get(k).is_some(), "{k}");
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rotation_keeps_n_files() {
        let dir = temp_dir("rot");
        let log = AuditLog::with_limits(&dir, 600, 3);
        let ev = AuditEvent::open("dev", "device", "tcp", "10.0.0.5:22", Ok(()));
        for _ in 0..60 {
            log.write(&ev).unwrap();
        }
        let main = dir.join(FILE_NAME);
        assert!(main.exists());
        assert!(fs::metadata(&main).unwrap().len() <= 600);
        for n in 1..=3 {
            let p = dir.join(format!("{FILE_NAME}.{n}"));
            assert!(p.exists(), "{n}");
            assert!(fs::metadata(&p).unwrap().len() <= 600);
        }
        assert!(!dir.join(format!("{FILE_NAME}.4")).exists());
        // Every kept line is a full JSON object.
        for entry in fs::read_dir(&dir).unwrap() {
            let text = fs::read_to_string(entry.unwrap().path()).unwrap();
            for l in text.lines() {
                serde_json::from_str::<serde_json::Value>(l).unwrap();
            }
        }
        // A new writer appends to the existing file and keeps its size in mind.
        let log2 = AuditLog::with_limits(&dir, 600, 3);
        log2.write(&ev).unwrap();
        let after = fs::metadata(&main).unwrap().len();
        assert!(after <= 600);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn concurrent_writers() {
        let dir = temp_dir("mt");
        let log = Arc::new(AuditLog::with_limits(&dir, 1 << 20, 5));
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let log = log.clone();
                std::thread::spawn(move || {
                    for j in 0..50 {
                        log.record(&AuditEvent::open("d", "device", "tcp", &format!("10.0.{i}.{j}:22"), Ok(())));
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let text = fs::read_to_string(log.path()).unwrap();
        assert_eq!(text.lines().count(), 400);
        for l in text.lines() {
            serde_json::from_str::<serde_json::Value>(l).unwrap();
        }
        fs::remove_dir_all(&dir).ok();
    }
}
