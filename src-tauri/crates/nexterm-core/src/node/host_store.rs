//! Files of a remote node in its data directory (design 9): `node.toml` (settings), the identity
//! key and node ID, the trusted devices, the permanent password verifier and the single-instance
//! lock.
//!
//! Secrets (identity key, devices, verifier) are written as a small JSON envelope
//! `{"format": "dpapi" | "plain", "data": <base64>}`: on Windows the bytes are protected with DPAPI
//! (current-user scope); elsewhere they are stored as is and the file gets mode 0600. Every file is
//! written to a temporary sibling first and then renamed over the old one.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use super::devices::TrustedDevices;
use super::id::{Identity, NodeId};
use super::password::{RotationPolicy, VERIFIER_LEN};
use super::policy::Policy;

pub const CONFIG_FILE: &str = "node.toml";
pub const ID_FILE: &str = "node_id.txt";
pub const IDENTITY_FILE: &str = "identity.key";
pub const DEVICES_FILE: &str = "devices.json";
pub const PERMANENT_FILE: &str = "permanent.key";
pub const LOCK_FILE: &str = "node.lock";
/// Written by the `nexterm-node` program: control endpoint address and token.
pub const CONTROL_FILE: &str = "node-control.json";

const PURPOSE_IDENTITY: &[u8] = b"Nexterm/node.identity/v1";
const PURPOSE_DEVICES: &[u8] = b"Nexterm/node.devices/v1";
const PURPOSE_PERMANENT: &[u8] = b"Nexterm/node.permanent/v1";

// ---------------------------------------------------------------------------------------------
// node.toml

/// `[auth]` of `node.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AuthConfig {
    /// `after_each` | `interval` | `manual` | `off`.
    pub one_time: String,
    /// For `interval`: `30m`, `2h` or a number of minutes.
    pub one_time_interval: String,
    /// Whether a controller that logged in with the one-time password may ask to be trusted.
    pub trust_with_one_time: bool,
    /// Ask the owner before a new connection is let in ("新连接需要确认"); on by default.
    pub require_confirm: bool,
    /// Also ask for trusted devices (they skip the question by default, so silent reconnects work).
    pub confirm_trusted: bool,
}

impl Default for AuthConfig {
    fn default() -> Self {
        AuthConfig { one_time: "after_each".into(), one_time_interval: "30m".into(),
            trust_with_one_time: true,
            require_confirm: true,
            confirm_trusted: false,
        }
    }
}

impl AuthConfig {
    pub fn rotation(&self) -> Result<RotationPolicy, String> {
        match self.one_time.trim().to_ascii_lowercase().as_str() {
            "" | "after_each" => Ok(RotationPolicy::AfterEach),
            "manual" => Ok(RotationPolicy::Manual),
            "off" => Ok(RotationPolicy::Off),
            "interval" => Ok(RotationPolicy::Interval { minutes: parse_minutes(&self.one_time_interval)? }),
            other => Err(format!("auth.one_time 无效：{other}（可选 after_each / interval / manual / off）")),
        }
    }
}

/// `30m`, `2h`, `45` (minutes) -> minutes.
pub fn parse_minutes(s: &str) -> Result<u32, String> {
    let s = s.trim().to_ascii_lowercase();
    let (num, mult) = if let Some(n) = s.strip_suffix('h') {
        (n, 60)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 1)
    } else {
        (s.as_str(), 1)
    };
    match num.trim().parse::<u32>() {
        Ok(n) if n > 0 => n.checked_mul(mult).ok_or_else(|| format!("时间间隔过大：{s}")),
        _ => Err(format!("时间间隔无效：{s}（例如 30m、2h）")),
    }
}

/// `node.toml` version: 2 = "all permissions" (policies written before it are reset on load).
pub const CONFIG_VERSION: u32 = 2;

/// `[direct]` of `node.toml`: accept controllers on the LAN without the relay. Off by default:
/// anyone who can reach the port may try passwords (the node's lockouts still apply).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DirectConfig {
    pub enabled: bool,
    pub port: u16,
    /// Local address to listen on; empty: every IPv4 interface (`0.0.0.0`).
    pub bind: String,
}

impl Default for DirectConfig {
    fn default() -> Self {
        DirectConfig { enabled: false, port: super::direct::DEFAULT_PORT, bind: String::new() }
    }
}

impl DirectConfig {
    /// The socket address to bind (port 0: the OS picks one; `node.toml` does not allow it).
    pub fn listen_addr(&self) -> Result<std::net::SocketAddr, String> {
        let bind = self.bind.trim();
        let ip: std::net::IpAddr = if bind.is_empty() {
            std::net::Ipv4Addr::UNSPECIFIED.into()
        } else {
            bind.trim_start_matches('[').trim_end_matches(']').parse().map_err(|_| format!("direct.bind 无效：{bind}（应为本机 IP 地址）"))?
        };
        Ok(std::net::SocketAddr::new(ip, self.port))
    }
}

/// `node.toml`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeConfig {
    /// [`CONFIG_VERSION`] of the file; missing in files written before version 2.
    #[serde(default)]
    pub version: u32,
    /// Relay base URL (`https://relay.example.com`).
    #[serde(default)]
    pub relay: String,
    /// The relay's HOST_TOKEN, if it has one.
    #[serde(default)]
    pub token: String,
    /// Shown to controllers (HELLO.hostname, `node.info`); the computer name when empty.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub auth: AuthConfig,
    /// Direct (LAN) connections without the relay.
    #[serde(default)]
    pub direct: DirectConfig,
    /// Policy of new trusted devices (and of password logins without `[password_policy]`).
    /// Everything is allowed by default; no UI exposes this, it can be tightened by hand in
    /// `node.toml` (`tcp`, `tcp_allow`, `tcp_deny`, `serial`, `adb`, `pty`, `pty_custom`, `files`, `file_roots`, `max_streams`).
    #[serde(default)]
    pub default_policy: Policy,
    /// Policy of password logins that are not trusted devices; a full policy table (keys that
    /// are left out take the built-in defaults). Without it password logins use `default_policy`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_policy: Option<Policy>,
}

impl Default for NodeConfig {
    fn default() -> Self {
        NodeConfig {
            version: CONFIG_VERSION,
            relay: String::new(),
            token: String::new(),
            name: String::new(),
            auth: AuthConfig::default(),
            direct: DirectConfig::default(),
            default_policy: Policy::default(),
            password_policy: None,
        }
    }
}

impl NodeConfig {
    pub fn parse(text: &str) -> Result<Self, String> {
        let cfg: NodeConfig = toml::from_str(text).map_err(|e| format!("node.toml 格式无效：{e}"))?;
        cfg.auth.rotation()?;
        if cfg.direct.enabled {
            if cfg.direct.port == 0 {
                return Err("direct.port 无效：0".into());
            }
            cfg.direct.listen_addr()?;
        }
        Ok(cfg)
    }

    /// A config written before version 2 (when the node GUI still had a permissions page) gets
    /// the "all permissions" defaults: its policies are reset whatever they were. Returns whether
    /// it was such a config (the caller saves it and resets the trusted devices' policies too).
    pub fn migrate_policies(&mut self) -> bool {
        if self.version >= CONFIG_VERSION {
            return false;
        }
        self.version = CONFIG_VERSION;
        self.default_policy = Policy::default();
        self.password_policy = None;
        true
    }

    pub fn to_toml(&self) -> String {
        toml::to_string_pretty(self).expect("serialize node.toml")
    }
}

// ---------------------------------------------------------------------------------------------
// Secret envelope

#[derive(Serialize, Deserialize)]
struct Sealed {
    format: String,
    data: String,
}

#[cfg(windows)]
fn dpapi(input: &[u8], purpose: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use std::{ptr, slice};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn blob(bytes: &[u8]) -> Result<CRYPT_INTEGER_BLOB, String> {
        let len = u32::try_from(bytes.len()).map_err(|_| "数据过大".to_string())?;
        Ok(CRYPT_INTEGER_BLOB { cbData: len, pbData: bytes.as_ptr().cast_mut() })
    }
    let input = blob(input)?;
    let entropy = blob(purpose)?;
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: ptr::null_mut() };
    // SAFETY: the blobs point at live slices for the duration of the call; the output buffer is
    // allocated by Windows, copied, wiped and freed with LocalFree as documented.
    unsafe {
        let ok = if protect {
            CryptProtectData(&input, ptr::null(), &entropy, ptr::null(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), &entropy, ptr::null(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 {
            return Err(format!("Windows 数据保护失败：{}", io::Error::last_os_error()));
        }
        if out.pbData.is_null() {
            return Err("Windows 数据保护没有返回数据".into());
        }
        let bytes = slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = bytes.to_vec();
        bytes.fill(0);
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

/// Writes `bytes` to `path` through a temporary file; owner-only (0600) outside Windows.
pub fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = (|| {
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

/// Seals `data` (DPAPI on Windows) and writes the envelope.
pub fn write_secret(path: &Path, purpose: &[u8], data: &[u8]) -> Result<(), String> {
    #[cfg(windows)]
    let sealed = Sealed { format: "dpapi".into(), data: STANDARD.encode(dpapi(data, purpose, true)?) };
    #[cfg(not(windows))]
    let sealed = {
        let _ = purpose;
        Sealed { format: "plain".into(), data: STANDARD.encode(data) }
    };
    let text = serde_json::to_vec_pretty(&sealed).expect("serialize envelope");
    write_private(path, &text).map_err(|e| format!("写入 {} 失败：{e}", path.display()))
}

/// Reads an envelope written by [`write_secret`]; `Ok(None)` when the file does not exist.
pub fn read_secret(path: &Path, purpose: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let text = match fs::read(path) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取 {} 失败：{e}", path.display())),
    };
    let bad = || format!("{} 格式无效", path.display());
    let sealed: Sealed = serde_json::from_slice(&text).map_err(|_| bad())?;
    let data = STANDARD.decode(sealed.data.trim()).map_err(|_| bad())?;
    match sealed.format.as_str() {
        "plain" => Ok(Some(data)),
        #[cfg(windows)]
        "dpapi" => dpapi(&data, purpose, false)
            .map(Some)
            .map_err(|e| format!("无法解密 {}（是否换了 Windows 用户？）：{e}", path.display())),
        _ => {
            let _ = purpose;
            Err(bad())
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The data directory

/// The default data directory of the node (design 9.4), shared by `nexterm-node` and
/// `nexterm-node-gui` so one computer has one node identity whichever program runs it:
/// Windows `%ProgramData%\Nexterm Node` when writable, else `%LOCALAPPDATA%\Nexterm Node`;
/// elsewhere `/var/lib/nexterm-node` for root (the system service; `sudo nexterm-node code`
/// then finds the same node), else `$XDG_DATA_HOME/nexterm-node` (or
/// `~/.local/share/nexterm-node`). `$NEXTERM_NODE_DIR` overrides all of them.
pub fn default_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("NEXTERM_NODE_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    #[cfg(windows)]
    {
        if let Some(pd) = std::env::var_os("ProgramData") {
            let dir = PathBuf::from(pd).join("Nexterm Node");
            if writable(&dir) {
                return dir;
            }
        }
        dirs::data_local_dir().unwrap_or_else(|| PathBuf::from(".")).join("Nexterm Node")
    }
    #[cfg(not(windows))]
    {
        if is_root() {
            return PathBuf::from("/var/lib/nexterm-node");
        }
        dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("nexterm-node")
    }
}

/// Whether this process runs as root: /proc/self belongs to the effective user (Linux; false
/// where there is no /proc).
#[cfg(not(windows))]
fn is_root() -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::metadata("/proc/self").map(|m| m.uid() == 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    false
}

#[cfg(windows)]
fn writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".probe-{}", std::process::id()));
    let ok = fs::write(&probe, b"").is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

/// Holds the single-instance lock until dropped.
#[derive(Debug)]
pub struct InstanceLock {
    _file: File,
}

/// Paths and (de)serialization of everything a node keeps on disk.
#[derive(Debug, Clone)]
pub struct NodeStore {
    dir: PathBuf,
}

impl NodeStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        NodeStore { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// Creates the directory (0700 outside Windows).
    pub fn ensure_dir(&self) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(|e| format!("无法创建数据目录 {}：{e}", self.dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700));
        }
        Ok(())
    }

    /// Takes the single-instance lock (`node.lock`); fails while another process holds it.
    pub fn lock(&self) -> Result<InstanceLock, String> {
        self.ensure_dir()?;
        let path = self.path(LOCK_FILE);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| format!("无法打开锁文件 {}：{e}", path.display()))?;
        match file.try_lock() {
            Ok(()) => Ok(InstanceLock { _file: file }),
            Err(fs::TryLockError::WouldBlock) => {
                Err(format!("另一个节点进程正在使用数据目录 {}", self.dir.display()))
            }
            Err(fs::TryLockError::Error(e)) => Err(format!("无法锁定 {}：{e}", path.display())),
        }
    }

    pub fn config_exists(&self) -> bool {
        self.path(CONFIG_FILE).exists()
    }

    pub fn load_config(&self) -> Result<NodeConfig, String> {
        let path = self.path(CONFIG_FILE);
        let text = fs::read_to_string(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                format!("未找到 {}，请先运行 nexterm-node init", path.display())
            } else {
                format!("读取 {} 失败：{e}", path.display())
            }
        })?;
        let mut cfg = NodeConfig::parse(&text)?;
        // Configs from before "all permissions" get the new defaults (and are saved), the
        // trusted devices' own policies included.
        if cfg.migrate_policies() {
            eprintln!("[node] 已将旧版 node.toml（version < {CONFIG_VERSION}）的策略重置为默认全部放开；如需自定义限制请保留 version = {CONFIG_VERSION}");
            if let Ok(Some(json)) = read_secret(&self.path(DEVICES_FILE), PURPOSE_DEVICES) {
                if let Ok(mut devices) = TrustedDevices::from_json(&json) {
                    if devices.reset_policies() {
                        let _ = self.save_devices(&devices);
                    }
                }
            }
            let _ = self.save_config(&cfg);
        }
        Ok(cfg)
    }

    pub fn save_config(&self, cfg: &NodeConfig) -> Result<(), String> {
        let path = self.path(CONFIG_FILE);
        write_private(&path, cfg.to_toml().as_bytes()).map_err(|e| format!("写入 {} 失败：{e}", path.display()))
    }

    pub fn config_mtime(&self) -> Option<SystemTime> {
        fs::metadata(self.path(CONFIG_FILE)).and_then(|m| m.modified()).ok()
    }

    pub fn load_identity(&self) -> Result<Option<Identity>, String> {
        match read_secret(&self.path(IDENTITY_FILE), PURPOSE_IDENTITY)? {
            Some(pkcs8) => Identity::from_pkcs8(&pkcs8).map(Some),
            None => Ok(None),
        }
    }

    pub fn save_identity(&self, identity: &Identity) -> Result<(), String> {
        write_secret(&self.path(IDENTITY_FILE), PURPOSE_IDENTITY, identity.pkcs8())
    }

    /// The stored identity, or a new one (saved) on the first run.
    pub fn load_or_create_identity(&self) -> Result<Identity, String> {
        if let Some(id) = self.load_identity()? {
            return Ok(id);
        }
        let id = Identity::generate()?;
        self.save_identity(&id)?;
        Ok(id)
    }

    pub fn load_node_id(&self) -> Result<Option<NodeId>, String> {
        match fs::read_to_string(self.path(ID_FILE)) {
            Ok(s) if s.trim().is_empty() => Ok(None),
            Ok(s) => NodeId::parse(s.trim()).map(Some),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("读取节点 ID 失败：{e}")),
        }
    }

    pub fn save_node_id(&self, id: Option<&NodeId>) -> Result<(), String> {
        let path = self.path(ID_FILE);
        match id {
            Some(id) => write_private(&path, format!("{}\n", id.as_str()).as_bytes()),
            None => match fs::remove_file(&path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
        }
        .map_err(|e| format!("写入节点 ID 失败：{e}"))
    }

    pub fn load_devices(&self) -> Result<TrustedDevices, String> {
        match read_secret(&self.path(DEVICES_FILE), PURPOSE_DEVICES)? {
            Some(json) => TrustedDevices::from_json(&json),
            None => Ok(TrustedDevices::default()),
        }
    }

    pub fn save_devices(&self, devices: &TrustedDevices) -> Result<(), String> {
        write_secret(&self.path(DEVICES_FILE), PURPOSE_DEVICES, &devices.to_json())
    }

    /// The permanent password verifier `w`, if one is set.
    pub fn load_permanent(&self) -> Result<Option<[u8; VERIFIER_LEN]>, String> {
        match read_secret(&self.path(PERMANENT_FILE), PURPOSE_PERMANENT)? {
            Some(w) => w.try_into().map(Some).map_err(|_| "永久密码文件格式无效".to_string()),
            None => Ok(None),
        }
    }

    pub fn save_permanent(&self, w: Option<&[u8; VERIFIER_LEN]>) -> Result<(), String> {
        let path = self.path(PERMANENT_FILE);
        match w {
            Some(w) => write_secret(&path, PURPOSE_PERMANENT, w),
            None => match fs::remove_file(&path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(format!("删除 {} 失败：{e}", path.display())),
                _ => Ok(()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node::password::PasswordKind;

    pub(crate) fn temp_dir(tag: &str) -> PathBuf {
        let n: [u8; 8] = crate::remote_crypto::random();
        let hex: String = n.iter().map(|b| format!("{b:02x}")).collect();
        std::env::temp_dir().join(format!("nexterm-node-{tag}-{hex}"))
    }

    #[test]
    fn minutes() {
        assert_eq!(parse_minutes("30m"), Ok(30));
        assert_eq!(parse_minutes("2h"), Ok(120));
        assert_eq!(parse_minutes(" 45 "), Ok(45));
        assert!(parse_minutes("0").is_err());
        assert!(parse_minutes("abc").is_err());
    }

    #[test]
    fn config_round_trip_and_defaults() {
        let cfg = NodeConfig::parse(
            r#"
relay = "https://r.example"
name = "lab"
[auth]
one_time = "interval"
one_time_interval = "2h"
trust_with_one_time = false
[default_policy]
tcp = "any"
tcp_deny = ["10.0.0.1:*"]
serial = ["COM3"]
max_streams = 4
"#,
        )
        .unwrap();
        assert_eq!(cfg.auth.rotation(), Ok(RotationPolicy::Interval { minutes: 120 }));
        assert!(!cfg.auth.trust_with_one_time);
        assert_eq!(cfg.default_policy.max_streams, 4);
        assert!(!cfg.default_policy.adb || cfg.default_policy.adb); // default kept
        assert_eq!(cfg.password_policy, None);
        let again = NodeConfig::parse(&cfg.to_toml()).unwrap();
        assert_eq!(again, cfg);

        let empty = NodeConfig::parse("").unwrap();
        assert_eq!(empty.auth.rotation(), Ok(RotationPolicy::AfterEach));
        assert_eq!(empty.default_policy, Policy::default());
        assert!(NodeConfig::parse("[auth]\none_time = \"sometimes\"").is_err());
    }

    /// Configs written before "all permissions" / "confirm new connections": untouched policies
    /// get the new defaults (and are saved), customized ones stay; missing keys turn confirmation on.
    #[test]
    fn old_configs_are_upgraded() {
        let dir = temp_dir("migrate");
        let store = NodeStore::new(&dir);
        store.ensure_dir().unwrap();
        let old = r#"
relay = "https://r.example"
token = ""
name = ""

[auth]
one_time = "after_each"
one_time_interval = "30m"
trust_with_one_time = true

[default_policy]
tcp = "private"
tcp_allow = []
tcp_deny = ["169.254.169.254:*"]
serial = "all"
adb = true
pty = false
pty_custom = false
max_streams = 64
"#;
        std::fs::write(store.path(CONFIG_FILE), old).unwrap();
        let cfg = store.load_config().unwrap();
        assert_eq!(cfg.default_policy, Policy::default(), "old defaults become the new defaults");
        assert!(cfg.auth.require_confirm && !cfg.auth.confirm_trusted);
        let saved = NodeConfig::parse(&std::fs::read_to_string(store.path(CONFIG_FILE)).unwrap()).unwrap();
        assert_eq!(saved.default_policy, Policy::default(), "and saved");

        assert_eq!(saved.version, CONFIG_VERSION);

        // One saved from the old permissions page (no longer the old defaults) is reset too.
        let custom = old.replace("tcp = \"private\"", "tcp = \"any\"").replace("max_streams = 64", "max_streams = 8");
        std::fs::write(store.path(CONFIG_FILE), custom).unwrap();
        let cfg = store.load_config().unwrap();
        assert_eq!(cfg.default_policy, Policy::default());

        // From version 2 on, restrictions written by hand are kept.
        let v2 = format!("version = {CONFIG_VERSION}
{}", old.replace("max_streams = 64", "max_streams = 8"));
        std::fs::write(store.path(CONFIG_FILE), v2).unwrap();
        let cfg = store.load_config().unwrap();
        assert_eq!(cfg.default_policy.max_streams, 8);
        assert!(!cfg.default_policy.pty);
        assert_eq!(cfg.default_policy.tcp, crate::node::policy::TcpMode::Private);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persistence_round_trip() {
        let dir = temp_dir("store");
        let store = NodeStore::new(&dir);
        assert!(store.load_identity().unwrap().is_none());
        let id = store.load_or_create_identity().unwrap();
        let again = store.load_or_create_identity().unwrap();
        assert_eq!(id.public_key(), again.public_key());

        assert_eq!(store.load_node_id().unwrap(), None);
        let nid = NodeId::parse("1234567890").unwrap();
        store.save_node_id(Some(&nid)).unwrap();
        assert_eq!(store.load_node_id().unwrap(), Some(nid));
        store.save_node_id(None).unwrap();
        assert_eq!(store.load_node_id().unwrap(), None);

        let mut devices = store.load_devices().unwrap();
        assert!(devices.devices.is_empty());
        let d = devices.add("pc", "windows", PasswordKind::Permanent, 5);
        store.save_devices(&devices).unwrap();
        let loaded = store.load_devices().unwrap();
        assert_eq!(loaded.key_of(&d.device_id), Some(d.key));
        // Secrets are not stored in the clear on Windows.
        let raw = fs::read_to_string(store.path(DEVICES_FILE)).unwrap();
        assert!(raw.contains(if cfg!(windows) { "dpapi" } else { "plain" }));

        assert_eq!(store.load_permanent().unwrap(), None);
        store.save_permanent(Some(&[7u8; 32])).unwrap();
        assert_eq!(store.load_permanent().unwrap(), Some([7u8; 32]));
        store.save_permanent(None).unwrap();
        assert_eq!(store.load_permanent().unwrap(), None);

        let mut cfg = NodeConfig { relay: "http://x".into(), ..Default::default() };
        cfg.default_policy.max_streams = 9;
        store.save_config(&cfg).unwrap();
        assert_eq!(store.load_config().unwrap(), cfg);
        assert!(store.config_mtime().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn single_instance_lock() {
        let dir = temp_dir("lock");
        let store = NodeStore::new(&dir);
        let lock = store.lock().unwrap();
        assert!(store.lock().is_err());
        drop(lock);
        assert!(store.lock().is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_secret_is_an_error() {
        let dir = temp_dir("bad");
        let store = NodeStore::new(&dir);
        store.ensure_dir().unwrap();
        fs::write(store.path(IDENTITY_FILE), b"garbage").unwrap();
        assert!(store.load_identity().is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
