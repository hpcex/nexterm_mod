use serde::{Deserialize, Serialize};

pub use nexterm_core::models::{EnvVar, ProxyConfig, SerialConfig, TunnelConfig};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProtocolType {
    #[default]
    Ssh,
    Powershell,
    Cmd,
    Wsl,
    /// Git for Windows' bash (`git_bash.rs`).
    #[serde(rename = "gitbash")]
    GitBash,
    Custom,
    Tcp,
    Serial,
    Telnet,
    /// Remote desktop panes (`desktop/`), not terminals.
    Rdp,
    Vnc,
    /// Android device through the adb server (`adb/`, `adb_conn.rs`).
    Adb,
    /// Database client pane (`db/`); the engine is `SessionConfig::db`.
    Database,
    /// File manager pane (`files/`): SFTP / SCP / FTP / FTPS / WebDAV / S3, the protocol is
    /// `SessionConfig::files`.
    Files,
    /// API workbench pane (`api/`): one OpenCollection collection, `SessionConfig::api`.
    Api,
}

impl ProtocolType {
    /// RDP / VNC: a graphical pane driven by `desktop::`, not the terminal pipeline.
    pub fn is_desktop(&self) -> bool {
        matches!(self, ProtocolType::Rdp | ProtocolType::Vnc)
    }

    /// Panes that are not terminals and never go through `ConnectionManager`.
    pub fn is_terminal(&self) -> bool {
        !self.is_desktop() && !matches!(self, ProtocolType::Database | ProtocolType::Files | ProtocolType::Api)
    }

    /// Sessions that can go through a saved SSH session (`SessionConfig::via`): the panes that
    /// are not terminals (databases, file managers, remote desktops). SSH sessions never do, so
    /// a chain of them cannot loop.
    pub fn takes_via(&self) -> bool {
        !self.is_terminal()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthType {
    Password,
    PrivateKey,
    None,
}

impl Default for AuthType {
    fn default() -> Self {
        Self::Password
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpHostConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    /// Login from the credential manager (`credentials.rs`), instead of the fields above.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub group: String,
    pub protocol: ProtocolType,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub auth_type: AuthType,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    /// Login from the credential manager (`credentials.rs`), filled in when connecting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default)]
    pub jump_host: Option<JumpHostConfig>,
    #[serde(default = "default_term")]
    pub term: String,
    #[serde(default = "default_keep_alive")]
    pub keep_alive_secs: u64,
    #[serde(default)]
    pub startup_command: Option<String>,
    /// Environment variables exported into the shell by shell integration (SSH, WSL, Git Bash).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env: Vec<EnvVar>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub shell_command: Option<String>,
    #[serde(default)]
    pub serial: Option<SerialConfig>,
    /// Start logging as soon as the session connects (WindTerm: session log options).
    #[serde(default)]
    pub auto_log: bool,
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    /// SSH port forwarding rules.
    #[serde(default)]
    pub tunnels: Vec<TunnelConfig>,
    #[serde(default)]
    pub x11: Option<X11Config>,
    /// Remote character set, e.g. "UTF-8", "GBK", "Big5". Empty means UTF-8.
    #[serde(default)]
    pub charset: String,
    /// Highlight scheme: "" (auto), "linux", "powershell", "cmd", "macos", "routeros", "none".
    #[serde(default)]
    pub system: String,
    /// Accept any SSH host key without checking known_hosts (WindTerm: verifyServerFingerprint off).
    #[serde(default)]
    pub skip_host_key_check: bool,
    /// RDP / VNC display options.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopConfig>,
    /// ADB device and view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb: Option<AdbConfig>,
    /// Database engine and options (`db/`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db: Option<DbConfig>,
    /// File manager protocol and options (`files/`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<FilesConfig>,
    /// The collection of an API workbench session (`api/`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<ApiConfig>,
    /// Remote node (10-digit ID) the first hop goes through (`node_manager.rs`). Synced with the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// A saved SSH session (its ID) this session goes through (`via.rs`): database, file and
    /// remote desktop sessions. Replaces the jump host, proxy and node. Synced with the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// Frontend-only options (terminal keys, bell, tab color, ...) kept verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// ADB session options (`SessionConfig::adb`). A WLAN device's address is `host` / `port`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdbConfig {
    /// Device serial on the adb server ("R5CT...", "192.168.1.5:5555"). Empty: the only
    /// device connected, or `host:port` for WLAN.
    #[serde(default)]
    pub serial: String,
    /// "usb" | "wlan" (run `adb connect host:port` first).
    #[serde(default)]
    pub connect: String,
    /// "shell" (terminal) | "logcat" (log tab, `LogcatPane`).
    #[serde(default)]
    pub view: String,
    /// The SSH pane (its id) whose host runs the adb server, for devices plugged into a
    /// remote Linux machine (bastion panes included). Empty: this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// Logcat tab state (filters, buffers): frontend only, kept verbatim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logcat: Option<serde_json::Value>,
}

impl AdbConfig {
    pub fn is_wlan(&self) -> bool {
        self.connect == "wlan"
    }
}

/// File manager session options (`SessionConfig::files`). The server is `host` / `port`, the
/// login `username` / `password` (S3: access key ID / secret access key) or `credential_id`;
/// The collection of an API session: one kept in Nexterm's data folder (`collection_id`, synced
/// with the `api` category) or a folder on disk (`folder`, usually a git repository).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ApiConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// Environment selected when the session opens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// A quick draft opened from an SSH pane whose session is not saved: the pane (instance id)
    /// its requests go through at first (the frontend sets the pane's route to it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
}

/// SFTP / SCP also use `auth_type` and the key. `backend` stays a string like `DbConfig::engine`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FilesConfig {
    /// "sftp" | "scp" | "ftp" | "ftps" | "webdav" | "s3".
    #[serde(default)]
    pub backend: String,
    /// Folder opened first. Empty: the login folder (SFTP / SCP / FTP) or the root.
    #[serde(default)]
    pub path: String,
    /// WebDAV / S3: https (else http).
    #[serde(default)]
    pub https: bool,
    /// WebDAV: URL path of the root, e.g. "/dav/".
    #[serde(default)]
    pub base_path: String,
    /// FTP: "active" (PORT / EPRT, direct connections only); anything else is passive.
    #[serde(default)]
    pub ftp_mode: String,
    /// FTPS: "implicit" (TLS from the start, port 990); anything else is explicit (AUTH TLS).
    #[serde(default)]
    pub ftps_mode: String,
    /// S3 region (empty: us-east-1).
    #[serde(default)]
    pub region: String,
    /// S3 bucket. Empty: the root lists the buckets of the key.
    #[serde(default)]
    pub bucket: String,
    /// S3: `endpoint/bucket/key` instead of `bucket.endpoint/key` (MinIO and most self-hosted).
    #[serde(default)]
    pub path_style: bool,
    /// FTPS / WebDAV / S3: accept a certificate that does not verify (self-signed).
    #[serde(default)]
    pub insecure: bool,
}

impl FilesConfig {
    /// SFTP / SCP: an SSH login (the pane uses `sftp::Fs`).
    pub fn is_ssh(&self) -> bool {
        matches!(self.backend.as_str(), "sftp" | "scp" | "")
    }
}

/// Database session options (`SessionConfig::db`). The server is `host` / `port`, the login
/// `username` / `password` (or `credential_id`). `engine` stays a string so that a later
/// engine never needs a new `ProtocolType`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DbConfig {
    /// "mysql" | "postgres" | "sqlite" | "sqlserver" | "redis" | "mongodb" | "clickhouse".
    #[serde(default)]
    pub engine: String,
    /// A server speaking the engine's protocol: "mariadb", "tidb", "oceanbase", "doris",
    /// "starrocks" (MySQL); "redshift", "opengauss", "greenplum" (PostgreSQL). Empty: the engine itself.
    #[serde(default)]
    pub variant: String,
    /// Database opened first (MySQL / PostgreSQL / SQL Server / MongoDB / ClickHouse).
    #[serde(default)]
    pub database: String,
    /// SQLite database file.
    #[serde(default)]
    pub file: String,
    /// Refuse writes (enforced by the server where it can be, see `db::sql`).
    #[serde(default)]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<DbTls>,
    /// Engine-specific options, read by `db::config` when connecting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<serde_json::Value>,
    /// Pane state (open tabs, tree width): frontend only, kept verbatim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DbTls {
    /// "disable" | "prefer" | "require" (no certificate check) | "verify-ca" | "verify-full".
    #[serde(default)]
    pub mode: String,
    /// PEM file with the CA certificate(s), added to the system roots.
    #[serde(default)]
    pub ca_file: String,
    /// Client certificate and key (PEM), for servers that require one.
    #[serde(default)]
    pub client_cert: String,
    #[serde(default)]
    pub client_key: String,
}

/// RDP / VNC session options (`SessionConfig::desktop`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    /// RDP logon domain.
    #[serde(default)]
    pub domain: String,
    /// Fixed desktop size (used when `resize` is "fixed").
    #[serde(default = "default_desktop_width")]
    pub width: u16,
    #[serde(default = "default_desktop_height")]
    pub height: u16,
    /// "fit-window": the remote desktop follows the pane size (RDP display control);
    /// "fixed": `width` x `height`.
    #[serde(default = "default_desktop_resize")]
    pub resize: String,
    /// "fit" | "actual" | "stretch": how the picture is drawn in the pane (frontend only).
    #[serde(default = "default_desktop_scale")]
    pub scale: String,
    /// RDP color depth: 16 / 24 / 32.
    #[serde(default = "default_color_depth")]
    pub color_depth: u32,
    /// RDP Network Level Authentication (CredSSP).
    #[serde(default = "default_true")]
    pub nla: bool,
    /// Text clipboard sync with the remote side.
    #[serde(default = "default_true")]
    pub clipboard: bool,
    /// RDP: files and folders go through the clipboard too, both ways (needs `clipboard`).
    #[serde(default = "default_true")]
    pub clipboard_files: bool,
    /// VNC: show only, never send input.
    #[serde(default)]
    pub view_only: bool,
    /// RDP audio: "local" (play here) | "remote" (leave on the remote computer) | "off".
    #[serde(default = "default_audio")]
    pub audio: String,
    /// Windows key combinations (Win+X, Alt+Tab, ...) while the pane has focus:
    /// "remote" (send them to the remote computer) | "fullscreen" (only in full screen) |
    /// "local" (this computer handles them). Frontend only.
    #[serde(default = "default_windows_keys")]
    pub windows_keys: String,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            domain: String::new(),
            width: default_desktop_width(),
            height: default_desktop_height(),
            resize: default_desktop_resize(),
            scale: default_desktop_scale(),
            color_depth: default_color_depth(),
            nla: true,
            clipboard: true,
            clipboard_files: true,
            view_only: false,
            audio: default_audio(),
            windows_keys: default_windows_keys(),
        }
    }
}

fn default_desktop_width() -> u16 {
    1920
}

fn default_desktop_height() -> u16 {
    1080
}

fn default_desktop_resize() -> String {
    "fit-window".to_string()
}

fn default_desktop_scale() -> String {
    "fit".to_string()
}

fn default_color_depth() -> u32 {
    32
}

fn default_audio() -> String {
    "local".to_string()
}

fn default_windows_keys() -> String {
    "remote".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct X11Config {
    pub enabled: bool,
    /// Local X server display, e.g. "localhost:0.0" (VcXsrv / Xming / MobaXterm).
    #[serde(default = "default_x11_display")]
    pub display: String,
}

fn default_x11_display() -> String {
    "localhost:0.0".to_string()
}

impl SessionConfig {
    /// Binary data type (`extra.dataType == "binary"`, WindTerm `session.dataType`):
    /// serial / raw TCP bytes are shown as a hex dump and sent without charset conversion.
    pub fn binary_data(&self) -> bool {
        matches!(self.protocol, ProtocolType::Serial | ProtocolType::Tcp)
            && self.extra.get("dataType").and_then(|v| v.as_str()) == Some("binary")
    }

    /// The saved SSH session (its ID) this session goes through, when it takes one: not SSH
    /// or other terminals, not SQLite (a local file).
    pub fn via_session(&self) -> Option<&str> {
        let sqlite = self.protocol == ProtocolType::Database
            && self.db.as_ref().is_some_and(|d| d.engine.trim().eq_ignore_ascii_case("sqlite"));
        if !self.protocol.takes_via() || sqlite {
            return None;
        }
        self.via.as_deref().map(str::trim).filter(|v| !v.is_empty())
    }
}

fn default_ssh_port() -> u16 {
    22
}

fn default_term() -> String {
    "xterm-256color".to_string()
}

fn default_keep_alive() -> u64 {
    60
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommand {
    pub id: String,
    pub label: String,
    pub group: String,
    pub command: String,
    pub append_newline: bool,
    /// "shape-color", as WindTerm's quick.icon without its "session::" prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Key combo that runs the command ("Alt+1"), in the app's keymap notation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    /// "text" (default): send `command`; "action": run the app action `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Decode backslash escapes (\r \n \t \xHH ...) when sending, as WindTerm does.
    /// Set on commands imported from WindTerm; off for commands written here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escapes: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedTheme {
    pub id: String,
    pub name: String,
    pub is_light: bool,
    pub gui_bg: String,
    pub gui_panel: String,
    pub gui_fg: String,
    pub accent: String,
    pub term_bg: String,
    pub term_fg: String,
    pub cursor_local: String,
    pub cursor_remote: String,
    pub ansi: [String; 16],
}

fn default_language() -> String {
    "zh-CN".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_language")]
    pub language: String,
    pub theme_id: String,
    pub font_family: String,
    pub font_size: u16,
    pub scrollback: u32,
    pub cursor_blink: bool,
    pub cursor_style: String,
    pub double_click_close_tab: bool,
    pub confirm_before_close: bool,
    #[serde(default)]
    pub lock_passcode: Option<String>,
    #[serde(default = "default_true")]
    pub syntax_highlight: bool,
    /// Hide to the system tray instead of quitting when the window is closed.
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    /// Session log folder; empty means Documents/Nexterm/logs.
    #[serde(default)]
    pub log_dir: Option<String>,
    #[serde(default = "default_log_pattern")]
    pub log_file_pattern: String,
    #[serde(default = "default_true")]
    pub log_timestamp: bool,
    /// Frontend-only preferences (key bindings, toolbar layout, window options ...).
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

pub fn default_log_pattern() -> String {
    "%n/%n_%Y-%m-%d_%H-%M-%S.log".to_string()
}

/// The default before logs went into a folder per session.
pub const OLD_DEFAULT_LOG_PATTERN: &str = "%n_%Y-%m-%d_%H-%M-%S.log";

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            language: default_language(),
            theme_id: "dige-black".to_string(),
            font_family: "'Cascadia Mono', Consolas, 'Roboto Mono', 'Microsoft YaHei UI', monospace".to_string(),
            font_size: 14,
            scrollback: 50000,
            cursor_blink: false,
            cursor_style: "block".to_string(),
            double_click_close_tab: true,
            confirm_before_close: false,
            lock_passcode: None,
            syntax_highlight: true,
            close_to_tray: true,
            log_dir: None,
            log_file_pattern: default_log_pattern(),
            log_timestamp: true,
            extra: Default::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStateSnapshot {
    pub sessions: Vec<SessionConfig>,
    pub quick_commands: Vec<QuickCommand>,
    pub custom_themes: Vec<ImportedTheme>,
    pub settings: AppSettings,
    /// Local files that could not be used and were set aside, to tell the user once.
    #[serde(default)]
    pub notices: Vec<StorageNotice>,
}

/// A local data file this Windows account could not open (or a damaged one), kept as `kept`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageNotice {
    /// "sessions" / "credentials" (the list started empty) or "settings" (the parts that could not be
    /// opened, such as the sync configuration, were reset).
    pub file: String,
    pub kept: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryCandidate {
    pub source_type: String,
    pub label: String,
    pub path: String,
    pub item_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub sessions: Vec<SessionConfig>,
    pub themes: Vec<ImportedTheme>,
    #[serde(default)]
    pub quick_commands: Vec<QuickCommand>,
    pub summary: String,
    /// Entries left out (unsupported protocol / session type, malformed).
    #[serde(default)]
    pub skipped: usize,
    /// Sessions whose saved (encrypted) password was not imported.
    #[serde(default)]
    pub passwords_skipped: usize,
    /// Sessions using a key that could not be found as a file (pick it again).
    #[serde(default)]
    pub keys_missing: usize,
    /// Imported sessions that matched an existing one (imported before) and updated it.
    #[serde(default)]
    pub updated: usize,
    /// Logins for the credential manager (SecureCRT). Holds secrets: never sent to the
    /// frontend, `execute_import` saves them and reports the counts below.
    #[serde(skip)]
    pub credentials: Vec<crate::credentials::Credential>,
    /// Credentials added / updated in place (same name, imported before).
    #[serde(default)]
    pub credentials_added: usize,
    #[serde(default)]
    pub credentials_updated: usize,
    /// Credentials left out (password not decrypted, nothing usable saved).
    #[serde(default)]
    pub credentials_skipped: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStatePayload {
    pub instance_id: String,
    pub status: String,
    pub message: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_files_default_on_for_older_sessions() {
        let old: DesktopConfig = serde_json::from_str(r#"{"clipboard":true}"#).unwrap();
        assert!(old.clipboard_files);
        let off: DesktopConfig = serde_json::from_str(r#"{"clipboardFiles":false}"#).unwrap();
        assert!(!off.clipboard_files);
        assert!(DesktopConfig::default().clipboard_files);
    }
}
