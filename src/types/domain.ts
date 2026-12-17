export type ProtocolType =
  | "ssh"
  | "powershell"
  | "cmd"
  | "wsl"
  | "gitbash"
  | "custom"
  | "tcp"
  | "serial"
  | "telnet"
  | "rdp"
  | "vnc"
  | "adb"
  | "database"
  | "files"
  | "api";

/** RDP / VNC: graphical panes (`DesktopPane`), not terminals. */
export function isDesktopProtocol(protocol: ProtocolType | undefined): boolean {
  return protocol === "rdp" || protocol === "vnc";
}

/** Database engines (Rust `db::config::Engine`). */
export type DbEngine = "mysql" | "postgres" | "sqlite" | "sqlserver" | "redis" | "mongodb" | "clickhouse";

export type DbTlsMode = "" | "disable" | "prefer" | "require" | "verify-ca" | "verify-full";

/** Database session options (Rust `DbConfig`). The server is `host` / `port`. */
export interface DbConfig {
  engine: DbEngine;
  /** A server speaking the engine's protocol: "mariadb", "tidb", ... ("" the engine itself). */
  variant: string;
  database: string;
  /** SQLite database file. */
  file: string;
  readOnly: boolean;
  tls?: { mode: DbTlsMode; caFile: string; clientCert: string; clientKey: string } | null;
  /** Engine options: redis {db}, mongodb {uri, authSource, replicaSet, directConnection},
   *  sqlserver {auth, instance}, clickhouse {https}, sqlite {create}, all {queryTimeout, connectTimeout}. */
  options?: Record<string, unknown> | null;
  /** Pane state (frontend only). */
  view?: Record<string, unknown> | null;
}

/** File manager protocols (Rust `FilesConfig.backend`). */
export type FilesBackend = "sftp" | "scp" | "ftp" | "ftps" | "webdav" | "s3";

/** File manager session options (Rust `FilesConfig`). S3: the access key ID / secret are `username` / `password`. */
export interface FilesConfig {
  backend: FilesBackend;
  /** Folder opened first ("" = the login folder or the root). */
  path: string;
  /** WebDAV / S3: https. */
  https: boolean;
  /** WebDAV: URL path of the root, e.g. "/dav/". */
  basePath: string;
  /** FTP: "active" (direct connections only), else passive. */
  ftpMode: "" | "passive" | "active";
  /** FTPS: "implicit" (port 990), else explicit (AUTH TLS). */
  ftpsMode: "" | "explicit" | "implicit";
  region: string;
  /** S3 bucket ("" = the root lists buckets). */
  bucket: string;
  pathStyle: boolean;
  /** FTPS / WebDAV / S3: accept certificates that do not verify. */
  insecure: boolean;
}

/**
 * The collection of an API session (Rust `ApiConfig`): one in Nexterm's data folder
 * (`collectionId`, synced) or a folder on disk (`folder`, usually a git repository). Neither:
 * the built-in drafts collection.
 */
export interface ApiConfig {
  collectionId?: string;
  folder?: string;
  /** Environment selected when the session opens. */
  environment?: string;
  /**
   * A quick draft opened from an SSH pane whose session is not saved: the pane its requests go
   * through at first (the API pane starts with the route `{ kind: "pane", paneId }`).
   */
  pane?: string;
}

/** How a connection through a saved SSH session was reached (Rust `via::ViaRoute`). */
export interface ViaRoute {
  /** The session's name. */
  name: string;
  /** The SSH pane whose connection is borrowed; absent: a background login. */
  pane?: string;
}

/** Panes that are not terminals: no input, no broadcast, no screen to mirror or share. */
export function isTerminalSession(s: Pick<SessionConfig, "protocol" | "adb"> | undefined): boolean {
  if (!s) return true;
  return (
    !isDesktopProtocol(s.protocol) &&
    s.protocol !== "database" &&
    s.protocol !== "files" &&
    s.protocol !== "api" &&
    !(s.protocol === "adb" && s.adb?.view === "logcat")
  );
}

/** RDP / VNC session options (Rust `DesktopConfig`). */
export interface DesktopConfig {
  /** RDP logon domain. */
  domain: string;
  /** Fixed desktop size (resize "fixed"). */
  width: number;
  height: number;
  /** fit-window: the remote desktop follows the pane size; fixed: width x height. */
  resize: "fit-window" | "fixed";
  /** How the picture is drawn in the pane. */
  scale: "fit" | "actual" | "stretch";
  /** RDP color depth. */
  colorDepth: 16 | 24 | 32;
  /** RDP Network Level Authentication. */
  nla: boolean;
  /** Text clipboard sync. */
  clipboard: boolean;
  /** RDP: files and folders go through the clipboard too (needs `clipboard`). */
  clipboardFiles: boolean;
  /** VNC: never send input. */
  viewOnly: boolean;
  /** RDP audio: play here, leave on the remote computer, or off. */
  audio: "local" | "remote" | "off";
  /** Windows key combinations (Win+X, Alt+Tab, ...) while the pane has focus: send them to the
   *  remote computer, only in full screen, or leave them to this computer. */
  windowsKeys: "remote" | "fullscreen" | "local";
}

export const DEFAULT_DESKTOP: DesktopConfig = {
  domain: "",
  width: 1920,
  height: 1080,
  resize: "fit-window",
  scale: "fit",
  colorDepth: 32,
  nla: true,
  clipboard: true,
  clipboardFiles: true,
  viewOnly: false,
  audio: "local",
  windowsKeys: "remote",
};

export type AuthType = "password" | "privatekey" | "none";

/** Session data type (serial / TCP): text runs through the terminal, binary is a hex dump. */
export type DataType = "text" | "binary";

/** Protocols with a data type choice (Rust `SessionConfig::binary_data`). */
export function hasDataType(protocol: ProtocolType): boolean {
  return protocol === "serial" || protocol === "tcp";
}

export interface JumpHostConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  /** Login from the credential manager instead of the fields above. */
  credentialId?: string;
}

/** A saved remote node (Rust `node_manager.rs` `NodeSummary`); the device key never leaves the backend. */
export interface NodeSummary {
  /** 10 digits, no spaces. */
  id: string;
  name: string;
  /** Empty: the remote access relay. */
  relayUrl: string;
  /** Direct (LAN) address (`host:port`); empty: relay only. Tried before the relay. */
  direct: string;
  identityPub?: string | null;
  /** This computer is a trusted device of the node (reconnects need no password). */
  trusted: boolean;
  online: boolean;
}

/** What a node's HELLO says about it (Rust `node::proto::Hello`). */
export interface NodeHello {
  proto: number;
  version: string;
  os: string;
  arch: string;
  hostname: string;
  caps: string[];
  policy: unknown;
}

/** `node_status` and the `node-status` event. */
export interface NodeStatus {
  id: string;
  online: boolean;
  rttMs: number | null;
  hello: NodeHello | null;
  /** Why the link went down. */
  error?: string;
  /** Connecting, and the node's owner has to confirm first. */
  waiting?: boolean;
}

export interface NodeConnected {
  node: NodeSummary;
  status: NodeStatus;
  /** Trusting this computer failed; the link is still up. */
  trustError: string | null;
}

/** Error prefix of a connection that needs the node's password. */
export const NODE_AUTH_REQUIRED = "node_auth_required";

/** A credential as the backend shows it: no secrets (Rust `credentials.rs`). */
export interface CredentialSummary {
  id: string;
  name: string;
  /** "": the session's own user name is used. */
  username: string;
  authType: AuthType;
  privateKeyPath?: string | null;
  hasPassword: boolean;
  hasPassphrase: boolean;
  /** Usable as a session login (SSH / RDP / VNC). */
  login: boolean;
  /** Usable as a OneKey: sent into a pane when its output shows a matching prompt. */
  onekey: boolean;
  expect: OnekeyExpect;
  /** Sessions it is offered in; null / missing = every session. */
  appliesTo?: OnekeyTargets | null;
  /** Sessions using it (themselves, their jump host, or their OneKey list). */
  usedBy: number;
}

/** A OneKey prompt rule: the text before the cursor must end with a match (Rust `credentials::Expect`). */
export interface Expect {
  /** "": never matched automatically. */
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
}

/** Where a OneKey is offered: these sessions, and every session in these groups ("A>B" covers "A>B>C"). */
export interface OnekeyTargets {
  sessions: string[];
  groups: string[];
}

export interface OnekeyExpect {
  username: Expect;
  password: Expect;
}

/** What a OneKey sends into a pane. */
export type AutofillField = "username" | "password";

/** A secret left out keeps the saved one; "" clears it. */
export interface CredentialInput {
  id?: string;
  name: string;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  login: boolean;
  onekey: boolean;
  expect: OnekeyExpect;
  appliesTo?: OnekeyTargets | null;
}

/** One `SessionConfig.env` entry (Rust `EnvVar`). */
export interface EnvVar {
  name: string;
  value: string;
}

export interface SessionConfig {
  id: string;
  label: string;
  group: string;
  /** Icon in the session sidebar instead of the protocol mark, "<shape>-<color>" as quick commands. */
  icon?: string;
  /** Free-form notes (what runs on the server, environment, ...). Frontend only: kept by the backend's `extra`. */
  notes?: string;
  protocol: ProtocolType;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  credentialHandoff?: boolean;
  privateKeyPath?: string;
  passphrase?: string;
  /** Login from the credential manager, filled in by the backend when connecting. */
  credentialId?: string;
  jumpHost?: JumpHostConfig | null;
  /** ADB device and view (shell terminal or logcat tab). */
  adb?: AdbConfig | null;
  /** Database engine and options (protocol "database"). */
  db?: DbConfig | null;
  /** File manager protocol and options (protocol "files"). */
  files?: FilesConfig | null;
  /** The collection of an API workbench session (protocol "api"). */
  api?: ApiConfig | null;
  /** Remote node (10-digit ID) the first hop goes through (SSH / Telnet / TCP). */
  node?: string | null;
  /**
   * A saved SSH session (its id) this session goes through (database, file and remote desktop
   * sessions; Rust `via.rs`). Replaces the jump host, proxy and node. See `utils/viaSession.ts`.
   */
  via?: string;
  term: string;
  keepAliveSecs: number;
  startupCommand?: string;
  /** SSH: run this on an exec channel to serve SFTP instead of the `sftp` subsystem (e.g. `sudo /usr/lib/openssh/sftp-server`, to browse as root). Read by the backend from the session's extra fields. */
  sftpCommand?: string;
  /** Exported into the shell by shell integration (SSH, WSL, Git Bash); values are literal. */
  env?: EnvVar[];
  workingDir?: string;
  shellCommand?: string;
  serial?: SerialConfig | null;
  /** Start a session log as soon as it connects. */
  autoLog?: boolean;
  proxy?: ProxyConfig | null;
  tunnels?: TunnelConfig[];
  x11?: X11Config | null;
  /** Remote charset ("" = UTF-8). */
  charset?: string;
  /** Serial / TCP: "binary" shows received bytes as a hex dump and sends bytes as is (WindTerm session.dataType). */
  dataType?: DataType;
  /** Anti-idle: seconds without input before `antiIdleString` is sent; 0 / missing = off (Rust `anti_idle.rs`). */
  antiIdleSecs?: number;
  /** Anti-idle string with escapes (\0 \n \r \t \b \e \\ \xHH); empty = \0. */
  antiIdleString?: string;
  /** Highlight scheme ("" = auto). */
  system?: HighlightSystem | "";
  /** Accept any SSH host key without asking. */
  skipHostKeyCheck?: boolean;
  /** RDP / VNC display options. */
  desktop?: DesktopConfig | null;
  /** Per-session terminal key / bell behaviour. */
  termOptions?: TerminalOptions;
  /** Default tab color for this session. */
  tabColor?: string | null;
  /** The only OneKeys offered in this session (credential ids); missing = all that apply to it, [] = none. */
  onekeys?: string[];
}

/** A keyword / pattern painted in one pane's output (TerminalLeafNode.highlightRules). */
export interface HighlightRule {
  id: string;
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** background: colored box with contrasting text; text: colored text only. */
  mode: "background" | "text";
  color: string;
  /** Text color for background mode ("" / null = automatic contrast). */
  textColor?: string | null;
  enabled: boolean;
}

export type HighlightSystem = "linux" | "powershell" | "cmd" | "macos" | "routeros" | "none";

/** Triggers whose matching and actions are built in (WindTerm's built-in triggers). */
export type BuiltinTrigger = "hyperlink" | "hexConverter" | "timestampConverter" | "unarchiver";

/**
 * A pattern recognized in terminal output (Settings > Triggers, WindTerm triggers):
 * hovering a match shows its tooltip, clicking it runs its action.
 */
export interface TriggerRule {
  id: string;
  /** Shown in Settings (built-ins show their translated name instead). */
  name: string;
  enabled: boolean;
  /** Built-in trigger: pattern, tooltip and action come from the app (utils/triggers.ts). */
  builtin?: BuiltinTrigger;
  /** JavaScript regular expression; named groups become ${name} in the tooltip and action. */
  pattern: string;
  caseSensitive: boolean;
  /** Text with ${name} placeholders (simple HTML allowed), or a JavaScript function `(captures) => string`. */
  tooltip?: string;
  /** What clicking a match does. */
  action?: "none" | "sendText" | "openLink";
  /** Text to type (\n = Enter) or link to open, with ${name} placeholders. */
  actionText?: string;
  /** Plain click, or Ctrl + click (default). */
  activation?: "click" | "ctrlClick";
}

export interface ProxyConfig {
  /** "command" = OpenSSH-style ProxyCommand (SSH only): `command`'s stdin / stdout carry the first hop. */
  kind: "none" | "socks5" | "socks4" | "http" | "command";
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
  /** ProxyCommand with %h / %p / %r placeholders. */
  command?: string | null;
}

export interface TunnelConfig {
  name: string;
  /** dynamic = local SOCKS4/4a/5 server, each connection a direct-tcpip channel (ssh -D). */
  kind: "local" | "remote" | "dynamic";
  listenHost: string;
  listenPort: number;
  targetHost: string;
  targetPort: number;
  enabled: boolean;
}

export interface X11Config {
  enabled: boolean;
  display: string;
}

export interface TerminalOptions {
  /** Backspace sends DEL (^?) or BS (^H). */
  backspaceKey: "del" | "ctrl-h";
  /** Delete sends the VT sequence ESC[3~ or DEL. */
  deleteKey: "vt" | "del";
  /** Enter sends CR, CR LF or LF. */
  enterKey: "cr" | "crlf" | "lf";
  bell: "none" | "sound" | "visual";
  /** Treat Alt as Meta (ESC prefix). Superseded by metaKey when that is set. */
  altIsMeta: boolean;
  /**
   * Which key acts as Meta (sends ESC + key), like WindTerm's terminal.metaModifierKey:
   * both Alt keys, only the left / right one (keeps AltGr for typing), the Windows key, or none.
   */
  metaKey?: MetaKeyMapping;
  /**
   * Columns for East Asian Ambiguous characters (● ─ │ ■ ★ ...): "auto" makes them two wide
   * with a CJK charset (GBK, Big5, ...), like the BBS / menus written for those charsets expect.
   */
  ambiguousWidth?: AmbiguousWidth;
}

export type AmbiguousWidth = "auto" | "narrow" | "wide";

export type MetaKeyMapping = "alt" | "leftAlt" | "rightAlt" | "win" | "none";

export const DEFAULT_TERMINAL_OPTIONS: TerminalOptions = {
  backspaceKey: "del",
  deleteKey: "vt",
  enterKey: "cr",
  bell: "visual",
  altIsMeta: true,
};

/** Effective Meta key of a session (older sessions only have altIsMeta). */
export function metaKeyOf(o: TerminalOptions): MetaKeyMapping {
  return o.metaKey ?? (o.altIsMeta === false ? "none" : "alt");
}

export interface SerialConfig {
  baudRate: number;
  dataBits: number;
  parity: "none" | "odd" | "even";
  stopBits: number;
  flowControl: "none" | "software" | "hardware";
  /** Show typed characters locally (devices that do not echo). */
  localEcho?: boolean;
}

export interface QuickCommand {
  id: string;
  label: string;
  group: string;
  /** Text sent to the terminal; line breaks are sent as Enter (CR). */
  command: string;
  /** Press Enter after the text. */
  appendNewline: boolean;
  /** "shape-color" (WindTerm quick.icon without "session::"), e.g. "tag-coral". */
  icon?: string;
  /** Key combo that runs it, e.g. "Alt+1" (same notation as AppSettings.keymap). */
  shortcut?: string;
  /** "text" (default) sends `command`; "action" runs the app action `action`. */
  kind?: "text" | "action";
  action?: string;
  /** Decode backslash escapes (\r \n \t \xHH ...) when sending, like WindTerm. Set on WindTerm imports. */
  escapes?: boolean;
}

/** How the quick bar lays out its commands (Quick Commands dialog options). */
export interface QuickBarSettings {
  /** Group order, including groups without commands yet. */
  groups?: string[];
  /** Show every group's commands at once (off: one group at a time). */
  multiGroups?: boolean;
  /** With several groups shown, label each one. */
  groupTitles?: boolean;
  /** Sort commands by label instead of their own order. */
  sortAlpha?: boolean;
}

/** Terminal background image (see utils/themeCustom.ts for defaults and limits). */
export interface TerminalBackground {
  /** Stored file name in `<data>/backgrounds/` ("" or missing = no image). */
  file?: string;
  /** How strongly the image shows over the theme's background color, 0.05 - 1. */
  opacity?: number;
  /** Blur in px, 0 - 20. */
  blur?: number;
  fit?: "cover" | "contain" | "tile" | "center";
}

export interface ThemeDefinition {
  id: string;
  name: string;
  isLight: boolean;
  guiBg: string;
  guiPanel: string;
  guiFg: string;
  accent: string;
  termBg: string;
  termFg: string;
  cursorLocal: string;
  cursorRemote: string;
  ansi: [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
}

/** Where the configuration is stored (Rust `storage_location`). */
export type StorageMode = "app" | "user" | "custom";

export interface StorageLocationInfo {
  mode: StorageMode;
  /** The data folder this run uses. */
  currentDir: string;
  appDir: string;
  userDir: string;
  customPath: string;
  askAtStartup: boolean;
  appDirWritable: boolean;
  firstRun: boolean;
  fallbackError?: string | null;
}

export interface StorageApplyOutcome {
  restartRequired: boolean;
  keptExisting: boolean;
}

/** A font family installed on this computer (Rust `fonts::SystemFont`). */
export interface SystemFont {
  name: string;
  monospace: boolean;
}

export interface AppSettings {
  language: "zh-CN" | "en-US" | string;
  themeId: string;
  fontFamily: string;
  fontSize: number;
  scrollback: number;
  cursorBlink: boolean;
  cursorStyle: "block" | "underline" | "bar";
  confirmBeforeClose: boolean;
  lockPasscode?: string | null;
  syntaxHighlight: boolean;
  closeToTray: boolean;
  logDir?: string | null;
  logFilePattern: string;
  logTimestamp: boolean;
  /** Copy selected text to the clipboard automatically. */
  copyOnSelect?: boolean;
  /** Right-click in a terminal: open the menu, or paste. */
  rightClickAction?: "menu" | "paste";
  /** Extra characters that end a word on double-click selection. */
  wordSeparators?: string;
  alwaysOnTop?: boolean;
  /** Image behind the terminals (kept in settings.extra on the Rust side; synced with the image, see sync.rs). */
  background?: TerminalBackground;
  /** Window opacity 0.2 - 1. */
  windowOpacity?: number;
  /** actionId -> key combo, e.g. "Ctrl+Shift+F"; "" disables the shortcut. */
  keymap?: Record<string, string>;
  /** Toolbar buttons the user hid. */
  toolbarHidden?: string[];
  /** Quick bar layout and group order (kept in settings.extra on the Rust side). */
  quickBar?: QuickBarSettings;
  /** Toolbar defaults applied (see DEFAULT_TOOLBAR_HIDDEN); missing on older settings. */
  toolbarLayout?: number;
  /** Folder for files received over ZModem ("" = Downloads). */
  zmodemDownloadDir?: string;
  /** Show the line timestamp margin in new terminals. */
  showTimestamps?: boolean;
  /** Timestamps with milliseconds. */
  timestampMs?: boolean;
  /** Line numbers in the timestamp margin (default on). */
  gutterLineNumbers?: boolean;
  /** Background bands on the cursor's line and on the line last clicked (default on). */
  highlightCurrentLine?: boolean;
  /** Triggers (missing = the defaults, see utils/triggers.ts). */
  triggers?: TriggerRule[];
  /** Underline trigger matches on screen (default on). */
  triggerUnderline?: boolean;
  /** Lines scrolled per mouse wheel notch (WindTerm default 3). */
  wheelScrollLines?: number;
  /** Mark background tabs that print output (default on). */
  tabActivity?: boolean;
  /** Show the host the shell is on (OSC 7 / title / prompt) after the tab name (default on). */
  tabHostname?: boolean;
  /** Show the command running in the pane (make, colcon build ...) on its tab (default on). */
  tabCommand?: boolean;
  /** Load shell integration (OSC 133 / 633 / 7) into SSH and WSL bash / zsh / fish and local PowerShell (default on; read by the backend from settings.extra). */
  shellIntegration?: boolean;
  /** MCP agents get request_control without a confirmation dialog. */
  mcpAutoAllow?: boolean;
  /** Keep every pane's whole output in the backend and scroll back through all of it (default on; read by the backend from settings.extra). */
  fullHistory?: boolean;
  /** Compressed history kept in memory per pane, in MB (default 32); older parts go to encrypted temp files. */
  fullHistoryMemoryMb?: number;
  /** Temp-file space per pane, in MB (default 2048; 0 = memory only, oldest lines dropped). */
  fullHistoryDiskMb?: number;
  /** The old 50000-line scrollback default was lowered once (full history holds the rest). */
  scrollbackMigrated?: boolean;
  /** Guess agent state from the screen when its hooks are not installed (default on). */
  agentScreenDetect?: boolean;
  /** Windows notification when an agent finishes, needs approval or fails (default on). */
  agentNotify?: boolean;
  /** Check GitHub for a newer release at startup (default on). */
  checkUpdates?: boolean;
  /** API workbench: record sent requests in this computer's history (default on; read by the backend from settings.extra). */
  apiHistory?: boolean;
  /** API workbench: requests kept in the history (default 500, 10 - 100000). */
  apiHistoryLimit?: number;
  /** A release the user chose to skip: no startup prompt for it (a newer one prompts again). */
  skippedUpdateVersion?: string;

  // ---- WindTerm parity (see utils/settingsDefaults.ts for the defaults) ----

  /** Ask before closing a tab with a live connection (terminal.askBeforeCloseTab). */
  askBeforeCloseTab?: boolean;
  /** Closing the main window: ask, hide to the tray, or quit (see utils/closeAction.ts). */
  closeAction?: "ask" | "tray" | "quit";
  /** Ask before quitting / closing the main window with sessions open (terminal.askBeforeCloseWindow). */
  askBeforeCloseWindow?: boolean;
  /** Confirm pasting multi-line text (terminal.screen.pasteDialog). */
  pasteConfirm?: boolean;
  /** ... also in full-screen programs like vim (terminal.altScreen.pasteDialog). */
  pasteConfirmAltScreen?: boolean;

  /** Command history (terminal.commandHistory.*). */
  history?: HistorySettings;
  /** Auto completion popup (terminal.autoComplete.*). */
  autoComplete?: AutoCompleteSettings;
  /** OneKeys offered at prompts in the terminal (WindTerm OneKeys). */
  onekey?: OnekeySettings;
  /** Fold markers beside each command's output. */
  foldMargin?: boolean;

  /** Open sessions at startup (terminal.startupSessions). */
  startupSessions?: "none" | "last" | "selected";
  startupSessionIds?: string[];
  /** Lock the window after this many idle minutes; 0 = never (application.lockScreenTimeout). */
  lockScreenTimeout?: number;

  /** Mouse behaviour in terminals (terminal.rightClickAction, terminal.mouseTracking.*). */
  mouse?: MouseSettings;
  /** Tab bar mouse actions (tabbar.doubleClickAction / middleClickAction). */
  tabDoubleClick?: TabMouseAction;
  tabMiddleClick?: TabMouseAction;
  /** Switch to a tab when the mouse rests on it (default on). */
  tabHoverSwitch?: boolean;
  /** Show action buttons when hovering over a session in the session sidebar (default on). */
  sidebarHoverActions?: boolean;

  /** Display details (text.alternatingLineColors / whiteSpaceVisibility / wrapSymbolVisible). */
  alternateRowColors?: boolean;
  showWhitespace?: "none" | "all" | "leading" | "trailing";
  showWrapMarks?: boolean;

  /** OSC 52 from remote programs (session.allowRemoteWriteClipboard / ReadClipboard). */
  remoteClipboardWrite?: ClipboardPermission;
  remoteClipboardRead?: ClipboardPermission;

  /** Session log: split size in MB (0 = never), line template, transcript or raw output. */
  logMaxSizeMb?: number;
  logLinePattern?: string;
  /** "text" is the older name of "transcript". */
  logType?: "transcript" | "text" | "raw";
  /** When to start a new file; unset: "size" if logMaxSizeMb > 0, else "session". */
  logRotation?: "session" | "daily" | "hourly" | "size";
  /** Raw: keep ZModem / X / YMODEM transfer bytes (default off). */
  logBinaryPayload?: boolean;

  /** X/Y/ZModem upload commands and packet sizes (xmodem.uploadCommand ...). */
  modem?: ModemSettings;

  /** SSH file browser (SFTP / SCP). */
  sftp?: SftpSettings;

  /** Duplicate / split an SSH tab over its existing connection (no new login). */
  reuseSshConnection?: boolean;

  /** Built-in X server (xserver.*). */
  xserver?: XServerSettings;

  /** Proxy for the app's own HTTP requests (updates, config sync, plugins). Stays on this computer. */
  httpProxy?: HttpProxySettings;

  /** Remote access through a self-hosted relay (remote.*). */
  remote?: RemoteSettings;

  /** Config sync to S3 / WebDAV / a folder. Stays on this computer (never synced itself). */
  sync?: SyncSettings;

  /** Session sidebar order: saved order, name, most recently used, most used. */
  sessionSort?: "default" | "name" | "recent" | "frequent";
  /** Sections above the session tree. Visibility is independent of folding. */
  sessionSections?: SessionSections;
  /** Session sidebar folders by group path ("A>B"): created empty, dragged order, icon. */
  sessionFolders?: Record<string, SessionFolderMeta>;
}

export interface SessionSections {
  showRecent?: boolean;
  showFrequent?: boolean;
  /** Saved session IDs, most recently pinned first. */
  pinned?: string[];
  /** Removed sessions stay out of the automatic ranking until added again. */
  excluded?: string[];
}

export interface SessionFolderMeta {
  /** "<shape>-<color>", as quick command icons. */
  icon?: string;
  /** Position among its sibling folders in the saved order (set by dragging). */
  order?: number;
  /** Created by the user: shown even with no session in it. */
  keep?: boolean;
}

/** What export / import / sync carry. Mirrors Rust `sync::CATEGORIES`. */
export type SyncCategory = "sessions" | "quickCommands" | "themes" | "settings" | "senders" | "history" | "plugins" | "api" | "credentials";

export type SyncProvider = "none" | "s3" | "webdav" | "gist" | "folder";

/** Mirrors Rust `sync::SyncConfig` (plus the frontend-only auto sync options). */
export interface SyncSettings {
  provider: SyncProvider;
  s3: {
    /** Empty: AWS. R2 / MinIO / OSS / COS ... give their endpoint. */
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix: string;
    pathStyle: boolean;
  };
  webdav: { url: string; username: string; password: string };
  folder: { path: string };
  /** GitHub Gist: token with the gist scope; empty gistId = find / create by file name. */
  gist: { token: string; gistId: string; apiUrl: string };
  fileName: string;
  /** Encrypts the synced file (AES-256-GCM); empty = plain JSON. */
  password: string;
  categories: SyncCategory[];
  /** Sync at startup and every intervalMin minutes (0 = startup only; default 1 day). */
  autoSync: boolean;
  intervalMin: number;
  /** Earlier uploads kept next to the remote file (0 = none). */
  keepVersions: number;
  /** Local backups kept in `<data>/backups` (at least 1). */
  keepBackups: number;
}

/** Mirrors Rust `sync::RemoteVersion`. */
export interface RemoteConfigVersion {
  name: string;
  exportedAt: string;
  device: string;
  hash: string;
  encrypted: boolean;
  size: number;
}

/** Mirrors Rust `sync::LocalBackup`. */
export interface LocalConfigBackup {
  name: string;
  /** Unix ms. */
  time: number;
  categories: SyncCategory[];
}

/** Mirrors Rust `sync::BundleInfo`. */
export interface ConfigBundleInfo {
  encrypted: boolean;
  exportedAt: string;
  device: string;
  /** Unknown (null) while the file is encrypted. */
  categories: SyncCategory[] | null;
}

export type SyncResult = "uploaded" | "downloaded" | "merged" | "upToDate" | "conflict";

/** Mirrors Rust `sync::SyncOutcome`. */
export interface SyncOutcome {
  result: SyncResult;
  applied: SyncCategory[];
  remoteDevice: string;
  remoteTime: string;
  at: number;
}

/** Mirrors Rust `sync::SyncState`. */
export interface SyncStateInfo {
  target: string;
  lastSync: number;
  lastResult: string;
}

/** Mirrors Rust `remote::RemoteConfig`. */
export interface RemoteSettings {
  agentHistory?: boolean;
  enabled: boolean;
  /** Base address of the relay, e.g. https://relay.example.com */
  relayUrl: string;
  /** Must match the relay's HOST_TOKEN when it sets one. */
  hostToken: string;
  /** Phones may only watch. */
  readOnly: boolean;
}

export interface HistorySettings {
  enabled: boolean;
  /** Keep commands this many days. */
  days: number;
  /** At most this many commands. */
  size: number;
  /** Completion and the history panel use the current session's commands only. */
  perSession: boolean;
}

export interface OnekeySettings {
  /** List the matching OneKeys when a prompt shows up. */
  enabled: boolean;
  /** Send right away when exactly one OneKey matches. */
  autoSend: boolean;
}

export interface AutoCompleteSettings {
  enabled: boolean;
  /** Characters typed before suggestions appear. */
  threshold: number;
  visibleRows: number;
  /** Select the best match right away (Enter / Tab accepts it). */
  preselect: boolean;
  history: boolean;
  quickCommands: boolean;
  commandNames: boolean;
  /** On-demand completion of executables and scripts in the current directory. */
  directory?: boolean;
  commandOptions: boolean;
}

export type ClipboardPermission = "deny" | "ask" | "allow";
export type TabMouseAction = "close" | "rename" | "duplicate" | "reconnect" | "none";

export interface MouseSettings {
  rightClick: "menu" | "paste" | "copyPaste" | "none";
  middleClick: "paste" | "pasteSelection" | "menu" | "none";
  doubleClick: "word" | "wordCopy" | "line" | "none";
  /** Ctrl + wheel changes the font size. */
  ctrlWheelZoom: boolean;
  /**
   * Mouse events sent to programs that track the mouse (vim, tmux, htop ...).
   * Off: the event stays local (selection, menu, scrolling) even then.
   */
  tracking: {
    click: boolean;
    doubleClick: boolean;
    middleClick: boolean;
    rightClick: boolean;
    move: boolean;
    wheel: boolean;
  };
}

/** SSH file browser and its transfer queue (settings.sftp; the backend reads `concurrency`). */
export interface SftpSettings {
  /** Transfers running at the same time (1 - 16). */
  concurrency: number;
  /** What to do when the target already exists. */
  conflict: "ask" | "overwrite" | "skip" | "rename" | "newer";
  /** Keep modification / access times. */
  preserveTimes: boolean;
  /** auto: SFTP, SCP when the server has no SFTP subsystem. */
  protocol: "auto" | "sftp" | "scp";
  /** Follow the terminal's directory (OSC 7, needs shell integration). */
  followCwd: boolean;
  showHidden: boolean;
  /** Program for "Edit locally" ("" = the program Windows uses for the file type). */
  editor: string;
  /** Last local folder downloads went to ("" = Downloads). */
  downloadDir: string;
  /** Bookmarked folders (bookmarks bar). Recent folders stay on this machine (localStorage). */
  bookmarks: SftpBookmark[];
}

/** A bookmarked folder of the file browser (utils/sftpBookmarks.ts). */
export interface SftpBookmark {
  id: string;
  /** Absolute, or "~/..." under the home folder. */
  path: string;
  /** Shown instead of the folder's name. */
  label?: string;
  /** `user@host:port` it belongs to; missing = shown on every server. */
  host?: string;
}

export interface ModemSettings {
  zmodemUploadCommand: string;
  /** `%f` is replaced by the file name. */
  xmodemUploadCommand: string;
  ymodemUploadCommand: string;
  xmodemPacket: 128 | 1024;
  ymodemPacket: 128 | 1024;
}

export interface XServerSettings {
  enabled: boolean;
  autoStart: boolean;
  path: string;
  display: number;
  windowMode: "multiwindow" | "rootless" | "fullscreen" | "windowed";
  clipboard: boolean;
  primarySelection: boolean;
  keyhook: boolean;
  trayIcon: boolean;
  xkbLayout: string;
  xkbModel: string;
  disableAccessControl: boolean;
  extraArgs: string;
}

/** One entry of the command history. */
export interface HistoryEntry {
  command: string;
  /** Last time it ran (ms). */
  time: number;
  count: number;
  /** Session label it last ran in. */
  session?: string;
  /** Session it belongs to (historyKeyOf); absent in entries from older versions. */
  key?: string;
  /** Directory at submission, when reported by the shell. */
  cwd?: string;
}

/** A saved text in the Sender panel. */
export interface SenderItem {
  id: string;
  name: string;
  text: string;
  /** Send each line separately, waiting lineDelay ms in between. */
  lineDelay: number;
  /** Repeat the whole text; 0 = until stopped. */
  repeat: number;
  /** Pause between repeats, ms. */
  interval: number;
  /** Line ending sent after each line. */
  eol: "cr" | "lf" | "crlf" | "none";
  target: "active" | "visible" | "all" | "selected";
  /** "hex": each line is hex bytes ("48 65 6C"), sent as raw bytes (default "text"). */
  mode?: "text" | "hex";
}

export interface AppStateSnapshot {
  sessions: SessionConfig[];
  quickCommands: QuickCommand[];
  customThemes: ThemeDefinition[];
  settings: AppSettings;
  /** Local files that could not be used and were set aside (shown to the user once). */
  notices?: StorageNotice[];
}

/** A local data file this Windows account could not open (or a damaged one), kept as `kept`. */
export interface StorageNotice {
  /** "sessions" / "credentials": the list started empty; "settings": the parts that could not be opened were reset. */
  file: "sessions" | "credentials" | "settings";
  kept: string;
}

export interface DiscoveryCandidate {
  sourceType: "windterm_sessions" | "openssh_config" | "windterm_theme" | string;
  label: string;
  path: string;
  itemCount: number;
}

export interface ImportResult {
  sessions: SessionConfig[];
  themes: ThemeDefinition[];
  quickCommands: QuickCommand[];
  summary: string;
  /** Entries left out (unsupported protocol / type, malformed). */
  skipped?: number;
  /** Sessions whose saved, encrypted password was not imported. */
  passwordsSkipped?: number;
  /** Sessions using a key that was not found as a file. */
  keysMissing?: number;
  /** Sessions that matched one imported before and updated it instead of adding a copy. */
  updated?: number;
  /** Logins saved to the credential manager (SecureCRT), new / updated in place by name. */
  credentialsAdded?: number;
  credentialsUpdated?: number;
  /** Credentials left out (password not decrypted, nothing usable saved). */
  credentialsSkipped?: number;
}

export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface TerminalStatePayload {
  instanceId: string;
  status: ConnectionStatus;
  message?: string | null;
}

/** MCP agent control of a pane (mcp.rs ControlView). */
export type AiControlMode = "active" | "paused";

export interface AiControl {
  instanceId: string;
  mode: AiControlMode;
  title: string;
  /** What the agent is doing right now (a command line), shown in the pane banner. */
  activity: string | null;
}

/** An agent asking to operate a pane (MCP request_control; mcp.rs ControlRequest). */
export interface AiControlRequest {
  requestId: string;
  instanceId: string;
  /** "Claude Code", "Codex" ... */
  client: string;
  /** What the agent wants to do, in its own words. */
  reason: string;
  /** The pane is paused: the agent asks to continue. */
  resume: boolean;
  /** Session name of the pane. */
  title: string;
}

/** An agent asking to open a session in a new tab (MCP open_session; mcp.rs OpenRequest). */
export interface AiOpenRequest {
  rdpLink?: RdpTerminalLink | null;
  requestId: string;
  client: string;
  reason: string;
  /** MCP auto-approval is enabled in Nexterm settings. */
  autoAllow: boolean;
  /** A saved session ... */
  sessionId: string | null;
  /** ... or a quick connect line. */
  target: string | null;
  label: string;
  summary: string;
}

/** The main window's answer (mcp.rs OpenResult). */
export interface AiOpenResult {
  accept: boolean;
  pane?: string;
  needsLogin?: boolean;
  error?: string;
  title?: string;
}

/** Agent CLIs the pane menu can copy a setup command for. */
export type McpClient = "claude" | "codex" | "agy";

/** Pane screen for the MCP `read_screen` tool (mcp.rs ScreenSnapshot). */
export interface McpScreenSnapshot {
  text: string;
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  alternate: boolean;
}

export type SplitDirection = "horizontal" | "vertical";

/** A runtime link to a specific RDP login. Never restored on startup. */
export interface RdpTerminalLink {
  pane: string;
  connection: string;
  console: string;
}

export interface TerminalLeafNode {
  rdpLink?: RdpTerminalLink;
  kind: "leaf";
  paneId: string;
  session: SessionConfig;
  status: ConnectionStatus;
  statusMessage?: string;
  rows: number;
  cols: number;
  reconnectCount: number;
  /** Custom tab title set by the user (rename). */
  title?: string;
  /** Tab color (CSS color) set from the tab menu. */
  color?: string | null;
  /** The connection already exists (tab moved from another window): do not connect. */
  attached?: boolean;
  /** Serialized screen + scrollback to restore when attaching. */
  restoreContent?: string;
  /** Locked: the tab cannot be closed and the connection cannot be dropped. */
  locked?: boolean;
  /** Open this SSH tab on the live connection of that pane (first connect only). */
  reuseFrom?: string;
  /** When the connection last came up (status bar uptime). Frontend only. */
  connectedAt?: number;
  /** Text highlights of this pane only (not a setting; moves with the tab). Frontend only. */
  highlightRules?: HighlightRule[];
}

/** A split area with its own tab bar; every tab is one terminal. */
export interface PaneGroup {
  kind: "group";
  id: string;
  tabs: TerminalLeafNode[];
  activeTabId: string;
}

export interface GroupSplitNode {
  kind: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
}

export type LayoutNode = PaneGroup | GroupSplitNode;

export interface WorkspaceState {
  root: LayoutNode | null;
  activeGroupId: string | null;
}

/** WindTerm-style sync channels: input typed in a pane goes to every pane in its channel. */
export type SyncChannel = "A" | "B" | "C" | "D";

/**
 * off: no broadcast; visible: the active tab of every split group; all: every
 * terminal; channels: panes that joined the same channel (A-D) via the pane menu.
 */
export type SyncInputScope = "off" | "visible" | "all" | "channels";

/** Result of the update check (Rust `update::UpdateInfo`). */
export interface UpdateInfo {
  current: string;
  latest: string;
  available: boolean;
  url: string;
  notes: string;
  publishedAt?: string | null;
  /** Can be downloaded and installed from the app (else: open `url`). */
  canInstall: boolean;
}

/** Rust `http_proxy`: system (default) = environment variables, then the Windows proxy settings. */
export type HttpProxyMode = "system" | "direct" | "custom";

export interface HttpProxySettings {
  mode: HttpProxyMode;
  /** For "custom": http://, https://, socks5:// or socks5h://; a bare host:port means http. */
  url?: string;
}

/** `update-progress` event while an update downloads (Rust `update::Progress`). */
export interface UpdateProgress {
  received: number;
  /** 0 when the size is not known. */
  total: number;
}

/** ADB session options (Rust `AdbConfig`). A WLAN device's address is `host` / `port`. */
export interface AdbConfig {
  /** Device serial on the adb server; empty = the only connected device. */
  serial: string;
  connect: "usb" | "wlan";
  /** shell: terminal pane; logcat: log tab (`LogcatPane`). */
  view: "shell" | "logcat";
  /** SSH pane (id) whose host runs the adb server: devices on a remote Linux machine. */
  via?: string | null;
  /** Logcat tab state (filters, buffers). */
  logcat?: LogcatPrefs | null;
}

export interface LogcatPrefs {
  /** Lowest level shown. */
  level: "V" | "D" | "I" | "W" | "E" | "F";
  /** Free-form query: words, `tag:` / `-tag:`, `pid:`, `package:`, `/regex/`. */
  query: string;
  buffers: string[];
  /** Lines kept in the tab (older ones dropped). */
  maxLines: number;
}

export const DEFAULT_LOGCAT: LogcatPrefs = { level: "V", query: "", buffers: ["main", "system", "crash"], maxLines: 200000 };

/** A logcat tab: an ADB session showing the device log instead of a shell. */
export function isLogcatSession(s: Pick<SessionConfig, "protocol" | "adb"> | undefined): boolean {
  return s?.protocol === "adb" && s.adb?.view === "logcat";
}

/** One device the adb server knows (Rust `adb::client::DeviceInfo`). */
export interface AdbDeviceInfo {
  serial: string;
  /** "device" when ready; "unauthorized", "offline", ... */
  state: string;
  model: string;
  product: string;
  device: string;
  transport: "usb" | "tcp";
}

export interface AdbStatus {
  path: string | null;
  serverVersion: number | null;
}

export interface AdbAppInfo {
  package: string;
  apk: string;
  uid: number | null;
  system: boolean;
  disabled: boolean;
  versionName: string | null;
  versionCode: string | null;
}

export type AdbAppAction = "launch" | "forceStop" | "clear" | "uninstall" | "uninstallKeepData" | "disable" | "enable";

export interface AdbProcessInfo {
  pid: number;
  ppid: number;
  user: string;
  cpu: number;
  /** KB */
  rss: number;
  state: string;
  name: string;
}

export interface AdbDeviceProps {
  manufacturer: string;
  model: string;
  android: string;
  sdk: string;
  abi: string;
}

/** One parsed logcat line (Rust `adb::logcat::LogEntry`). */
export interface LogEntry {
  ts: string;
  pid: number;
  tid: number;
  uid: number | null;
  level: string;
  tag: string;
  msg: string;
}

export interface MirrorInfo {
  deviceName: string;
  width: number;
  height: number;
}

/** A finished screen recording (Rust `adb::scrcpy::RecordResult`); a rotation starts a new file. */
export interface MirrorRecordResult {
  files: string[];
  frames: number;
  durationMs: number;
}

/** Input for the screen mirror (Rust `adb::scrcpy::MirrorInput`). */
export type MirrorInput =
  | { type: "key"; keycode: number; down: boolean; meta?: number; repeat?: number }
  | { type: "text"; text: string }
  | { type: "touch"; action: 0 | 1 | 2; x: number; y: number; w: number; h: number }
  | { type: "scroll"; x: number; y: number; w: number; h: number; hscroll: number; vscroll: number }
  | { type: "backOrScreenOn" }
  | { type: "expandNotifications" }
  | { type: "expandSettings" }
  | { type: "collapsePanels" }
  | { type: "getClipboard" }
  | { type: "setClipboard"; text: string; paste: boolean }
  | { type: "displayPower"; on: boolean }
  | { type: "rotate" };
