import { Channel, invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { emit, emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { utf8Base64 } from "../utils/zmodemDrop";
import type { RemoteEntry } from "../utils/sftpPaths";
import type { SyncChoice, SyncMode, SyncPreview } from "../utils/sftpSync";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { validateHistoryPage, type HistoryRequest } from "../utils/agentHistory";
import { cursorPosition, getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  AiControl,
  AiControlRequest,
  AiOpenRequest,
  AiOpenResult,
  AiControlMode,
  AppSettings,
  AppStateSnapshot,
  DiscoveryCandidate,
  ImportResult,
  McpClient,
  McpScreenSnapshot,
  QuickCommand,
  AutofillField,
  CredentialInput,
  CredentialSummary,
  NodeConnected,
  NodeStatus,
  NodeSummary,
  SessionConfig,
  RdpTerminalLink,
  TunnelConfig,
  TerminalStatePayload,
  ConfigBundleInfo,
  LocalConfigBackup,
  RemoteConfigVersion,
  SyncCategory,
  SyncOutcome,
  SyncSettings,
  SyncStateInfo,
  StorageApplyOutcome,
  StorageLocationInfo,
  StorageMode,
  SystemFont,
  ThemeDefinition,
  UpdateInfo,
  UpdateProgress,
} from "../types/domain";
import type { HistoryInfo, HistoryPage } from "../utils/historyView";
import { DEFAULT_LOG_FILE_PATTERN } from "../utils/settingsDefaults";

/** One step of a full-history search (history/mod.rs SearchResult). */
/** A search or highlight rule for the full history (history/search.rs QuerySpec). */
export interface HistoryQuery {
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
}

export interface HistoryMatch {
  line: number;
  /** Line number as the margin shows it (starts over after each clear). */
  no: number;
  /** UTF-16 offsets in the line's text. */
  start: number;
  end: number;
  /** The line around the match, starting at UTF-16 offset ctxOffset of the line. */
  ctx: string;
  ctxOffset: number;
}

/** Full-history search results (history/mod.rs SearchResult). */
export interface HistorySearchResult {
  matches: HistoryMatch[];
  /** Where to continue; null: reached the end in that direction. */
  next: number | null;
}

/** Scrollbar marks and counts per query (history/mod.rs Marks). */
export interface HistoryMarks {
  first: number;
  total: number;
  counts: number[];
  /** Buckets of [first, total) with matches, per query. */
  buckets: number[][];
  /** Per query: why it does not compile, or null. */
  errors: (string | null)[];
  /** False: the time limit came first; counts and buckets cover the history scanned so far. */
  complete: boolean;
}

export interface HostKeyPromptPayload {
  requestId: string;
  instanceId: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  changed: boolean;
  knownHosts: string;
  /** "ssh": host key; "rdp": the server's TLS certificate. */
  kind?: "ssh" | "rdp";
}

/** The remote PowerShell of an RDP pane (`desktop/console.rs`). */
export interface RdpConsoleStatus {
  console: "off" | "waiting" | "starting" | "ready" | "error" | "manual";
  consoleDrive: "off" | "mounting" | "mounted" | "unavailable";
  /** The remote host's ConPTY, e.g. "bundled 1.25.2611.09001" or "system (load)". */
  consolePty?: string | null;
}

/** An MCP agent's mouse on a remote desktop (`mcp_desktop.rs`), in remote pixels. */
export interface McpDesktopPointer {
  instanceId: string;
  x: number;
  y: number;
  /** A click just happened ("left" | "right" | "middle" | "double"), the button is held
   *  ("down"), or the mouse is dragging ("drag"). */
  click: "left" | "right" | "middle" | "double" | "down" | "drag" | null;
}

/** Input for an RDP / VNC pane (Rust `desktop::InputEvent`); coordinates in remote pixels. */
export type DesktopInput =
  | { type: "key"; code: string; key: string; down: boolean }
  | { type: "text"; text: string }
  | { type: "move"; x: number; y: number }
  | { type: "button"; x: number; y: number; button: number; down: boolean }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "releaseAll" }
  | { type: "ctrlAltDel" }
  | { type: "clipboard"; text: string };

export type { RemoteEntry };

export interface SftpListing {
  virtualDir?: boolean;
  nodeEpoch?: string | null;
  path: string;
  entries: RemoteEntry[];
  /** "scp": the server has no SFTP (or the session is SCP); listed with shell commands, transfers use SCP.
   *  "adb" / "ftp" / "webdav" / "s3": what else the pane is (see `utils/filesSession.ts` browserCaps). */
  mode: "sftp" | "scp" | "adb" | "ftp" | "webdav" | "s3" | "node" | "node_read";
}

/** Mirrors files/mod.rs FilesInfo. */
export interface FilesInfo {
  backend: string;
  /** Folder to open first ("" = the home folder). */
  start: string;
  /** The saved SSH session gone through (`SessionConfig.via`) and how it was reached (`utils/apiRoute.ts` `viaRouteText`). */
  route?: import("../types/domain").ViaRoute;
}

/** Mirrors transfer.rs ConflictInfo. */
export interface TransferConflict {
  path: string;
  isDir: boolean;
  srcSize: number;
  srcMtime?: number | null;
  dstSize: number;
  dstMtime?: number | null;
}

/** Mirrors transfer.rs TransferInfo. */
export interface TransferInfo {
  id: string;
  instanceId: string;
  label: string;
  direction: "upload" | "download";
  protocol: "" | SftpListing["mode"] | "zmodem" | "xmodem" | "ymodem";
  name: string;
  localPath?: string | null;
  remotePath: string;
  isDir: boolean;
  state: "queued" | "running" | "paused" | "conflict" | "done" | "error" | "cancelled";
  total: number;
  transferred: number;
  filesTotal: number;
  filesDone: number;
  skipped: number;
  current?: string | null;
  speed: number;
  error?: string | null;
  warning?: string | null;
  conflict?: TransferConflict | null;
  createdAt: number;
  finishedAt?: number | null;
}

export interface TransferRequest {
  instanceId: string;
  direction: "upload" | "download";
  /** Upload: the source. Download: the full local target (folder + name). */
  localPath: string;
  /** Upload: the full remote target. Download: the source. */
  remotePath: string;
  isDir?: boolean;
  options: {
    conflict: string;
    preserveTimes: boolean;
    protocol: string;
    /** Staging folder of dropped files, deleted when the job is over. */
    cleanup?: string | null;
  };
}

/** Mirrors sftp.rs EditInfo. */
export interface SftpEditInfo {
  id: string;
  instanceId: string;
  remotePath: string;
  localPath: string;
  state: "watching" | "uploading" | "error" | "stopped";
  uploads: number;
  lastUpload?: number | null;
  error?: string | null;
  warning?: string | null;
}

export interface TunnelStatus {
  id: string;
  config: TunnelConfig;
  boundPort: number;
  active: number;
  total: number;
}

export interface XServerStatus {
  running: boolean;
  display: number | null;
  pid: number | null;
  executable: string | null;
  enabled: boolean;
  message: string | null;
}

export interface RemotePhone {
  id: number;
  name: string;
  watching: string | null;
}

export interface RemoteStatus {
  state: "off" | "connecting" | "online" | "error";
  message: string | null;
  phones: RemotePhone[];
}

export interface RemotePairing {
  url: string;
  qrSvg: string;
}

/** A tab as phones see it (mirrors Rust `remote::RemoteTab`). */
export interface RemoteTab {
  id: string;
  title: string;
  status: string;
  cols: number;
  rows: number;
  active: boolean;
  /** Hostname the shell reported (empty when the title already shows it). */
  host: string;
  /** Command running in the pane right now. */
  command: string;
  /** AI agent state, e.g. "Claude Code: working". */
  agent: string;
  /** Session protocol: phones offer the file browser on SSH tabs. */
  protocol: string;
  /** Why the connection ended or failed. */
  message: string;
  /** Set while the pane's login form waits for a username / password. */
  auth: RemoteAuth | null;
  /** SSH with password auth: phones offer another password after a failure. */
  passwordAuth: boolean;
}

/** What a pane's login form asks for (mirrors Rust `remote::RemoteAuth`). */
export interface RemoteAuth {
  user: boolean;
  password: boolean;
  /** Prefill of the username field. */
  username: string;
}

/** Credentials a phone typed into a pane's login form; none: reconnect as is. */
export interface RemoteLoginPayload {
  paneId: string;
  username: string | null;
  password: string | null;
  remember: boolean;
}

/** Panes forwarded to remote devices and shares, by the snapshot they need (Rust `remote::WatchState`). */
export interface WatchState {
  /** Snapshots with scrollback. */
  full: string[];
  /** Snapshots of the visible screen only. */
  screen: string[];
}

/** Mirrors Rust `share::ShareOptions`. */
export interface ShareOptions {
  /** 0: until stopped. */
  expiresMinutes: number;
  scrollback: boolean;
  approve: boolean;
  single: boolean;
}

export interface ShareViewer {
  id: number;
  name: string;
  /** Waiting to be let in. */
  pending: boolean;
  control: boolean;
  /** Asked for control. */
  asking: boolean;
}

/** Mirrors Rust `share::ShareInfo`. */
export interface ShareInfo {
  id: string;
  paneId: string;
  title: string;
  url: string;
  qrSvg: string;
  state: "connecting" | "online" | "error";
  message: string | null;
  /** Milliseconds since the epoch; null: until stopped. */
  expiresAt: number | null;
  options: ShareOptions;
  viewers: ShareViewer[];
}

/** A viewer asks to join or for control. */
export interface SharePrompt {
  shareId: string;
  paneId: string;
  viewer: number;
  name: string;
  kind: "join" | "control";
}

export interface RemoteSizePayload {
  paneId: string;
  /** null: the phone gave the size back. */
  cols: number | null;
  rows: number | null;
}

export interface ModemStartedPayload {
  instanceId: string;
  direction: "receive" | "send";
  protocol: "XMODEM" | "YMODEM";
}

export interface ZmodemRequestPayload {
  instanceId: string;
  direction: "receive" | "send";
}

export interface ZmodemProgressPayload {
  instanceId: string;
  state: "running" | "done" | "error" | "cancelled";
  fileName?: string;
  fileIndex?: number;
  fileCount?: number;
  transferred?: number;
  total?: number;
  message?: string;
  files?: string[];
  dir?: string;
}

export interface ZmodemConflictPayload {
  state: "conflict";
  instanceId: string;
  requestId: string;
  path: string;
  suggestedName: string;
  canOverwrite: boolean;
}

export type ZmodemConflictAnswer = { action: "rename"; name: string } | { action: "overwrite" | "cancel" };

/** Label of the window this page runs in ("main", "term-...", "ctx-menu"). */
export function currentWindowLabel(): string {
  if (!isTauriRuntime()) return "main";
  try {
    return getCurrentWindow().label;
  } catch {
    return "main";
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const textEncoder = new TextEncoder();

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function encodeTextToBase64(text: string): string {
  return encodeBytesToBase64(textEncoder.encode(text));
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Browser preview only: a tiny line-editing "shell" so typing, history and completion can
 * be tried without the desktop backend. Echoes input, handles Backspace / Ctrl+C / Enter.
 */
const previewLines = new Map<string, string>();
function previewEcho(paneId: string, data: string): void {
  let line = previewLines.get(paneId) ?? "";
  let out = "";
  for (const ch of data) {
    if (ch === "\r" || ch === "\n") {
      out += "\r\n";
      const cmd = line.trim();
      if (cmd === "clear") out += "\x1b[H\x1b[2J";
      else if (cmd) for (let i = 1; i <= 6; i++) out += `${cmd}: output line ${i}\r\n`;
      out += "$ ";
      line = "";
    } else if (ch === "\x7f" || ch === "\b") {
      if (line) {
        line = line.slice(0, -1);
        out += "\b \b";
      }
    } else if (ch === "\x03") {
      out += "^C\r\n$ ";
      line = "";
    } else if (ch >= " ") {
      line += ch;
      out += ch;
    }
  }
  previewLines.set(paneId, line);
  if (out) {
    void import("./terminalBus").then(({ terminalBus }) => terminalBus.publish(paneId, new TextEncoder().encode(out)));
  }
}

export interface OutputSubscription {
  ack(bytes: number): void;
  dispose(): void;
}

const fallbackState: AppStateSnapshot = {
  sessions: [
    {
      id: "demo-ps",
      label: "Windows PowerShell",
      group: "本地终端",
      protocol: "powershell",
      host: "",
      port: 0,
      username: "",
      authType: "none",
      term: "xterm-256color",
      keepAliveSecs: 0,
    },
    {
      id: "demo-cmd",
      label: "命令提示符 (CMD)",
      group: "本地终端",
      protocol: "cmd",
      host: "",
      port: 0,
      username: "",
      authType: "none",
      term: "xterm-256color",
      keepAliveSecs: 0,
    },
  ],
  quickCommands: [],
  customThemes: [],
  settings: {
    language: "zh-CN",
    syntaxHighlight: true,
    closeToTray: true,
    logDir: null,
    logFilePattern: DEFAULT_LOG_FILE_PATTERN,
    logTimestamp: true,
    themeId: "dige-black",
    fontFamily: "'Cascadia Mono', Consolas, 'Roboto Mono', 'Microsoft YaHei UI', monospace",
    fontSize: 14,
    scrollback: 50000,
    cursorBlink: false,
    cursorStyle: "block",
    confirmBeforeClose: false,
    lockPasscode: null,
  },
};

/** JSON files in the app data directory (whitelisted in lib.rs DATA_FILES). */
export type DataFileName =
  | "command_history"
  | "senders"
  | "last_sessions"
  | "session_usage"
  | "last_workspace"
  | "ui_state"
  | "quick_connect_history"
  | "plugins"
  | "plugin_stores";

/**
 * The current window's backdrop color, for new windows: WebView2 paints white until the
 * page has loaded otherwise. Read through a canvas, which resolves color-mix() for us.
 */
function backdropColor(): [number, number, number] | undefined {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  } catch {
    return undefined;
  }
}

let appVersionPromise: Promise<string> | undefined;

/** One lookup per window: installing Git while Nexterm runs needs a restart to show up. */
let gitBashLookup: Promise<string | null> | undefined;

/** File pane connect attempts, increasing across reloads: the backend installs only the newest. */
let filesAttempt = Date.now() * 1000;

export const backend = {
  async loadInitialState(): Promise<AppStateSnapshot> {
    if (!isTauriRuntime()) {
      return fallbackState;
    }
    return invoke<AppStateSnapshot>("load_initial_state");
  },

  async saveSessions(sessions: SessionConfig[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("save_sessions", { sessions });
  },

  /** Saved remote nodes (`nodes.json`, local only). */
  async nodeList(): Promise<NodeSummary[]> {
    if (!isTauriRuntime()) return [];
    return invoke<NodeSummary[]>("node_list");
  },

  /**
   * Log in to a node with its password; `trust` stores a device key for later reconnects.
   * `id` may also be a LAN address (`host[:port]`), in which case `direct` is ignored. `direct`
   * overrides the saved address (`""` clears it).
   */
  async nodeConnect(
    id: string,
    password: string,
    trust: boolean,
    relayUrl?: string,
    direct?: string,
  ): Promise<NodeConnected> {
    return invoke<NodeConnected>("node_connect", { id, password, trust, relayUrl: relayUrl ?? null, direct: direct ?? null });
  },

  /** Sets (or with an empty string clears) the direct address of a saved node. */
  async nodeSetDirect(id: string, direct: string): Promise<void> {
    return invoke<void>("node_set_direct", { id, direct });
  },

  async nodeRename(id: string, name: string): Promise<void> {
    return invoke<void>("node_rename", { id, name });
  },

  async nodeRemove(id: string): Promise<void> {
    return invoke<void>("node_remove", { id });
  },

  async nodeStatus(id: string): Promise<NodeStatus> {
    return invoke<NodeStatus>("node_status", { id });
  },

  /** A node's link came up or went down. */
  async onNodeStatus(handler: (s: NodeStatus) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<NodeStatus>("node-status", (e) => handler(e.payload));
  },

  async listCredentials(): Promise<CredentialSummary[]> {
    if (!isTauriRuntime()) return [];
    return invoke<CredentialSummary[]>("list_credentials");
  },

  /** Returns the credential's id. */
  async saveCredential(credential: CredentialInput): Promise<string> {
    return invoke<string>("save_credential", { credential });
  },

  async deleteCredential(id: string): Promise<void> {
    await invoke("delete_credential", { id });
  },

  /** Type a OneKey's user name or password (and Enter) into a pane; the secret never comes to the page. */
  async autofillCredential(instanceId: string, credentialId: string, field: AutofillField): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("autofill_credential", { instanceId, credentialId, field });
  },

  /** Any window saved or deleted a credential. */
  async onCredentialsChanged(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen("credentials-changed", () => handler());
  },

  async saveQuickCommands(commands: QuickCommand[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("save_quick_commands", { commands });
  },

  async saveSettings(settings: AppSettings): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("save_settings", { settings });
  },

  /** `reuseFrom`: open the SSH shell on that pane's live connection (no new login). */
  async connectTerminal(
    instanceId: string,
    session: SessionConfig,
    cols: number,
    rows: number,
    reuseFrom?: string | null,
    rdpLink?: RdpTerminalLink
  ): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("connect_terminal", {
      instanceId,
      session,
      cols: Math.max(10, Math.floor(cols)),
      rows: Math.max(2, Math.floor(rows)),
      reuseFrom: reuseFrom ?? null,
      rdpLink: rdpLink ?? null,
    });
  },

  async writeTerminal(instanceId: string, textOrBytes: string | Uint8Array): Promise<void> {
    if (!isTauriRuntime()) {
      previewEcho(instanceId, typeof textOrBytes === "string" ? textOrBytes : new TextDecoder().decode(textOrBytes));
      return;
    }
    const dataB64 =
      typeof textOrBytes === "string"
        ? encodeTextToBase64(textOrBytes)
        : encodeBytesToBase64(textOrBytes);
    try {
      await invoke("write_terminal", { instanceId, dataB64 });
    } catch (e) {
      // The AI agent holds the pane; the pane shows why the keystroke went nowhere.
      if (e !== "ai-locked") throw e;
    }
  },

  async broadcastTerminal(
    instanceIds: string[],
    textOrBytes: string | Uint8Array
  ): Promise<void> {
    if (!isTauriRuntime()) {
      const text = typeof textOrBytes === "string" ? textOrBytes : new TextDecoder().decode(textOrBytes);
      instanceIds.forEach((id) => previewEcho(id, text));
      return;
    }
    if (instanceIds.length === 0) return;
    const dataB64 =
      typeof textOrBytes === "string"
        ? encodeTextToBase64(textOrBytes)
        : encodeBytesToBase64(textOrBytes);
    await invoke("broadcast_terminal", { instanceIds, dataB64 });
  },

  async resizeTerminal(instanceId: string, cols: number, rows: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("resize_terminal", {
      instanceId,
      cols: Math.max(10, Math.floor(cols)),
      rows: Math.max(2, Math.floor(rows)),
    });
  },

  /**
   * Open an RDP / VNC pane. Frame messages (`utils/desktopView.ts`) arrive on `onFrame`;
   * acknowledge each drawn batch with `desktopAck`. Size in device pixels, scale 100 = 96 DPI.
   */
  async desktopConnect(
    instanceId: string,
    session: SessionConfig,
    width: number,
    height: number,
    scale: number,
    onFrame: (buf: ArrayBuffer) => void
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    const channel = new Channel<ArrayBuffer>(onFrame);
    await invoke("desktop_connect", {
      instanceId,
      session,
      width: Math.round(width),
      height: Math.round(height),
      scale: Math.round(scale),
      channel,
    });
  },

  desktopInput(instanceId: string, events: DesktopInput[]): void {
    if (!isTauriRuntime() || events.length === 0) return;
    void invoke("desktop_input", { instanceId, events }).catch(() => undefined);
  },

  desktopResize(instanceId: string, width: number, height: number, scale: number): void {
    if (!isTauriRuntime()) return;
    void invoke("desktop_resize", { instanceId, width: Math.round(width), height: Math.round(height), scale: Math.round(scale) }).catch(
      () => undefined
    );
  },

  /** Windows key combinations (Win+X, Alt+Tab, ...) go to this desktop pane while `on`. */
  desktopCaptureKeys(instanceId: string, on: boolean): void {
    if (!isTauriRuntime()) return;
    void invoke("desktop_capture_keys", { instanceId, on }).catch(() => undefined);
  },

  desktopAck(instanceId: string, seq: number): void {
    if (!isTauriRuntime()) return;
    void invoke("desktop_ack", { instanceId, seq }).catch(() => undefined);
  },

  async desktopDisconnect(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("desktop_disconnect", { instanceId });
  },

  rdpConsoleControl(instanceId: string, action: "status" | "mount" | "stop"): Promise<RdpConsoleStatus> {
    return invoke("rdp_console_control", { instanceId, action });
  },

  /** The command typed into the remote Run dialog (`desktop/console/launch.rs`), for a manual start. */
  rdpConsoleCommand(): Promise<string> {
    return invoke("rdp_console_command");
  },

  rdpTerminalLink(instanceId: string): Promise<RdpTerminalLink> {
    return invoke("rdp_terminal_link", { instanceId });
  },

  /** VNC server clipboard text. */
  async onDesktopClipboard(handler: (p: { instanceId: string; text: string }) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ instanceId: string; text: string }>("desktop-clipboard", (e) => handler(e.payload));
  },

  /** Where an MCP agent put the mouse on a remote desktop (remote pixels), for its pointer. */
  async onMcpDesktopPointer(handler: (p: McpDesktopPointer) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<McpDesktopPointer>("mcp-desktop-pointer", (e) => handler(e.payload));
  },

  async disconnectTerminal(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("disconnect_terminal", { instanceId });
  },

  // ---- Full scrollback history (src-tauri/src/history/) ----

  /** null: no history for this pane (turned off, or never connected). */
  async historyInfo(instanceId: string): Promise<HistoryInfo | null> {
    if (!isTauriRuntime()) return null;
    return invoke<HistoryInfo | null>("history_info", { instanceId });
  },

  async historyLines(instanceId: string, from: number, count: number): Promise<HistoryPage | null> {
    if (!isTauriRuntime()) return null;
    return invoke<HistoryPage | null>("history_lines", { instanceId, from, count });
  },

  /** Matches from history line `from` on (or back), across the whole history. */
  /** `budget`: search at most this many lines; `next` then says where to go on. */
  async historySearch(
    instanceId: string,
    spec: HistoryQuery,
    from: number,
    backward: boolean,
    limit: number,
    budget?: number
  ): Promise<HistorySearchResult> {
    if (!isTauriRuntime()) return { matches: [], next: null };
    return invoke<HistorySearchResult>("history_search", { instanceId, spec, from, backward, limit, budget: budget ?? null });
  },

  /** Where each query matches in the whole history (`buckets` slots) and how often; null: no history. */
  /** `budgetMs`: return what is known after about this long (`complete` false); ask again to go on. */
  async historyMarks(instanceId: string, specs: HistoryQuery[], buckets: number, budgetMs?: number): Promise<HistoryMarks | null> {
    if (!isTauriRuntime()) return null;
    return invoke<HistoryMarks | null>("history_marks", {
      instanceId,
      specs,
      buckets: Math.max(1, Math.round(buckets)),
      budgetMs: budgetMs ?? null,
    });
  },

  /** Matches before (line, UTF-16 offset start): the position shown as "3/120". */
  async historyRank(instanceId: string, spec: HistoryQuery, line: number, start: number): Promise<number> {
    return invoke<number>("history_rank", { instanceId, spec, line, start });
  },

  /** Write the whole history to a file; returns the number of lines written. */
  async historyExport(instanceId: string, path: string, ansi: boolean): Promise<number> {
    return invoke<number>("history_export", { instanceId, path, ansi });
  },

  /** History line where xterm.js's buffer starts (`sig`: its first lines); null if not found. */
  async historyLocate(instanceId: string, sig: string[], hint: number, window: number): Promise<number | null> {
    if (!isTauriRuntime()) return null;
    return invoke<number | null>("history_locate", { instanceId, sig, hint, window });
  },

  async historyClear(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("history_clear", { instanceId });
  },

  /** The pane closed for good: drop its history. */
  async historyDrop(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("history_drop", { instanceId });
  },

  /** Text written into xterm.js by the front end itself, so the history stays in step. */
  async historyFeed(instanceId: string, data: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("history_feed", { instanceId, data });
  },

  async scanImportCandidates(): Promise<DiscoveryCandidate[]> {
    if (!isTauriRuntime()) return [];
    return invoke<DiscoveryCandidate[]>("scan_import_candidates");
  },

  /** `secret`: the WindTerm master password or the SecureCRT config passphrase. */
  async executeImport(sourceType: string, path: string, secret?: string): Promise<ImportResult> {
    if (!isTauriRuntime()) {
      return { sessions: [], themes: [], quickCommands: [], summary: "Browser preview mode" };
    }
    return invoke<ImportResult>("execute_import", { sourceType, path, secret });
  },

  /** The local WindTerm quick commands (quickbar.config), without saving them; null when none. */
  async readWindTermQuickCommands(): Promise<QuickCommand[] | null> {
    if (!isTauriRuntime()) return null;
    return invoke<QuickCommand[] | null>("read_windterm_quick_commands");
  },

  /** Opens the node program (nexterm-node-gui.exe next to nexterm.exe) to share this computer. */
  async openNodeHostApp(): Promise<void> {
    await invoke("node_open_host_app");
  },

  /** Serial ports of a remote node's machine. */
  async nodeSerialPorts(node: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    try {
      const v = await invoke<unknown>("node_rpc", { id: node, op: "serial.list", args: null });
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  },

  async listSerialPorts(): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    try {
      return await invoke<string[]>("list_serial_ports");
    } catch {
      return [];
    }
  },

  async pickFile(title: string, extensions?: string[]): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const selected = await open({
      title,
      multiple: false,
      directory: false,
      filters: extensions?.length
        ? [{ name: title, extensions }]
        : undefined,
    });
    return typeof selected === "string" ? selected : null;
  },

  async setWindowFullscreen(fullscreen: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await getCurrentWindow().setFullscreen(fullscreen);
    } catch {
      // Ignore if window state transition is busy
    }
  },

  async respondHostKey(requestId: string, decision: "reject" | "acceptOnce" | "acceptAndSave"): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("respond_host_key", { requestId, decision });
  },

  async tunnelList(instanceId: string): Promise<TunnelStatus[]> {
    if (!isTauriRuntime()) return [];
    return invoke<TunnelStatus[]>("tunnel_list", { instanceId });
  },

  async tunnelStart(instanceId: string, tunnel: TunnelConfig): Promise<TunnelStatus[]> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<TunnelStatus[]>("tunnel_start", { instanceId, tunnel });
  },

  async tunnelStop(instanceId: string, id: string): Promise<TunnelStatus[]> {
    if (!isTauriRuntime()) return [];
    return invoke<TunnelStatus[]>("tunnel_stop", { instanceId, id });
  },

  async sshExec(instanceId: string, command: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("ssh_exec", { instanceId, command });
  },

  /** Git for Windows' bin\bash.exe that a Git Bash pane starts; null when not installed. */
  findGitBash(): Promise<string | null> {
    if (!isTauriRuntime()) return Promise.resolve(null);
    gitBashLookup ??= invoke<string | null>("find_git_bash").catch(() => null);
    return gitBashLookup;
  },

  /** Execute agent hook setup in the WSL session's default distribution. */
  async wslAgentExec(instanceId: string, command: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("wsl_agent_exec", { instanceId, command });
  },

  /** Integration observed on this connection; null if the connection is unavailable. */
  async shellIntegrationStatus(instanceId: string): Promise<{ detected: boolean; loading: boolean } | null> {
    if (!isTauriRuntime()) return null;
    return invoke("shell_integration_status", { instanceId });
  },

  /** Install for the shell's current user, load now (echo hidden) and wait for the result. */
  async injectShellIntegration(instanceId: string): Promise<"loaded" | "failed" | "unsupported" | "noAnswer"> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke("inject_shell_integration", { instanceId });
  },

  async zmodemStart(instanceId: string, files: string[], dir?: string | null): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("zmodem_start", { instanceId, files, dir: dir ?? null });
  },

  /**
   * Copy a file dropped on a terminal to a temporary folder (batch `token`), in chunks, and
   * return its path for zmodemStart. The webview has the file's contents but not its path.
   */
  async zmodemStageFile(token: string, file: File, onProgress?: (written: number) => void): Promise<string> {
    if (!isTauriRuntime()) return file.name;
    const CHUNK = 4 * 1024 * 1024;
    const name = utf8Base64(file.name);
    let path = "";
    let offset = 0;
    do {
      const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
      path = await invoke<string>("zmodem_stage_chunk", bytes, {
        headers: { "x-token": token, "x-name": name, "x-append": offset > 0 ? "1" : "0" },
      });
      offset += bytes.length;
      onProgress?.(offset);
    } while (offset < file.size);
    return path;
  },

  /** Delete a batch of staged drop files, or every leftover one (null). */
  async zmodemUnstage(token: string | null): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("zmodem_unstage", { token }).catch(() => undefined);
  },

  /** Raw /proc + df sample of the SSH host behind a pane (parsed by utils/serverStats.ts). */
  async serverStatsSample(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_sample", { instanceId });
  },

  /** Raw process list of the SSH / ADB host behind a pane (parsed by utils/serverStats.ts). */
  async serverStatsProcesses(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_processes", { instanceId });
  },

  /** Raw Docker container / stats / image snapshot of the SSH host behind a pane. */
  async serverStatsDocker(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_docker", { instanceId });
  },

  /** Signal or renice one process on the SSH / ADB host behind a pane. */
  async serverStatsProcessAction(
    instanceId: string,
    pid: number,
    action: "signal" | "nice",
    value: string
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_process_action", { instanceId, pid, action, value });
  },

  /** Listening ports with their owning process on the SSH host behind a pane. */
  async serverStatsPorts(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_ports", { instanceId });
  },

  /** systemd service units of the SSH host behind a pane. */
  async serverStatsServices(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_services", { instanceId });
  },

  /** One systemd action (start / stop / restart / reload / enable / disable / status). */
  async serverStatsServiceAction(instanceId: string, unit: string, action: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_service_action", { instanceId, unit, action });
  },

  async serverStatsHardware(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_hardware", { instanceId });
  },

  /** NVIDIA GPU cards and compute processes of the SSH host behind a pane. */
  async serverStatsGpu(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_gpu", { instanceId });
  },

  /** Logged-in users and recent logins of the SSH host behind a pane. */
  async serverStatsLogins(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_logins", { instanceId });
  },

  /** Docker Compose projects (with their containers) of the SSH host behind a pane. */
  async serverStatsCompose(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_compose", { instanceId });
  },

  /** One Compose operation (up / down / restart / pull …) on a project; `config` = comma separated compose files. */
  async serverStatsComposeAction(
    instanceId: string,
    project: string,
    config: string,
    action: string
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_compose_action", { instanceId, project, config, action });
  },

  /** One Docker operation (start / stop / rm / prune …) on the SSH host behind a pane. */
  async serverStatsDockerAction(
    instanceId: string,
    kind: string,
    target: string,
    force = false
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("server_stats_docker_action", { instanceId, kind, target, force });
  },

  // ------------------------------------------------------------ SFTP file browser / transfer queue

  /** Connect a file manager pane (protocol "files"); failures also arrive as `terminal-state`. */
  async filesConnect(instanceId: string, session: SessionConfig): Promise<FilesInfo> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<FilesInfo>("files_connect", { instanceId, session, attempt: ++filesAttempt });
  },

  filesDisconnect(instanceId: string): void {
    if (isTauriRuntime()) void invoke("files_disconnect", { instanceId }).catch(() => undefined);
  },

  async sftpHome(instanceId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("sftp_home", { instanceId });
  },

  async sftpList(instanceId: string, path: string): Promise<SftpListing> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<SftpListing>("sftp_list", { instanceId, path });
  },

  async sftpSyncScan(instanceId: string, token: string, localRoot: string, remoteRoot: string, mode: SyncMode, ignore: string) {
    return invoke<SyncPreview>("sftp_sync_scan", { instanceId, token, localRoot, remoteRoot, mode, ignore });
  },

  async sftpSyncApply(instanceId: string, token: string, choices: SyncChoice[]) {
    return invoke<TransferInfo[]>("sftp_sync_apply", { instanceId, token, choices });
  },

  sftpSyncDiscard(instanceId: string, token: string) {
    void invoke("sftp_sync_discard", { instanceId, token }).catch(() => undefined);
  },

  async sftpStat(instanceId: string, path: string): Promise<RemoteEntry> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<RemoteEntry>("sftp_stat", { instanceId, path });
  },

  async sftpMkdir(instanceId: string, path: string, nodeEpoch?: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_mkdir", { instanceId, path, nodeEpoch: nodeEpoch ?? null });
  },

  async sftpTouch(instanceId: string, path: string, nodeEpoch?: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_touch", { instanceId, path, nodeEpoch: nodeEpoch ?? null });
  },

  async sftpRename(instanceId: string, from: string, to: string, nodeEpoch?: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_rename", { instanceId, from, to, nodeEpoch: nodeEpoch ?? null });
  },

  async sftpRemove(instanceId: string, paths: string[], nodeEpoch?: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_remove", { instanceId, paths, nodeEpoch: nodeEpoch ?? null });
  },

  async sftpChmod(instanceId: string, paths: string[], mode: number): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_chmod", { instanceId, paths, mode });
  },

  async sftpSymlink(instanceId: string, link: string, target: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("sftp_symlink", { instanceId, link, target });
  },

  /** Raw bytes of a remote file; rejects with "TOO_LARGE:<size>" above `limit`. */
  /** At most `limit` bytes; above it TOO_LARGE, or with `head` the first `limit` bytes. */
  async sftpRead(instanceId: string, path: string, limit: number, head = false, nodeEpoch?: string): Promise<ArrayBuffer> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<ArrayBuffer>("sftp_read", { instanceId, path, limit, head, nodeEpoch: nodeEpoch ?? null });
  },

  /**
   * Copy one file (or empty folder: `file` null) dropped on the file browser into the
   * staging folder of `token`, at `rel` below it. Returns that staging folder.
   */
  async sftpStage(token: string, rel: string, file: File | null, onProgress?: (written: number) => void): Promise<string> {
    if (!isTauriRuntime()) return "";
    const CHUNK = 4 * 1024 * 1024;
    const headers = { "x-token": token, "x-rel": utf8Base64(rel) };
    if (!file) return invoke<string>("sftp_stage_chunk", new Uint8Array(), { headers: { ...headers, "x-dir": "1" } });
    let base = "";
    let offset = 0;
    do {
      const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
      base = await invoke<string>("sftp_stage_chunk", bytes, { headers: { ...headers, "x-append": offset > 0 ? "1" : "0" } });
      offset += bytes.length;
      onProgress?.(bytes.length);
    } while (offset < file.size);
    return base;
  },

  async sftpEditStart(instanceId: string, path: string, program?: string, nodeEpoch?: string): Promise<SftpEditInfo> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<SftpEditInfo>("sftp_edit_start", { instanceId, path, program: program || null, nodeEpoch: nodeEpoch ?? null });
  },

  async sftpEditStop(id: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("sftp_edit_stop", { id });
  },

  async sftpEditRetry(id: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("sftp_edit_retry", { id });
  },

  async sftpEditList(): Promise<SftpEditInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SftpEditInfo[]>("sftp_edit_list");
  },

  async onSftpEdit(handler: (e: SftpEditInfo) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<SftpEditInfo>("sftp-edit", (e) => handler(e.payload));
  },

  async nodeFileSession(instanceId: string, dir?: string): Promise<{ epoch: string; path: string | null }> {
    return invoke("node_file_session", { instanceId, dir: dir ?? null });
  },

  async sftpDiscardStage(tokens: string[]): Promise<void> {
    if (isTauriRuntime() && tokens.length) await invoke("sftp_discard_stage", { tokens });
  },

  async transferEnqueue(requests: TransferRequest[], nodeEpoch?: string): Promise<TransferInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<TransferInfo[]>("transfer_enqueue", { requests, nodeEpoch: nodeEpoch ?? null });
  },

  async transferList(): Promise<TransferInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<TransferInfo[]>("transfer_list");
  },

  async transferAction(action: "pause" | "resume" | "cancel" | "retry", id: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke(`transfer_${action}`, { id });
  },

  async transferAnswer(id: string, action: "overwrite" | "skip" | "rename" | "cancel", applyAll: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("transfer_answer", { id, answer: { action, applyAll } });
  },

  /** Clear finished transfers (`ids`, or every finished one). */
  async transferRemove(ids?: string[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("transfer_remove", { ids: ids ?? null });
  },

  async onTransferUpdate(handler: (t: TransferInfo) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<TransferInfo>("transfer-update", (e) => handler(e.payload));
  },

  async onTransferRemoved(handler: (ids: string[]) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string[]>("transfer-removed", (e) => handler(e.payload));
  },

  /** Show a local file (selected) or folder in Explorer. */
  async revealPath(path: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("reveal_path", { path });
  },

  /** A folder on this computer (empty path = drives), for the local pane of the file manager. */
  async localListDir(path: string): Promise<{ path: string; entries: RemoteEntry[] }> {
    if (!isTauriRuntime()) return { path: "", entries: [] };
    return invoke("local_list_dir", { path });
  },

  /** User's well-known folders (Desktop, Documents, Downloads, …). */
  async localKnownDirs(): Promise<{ key: string; path: string }[]> {
    if (!isTauriRuntime()) return [];
    return invoke("local_known_dirs");
  },

  /** Opens a local file; true when it would run (script, program) and was only shown in Explorer. */
  async openLocalPath(path: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("open_local_path", { path });
  },

  async pickDirectories(title: string, defaultPath?: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    const selected = await open({ title, multiple: true, directory: true, defaultPath: defaultPath || undefined });
    if (!selected) return [];
    return Array.isArray(selected) ? selected : [selected];
  },

  async zmodemCancel(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("zmodem_cancel", { instanceId });
  },

  async zmodemAnswer(instanceId: string, requestId: string, answer: ZmodemConflictAnswer): Promise<void> {
    await invoke("zmodem_answer", { instanceId, requestId, answer });
  },

  async listCharsets(): Promise<string[]> {
    if (!isTauriRuntime()) return ["UTF-8", "GBK", "GB18030", "Big5", "Shift_JIS", "EUC-KR", "ISO-8859-1"];
    return invoke<string[]>("list_charsets");
  },

  /** Font families installed on this computer (empty outside Tauri or when unreadable). */
  async listSystemFonts(): Promise<SystemFont[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SystemFont[]>("list_system_fonts").catch(() => []);
  },

  async setWindowOpacity(opacity: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("set_window_opacity", { opacity });
  },

  async setAlwaysOnTop(on: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    // Through the backend: it restores the window opacity the change would drop.
    await invoke("set_window_always_on_top", { on }).catch(() => undefined);
  },

  async pickFiles(title: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    const selected = await open({ title, multiple: true, directory: false });
    if (!selected) return [];
    return Array.isArray(selected) ? selected : [selected];
  },

  async pickDirectory(title: string, defaultPath?: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const selected = await open({ title, multiple: false, directory: true, defaultPath: defaultPath || undefined });
    return typeof selected === "string" ? selected : null;
  },

  async onHostKeyPrompt(handler: (p: HostKeyPromptPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<HostKeyPromptPayload>("host-key-prompt", (e) => handler(e.payload));
  },

  /** A phone answered a host key question (payload: its request id). */
  async onHostKeyResolved(handler: (requestId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("host-key-resolved", (e) => handler(e.payload));
  },

  async onZmodemRequest(handler: (p: ZmodemRequestPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<ZmodemRequestPayload>("zmodem-request", (e) => handler(e.payload));
  },

  async onZmodemProgress(handler: (p: ZmodemProgressPayload | ZmodemConflictPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<ZmodemProgressPayload | ZmodemConflictPayload>("zmodem-progress", (e) => handler(e.payload));
  },

  // ---------------- multiple windows ----------------

  /**
   * Open a new terminal window; with a token it adopts a tab parked by stashPaneTransfer.
   * `at` (physical screen px) puts the window's title bar under that point.
   */
  async openTerminalWindow(transferToken?: string, title = "Nexterm", at?: { x: number; y: number }): Promise<string> {
    const label = `term-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const hash = transferToken ? `#window&transfer=${transferToken}` : "#window";
    if (!isTauriRuntime()) {
      window.open(`${location.pathname}${hash}`, "_blank", "width=1200,height=760");
      return label;
    }
    const scale = at ? await getCurrentWindow().scaleFactor() : 1;
    new WebviewWindow(label, {
      url: `index.html${hash}`,
      title,
      width: 1000,
      height: 640,
      minWidth: 480,
      minHeight: 300,
      // HTML5 drag and drop (tabs between groups and windows) needs this off on Windows.
      dragDropEnabled: false,
      // Our own title bar (components/TitleBar.tsx).
      decorations: false,
      ...(at ? { x: Math.max(0, at.x / scale - 160), y: Math.max(0, at.y / scale - 16) } : {}),
      // The theme's backdrop instead of WebView2's white while the page loads.
      backgroundColor: backdropColor(),
    });
    return label;
  },

  async stashPaneTransfer(token: string, payload: unknown): Promise<void> {
    if (!isTauriRuntime()) {
      localStorage.setItem(`wtn-transfer-${token}`, JSON.stringify(payload));
      return;
    }
    await invoke("stash_pane_transfer", { token, payload });
  },

  async takePaneTransfer<T>(token: string): Promise<T | null> {
    if (!isTauriRuntime()) {
      const raw = localStorage.getItem(`wtn-transfer-${token}`);
      localStorage.removeItem(`wtn-transfer-${token}`);
      return raw ? (JSON.parse(raw) as T) : null;
    }
    return invoke<T | null>("take_pane_transfer", { token });
  },

  /** Other open terminal windows (label + title), for "move tab to window". */
  async listTerminalWindows(): Promise<{ label: string; title: string }[]> {
    if (!isTauriRuntime()) return [];
    const self = currentWindowLabel();
    const all = await WebviewWindow.getAll();
    const out: { label: string; title: string }[] = [];
    for (const w of all) {
      if (w.label === self || !(w.label === "main" || w.label.startsWith("term-"))) continue;
      out.push({ label: w.label, title: await w.title().catch(() => w.label) });
    }
    return out;
  },

  /** Windows toast; `tag` comes back through onNotificationClicked when it is clicked. */
  async showNotification(title: string, body: string, tag: string): Promise<void> {
    if (!isTauriRuntime()) {
      if ("Notification" in window && Notification.permission === "granted") new Notification(title, { body, tag });
      return;
    }
    await invoke("show_notification", { title, body, tag }).catch(() => undefined);
  },

  async onNotificationClicked(handler: (tag: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ tag: string }>("notification-clicked", (e) => handler(e.payload.tag));
  },

  /** Panes handed to the MCP agent (all windows). */
  async mcpControls(): Promise<AiControl[]> {
    if (!isTauriRuntime()) return [];
    return invoke<AiControl[]>("mcp_controls");
  },

  /** Hand a pane to the agent ("active"), pause it ("paused"), or take it back (null). */
  async mcpSetControl(instanceId: string, mode: AiControlMode | null, title = ""): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("mcp_set_control", { instanceId, mode, title });
  },

  /** The command that adds Nexterm as an MCP server for the selected CLI. */
  async mcpClientCommand(client: McpClient): Promise<string> {
    if (!isTauriRuntime()) {
      const scope = client === "claude" ? " --scope user" : "";
      return `${client} mcp add${scope} nexterm nexterm.exe mcp`;
    }
    return invoke<string>("mcp_client_command", { client });
  },

  async onMcpControl(handler: (p: { instanceId: string; control: AiControl | null }) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ instanceId: string; control: AiControl | null }>("mcp-control", (e) => handler(e.payload));
  },

  /** The MCP `read_screen` tool asks the window showing the pane for its screen. */
  async onMcpReadScreen(handler: (p: { requestId: string; instanceId: string; scrollback: number }) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ requestId: string; instanceId: string; scrollback: number }>("mcp-read-screen", (e) => handler(e.payload));
  },

  /** request_control dialogs waiting for the user (all windows). */
  async mcpPendingRequests(): Promise<AiControlRequest[]> {
    if (!isTauriRuntime()) return [];
    return invoke<AiControlRequest[]>("mcp_pending_requests");
  },

  async mcpRespondRequest(requestId: string, accept: boolean, title: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("mcp_respond_request", { requestId, accept, title });
  },

  /** An agent asks to operate a pane (MCP request_control). */
  async onMcpControlRequest(handler: (r: AiControlRequest) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<AiControlRequest>("mcp-control-request", (e) => handler(e.payload));
  },

  /** A request was answered (in any window), cancelled, or settled by a hand-over. */
  async onMcpControlRequestDone(handler: (requestId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ requestId: string }>("mcp-control-request-done", (e) => handler(e.payload.requestId));
  },

  /** An agent asks to open a session in a new tab (MCP open_session). */
  async onMcpOpenRequest(handler: (r: AiOpenRequest) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<AiOpenRequest>("mcp-open-request", (e) => handler(e.payload));
  },

  /** An open_session request was answered or timed out. */
  async onMcpOpenRequestDone(handler: (requestId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ requestId: string }>("mcp-open-request-done", (e) => handler(e.payload.requestId));
  },

  async mcpOpenRespond(requestId: string, result: AiOpenResult): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("mcp_open_respond", { requestId, result });
  },

  /** The agent closes a pane it opened (MCP close_pane). */
  async onMcpClosePane(handler: (instanceId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ instanceId: string }>("mcp-close-pane", (e) => handler(e.payload.instanceId));
  },

  /** The MCP `run_command` tool typed a command into a pane (for the command history). */
  async onMcpCommand(handler: (p: { instanceId: string; command: string }) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ instanceId: string; command: string }>("mcp-command", (e) => handler(e.payload));
  },

  async mcpScreenReply(requestId: string, snapshot: McpScreenSnapshot): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("mcp_screen_reply", { requestId, snapshot });
  },

  /** Agent state reported by hooks of a local shell (through the app's local endpoint). */
  async agentHistory<T>(source: string, request: HistoryRequest): Promise<T> {
    const data = await invoke<T>("agent_history_query", { source, request });
    validateHistoryPage(data, request.op, request.op==="list" && request.index);
    return data;
  },

  async onAgentStateEvent(handler: (p: { paneId: string; state: string; kind: string; app: string; sessionId?: string }) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<{ paneId: string; state: string; kind: string; app: string }>("agent-state", (e) => handler(e.payload));
  },

  async agentHooksReadLocal(): Promise<{
    claudeDir: boolean;
    codexDir: boolean;
    agyDir: boolean;
    claudeSettings: string | null;
    codexHooks: string | null;
    agyHooks: string | null;
    scriptInstalled: boolean;
    script: string | null;
  }> {
    if (!isTauriRuntime()) throw new Error("desktop only");
    return invoke("agent_hooks_read_local");
  },

  async agentHooksWriteLocal(files: {
    script: string | null;
    claudeSettings: string | null;
    codexHooks: string | null;
    agyHooks: string | null;
  }): Promise<void> {
    if (!isTauriRuntime()) throw new Error("desktop only");
    await invoke("agent_hooks_write_local", { files });
  },

  /** Mouse cursor on screen, physical px. */
  async cursorPosition(): Promise<{ x: number; y: number } | null> {
    if (!isTauriRuntime()) return null;
    const p = await cursorPosition();
    return { x: p.x, y: p.y };
  },

  async mousePrimaryDown(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("mouse_primary_down");
  },

  /**
   * The terminal window under a screen point (physical px), not one of `exclude`. Only
   * the window actually on top there counts: one covered by another program does not.
   */
  async terminalWindowAt(at: { x: number; y: number }, exclude: string[] = []): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const label = await invoke<string | null>("terminal_window_at", {
      x: Math.round(at.x),
      y: Math.round(at.y),
      exclude,
    }).catch(() => null);
    return label ?? null;
  },

  /** The main window's backdrop follows the theme, and is used again at the next start. */
  async setWindowBackground(): Promise<void> {
    const rgb = backdropColor();
    if (!isTauriRuntime() || !rgb) return;
    await invoke("set_window_background", { rgb }).catch(console.error);
  },

  /** Bring the main window up. False when it no longer exists. */
  async showMainWindow(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    const main = await WebviewWindow.getByLabel("main");
    if (!main) return false;
    await main.unminimize().catch(() => undefined);
    await main.show().catch(() => undefined);
    await main.setFocus().catch(() => undefined);
    return true;
  },

  async broadcast(event: string, payload: unknown): Promise<void> {
    if (!isTauriRuntime()) return;
    await emit(event, payload);
  },

  async onBroadcast<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<T>(event, (e) => handler(e.payload));
  },

  async emitToWindow(label: string, event: string, payload: unknown): Promise<void> {
    if (!isTauriRuntime()) return;
    await emitTo(label, event, payload);
  },

  async onWindowEvent<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return getCurrentWindow().listen<T>(event, (e) => handler(e.payload));
  },

  /** Replace the saved custom themes; every window reloads them (`config-applied` with "themes"). */
  async saveCustomThemes(themes: ThemeDefinition[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("save_custom_themes", { themes });
    await emit("config-applied", ["themes"]);
  },

  /** Pick an image file for the terminal background (null: cancelled). */
  async pickImage(title: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const selected = await open({
      title,
      multiple: false,
      directory: false,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }],
    });
    return typeof selected === "string" ? selected : null;
  },

  /** Copy an image into the data folder; returns the stored name for settings.background.file. */
  async importBackgroundImage(path: string): Promise<string> {
    return invoke<string>("import_background_image", { path });
  },

  async readBackgroundImage(name: string): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>("read_background_image", { name });
  },

  async emitSettingsChanged(): Promise<void> {
    if (isTauriRuntime()) await emit("settings-changed");
  },

  async onSettingsChanged(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen("settings-changed", () => handler());
  },

  async readClipboard(): Promise<string> {
    if (!isTauriRuntime()) return navigator.clipboard.readText().catch(() => "");
    return readText().catch(() => "");
  },

  async writeClipboard(text: string): Promise<void> {
    if (!text) return;
    if (!isTauriRuntime()) return navigator.clipboard.writeText(text).catch(() => undefined);
    await writeText(text).catch(() => undefined);
  },

  /** host / username / protocol fill %h %u %P of the log file name pattern. */
  async startSessionLog(
    instanceId: string,
    label: string,
    vars?: { host?: string; username?: string; protocol?: string }
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<string>("start_session_log", {
      instanceId,
      label,
      host: vars?.host ?? null,
      username: vars?.username ?? null,
      protocol: vars?.protocol ?? null,
    });
  },

  /** Pause / resume a running log; resolves to the new paused state. */
  async pauseSessionLog(instanceId: string, paused: boolean): Promise<boolean> {
    if (!isTauriRuntime()) return paused;
    return invoke<boolean>("pause_session_log", { instanceId, paused });
  },

  /** XMODEM / YMODEM transfer. target: file (XMODEM receive) or folder (YMODEM receive). */
  async modemStart(opts: {
    instanceId: string;
    protocol: "xmodem" | "ymodem";
    send: boolean;
    files?: string[];
    target?: string | null;
    command?: string | null;
    packetSize?: number;
  }): Promise<void> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    await invoke("modem_start", {
      instanceId: opts.instanceId,
      protocol: opts.protocol,
      send: opts.send,
      files: opts.files ?? [],
      target: opts.target ?? null,
      command: opts.command ?? null,
      packetSize: opts.packetSize ?? null,
    });
  },

  async onModemStarted(handler: (p: ModemStartedPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<ModemStartedPayload>("modem-started", (e) => handler(e.payload));
  },

  /** JSON data kept next to settings.json: command_history, senders, last_sessions. */
  async loadDataFile<T>(name: DataFileName): Promise<T | null> {
    if (!isTauriRuntime()) {
      const raw = localStorage.getItem(`wtn-data-${name}`);
      return raw ? (JSON.parse(raw) as T) : null;
    }
    return invoke<T | null>("load_data_file", { name }).catch(() => null);
  },

  async saveDataFile(name: DataFileName, value: unknown): Promise<void> {
    if (!isTauriRuntime()) {
      localStorage.setItem(`wtn-data-${name}`, JSON.stringify(value));
      return;
    }
    await invoke("save_data_file", { name, value }).catch(() => undefined);
  },

  /** Write the selected categories to a file (encrypted when a password is given). */
  async configExport(path: string, categories: SyncCategory[], password: string): Promise<void> {
    await invoke("config_export", { path, categories, password });
  },

  async configInspect(path: string): Promise<ConfigBundleInfo> {
    return invoke<ConfigBundleInfo>("config_inspect", { path });
  },

  /** Returns the categories that were written. Every window gets `config-applied`. */
  async configImport(path: string, password: string, categories: SyncCategory[], mode: "merge" | "replace"): Promise<SyncCategory[]> {
    return invoke<SyncCategory[]>("config_import", { path, password, categories, mode });
  },

  /** Reach the sync target; what is stored there (null: nothing yet). */
  async syncTest(config: SyncSettings): Promise<ConfigBundleInfo | null> {
    return invoke<ConfigBundleInfo | null>("sync_test", { config });
  },

  async syncRun(config: SyncSettings, action: "auto" | "push" | "pull" | "merge"): Promise<SyncOutcome> {
    return invoke<SyncOutcome>("sync_run", { config, action });
  },

  /** Earlier uploads kept next to the remote file, newest first. */
  async syncVersions(config: SyncSettings): Promise<RemoteConfigVersion[]> {
    return invoke<RemoteConfigVersion[]>("sync_versions", { config });
  },

  /** Write a kept remote version to this computer (empty password: the sync password). */
  async syncRestoreVersion(config: SyncSettings, name: string, password: string): Promise<SyncCategory[]> {
    return invoke<SyncCategory[]>("sync_restore_version", { config, name, password });
  },

  async configBackups(): Promise<LocalConfigBackup[]> {
    if (!isTauriRuntime()) return [];
    return invoke<LocalConfigBackup[]>("config_backups");
  },

  async configRestoreBackup(name: string): Promise<SyncCategory[]> {
    return invoke<SyncCategory[]>("config_restore_backup", { name });
  },

  async syncState(): Promise<SyncStateInfo | null> {
    if (!isTauriRuntime()) return null;
    return invoke<SyncStateInfo>("sync_state").catch(() => null);
  },

  /** Imported / downloaded config was written to disk (the categories it touched). */
  async onConfigApplied(handler: (categories: SyncCategory[]) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => undefined;
    return listen<SyncCategory[]>("config-applied", (e) => handler(e.payload));
  },

  async writeTextFile(path: string, content: string): Promise<void> {
    if (!isTauriRuntime()) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
      a.download = path.split(/[\\/]/).pop() || "output.txt";
      a.click();
      return;
    }
    await invoke("write_text_file", { path, content });
  },

  /** Save-as dialog; null when cancelled. */
  async pickSavePath(title: string, defaultPath: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null> {
    if (!isTauriRuntime()) return defaultPath;
    const picked = await save({ title, defaultPath, filters });
    return typeof picked === "string" ? picked : null;
  },

  /** A saved session was opened (use count / last used, for sidebar sorting). */
  async recordSessionUse(id: string): Promise<void> {
    if (!isTauriRuntime()) {
      const raw = localStorage.getItem("wtn-data-session_usage");
      const usage = raw ? JSON.parse(raw) : {};
      usage[id] = { count: (usage[id]?.count ?? 0) + 1, lastUsed: Date.now() };
      localStorage.setItem("wtn-data-session_usage", JSON.stringify(usage));
      window.dispatchEvent(new CustomEvent("wtn-session-usage", { detail: usage }));
      return;
    }
    await invoke("record_session_use", { id }).catch(() => undefined);
  },

  async onSessionUsage(handler: (usage: Record<string, { count: number; lastUsed: number }>) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      const fn = (e: Event) => handler((e as CustomEvent).detail);
      window.addEventListener("wtn-session-usage", fn);
      return () => window.removeEventListener("wtn-session-usage", fn);
    }
    return listen<Record<string, { count: number; lastUsed: number }>>("session-usage", (e) => handler(e.payload));
  },

  /** Open a web / mail link in the system browser. */
  async openExternal(url: string): Promise<void> {
    if (!isTauriRuntime()) {
      window.open(url, "_blank", "noopener");
      return;
    }
    await invoke("open_external", { url });
  },

  /** This build's version ("0.1.3"), from the app config; empty outside Tauri. */
  appVersion(): Promise<string> {
    if (!isTauriRuntime()) return Promise.resolve("");
    appVersionPromise ??= getVersion().catch(() => "");
    return appVersionPromise;
  },

  /** Compare this build with the newest GitHub release (throws when offline / outside Tauri). */
  /** Where the configuration is stored (null outside Tauri). */
  async storageLocationInfo(): Promise<StorageLocationInfo | null> {
    if (!isTauriRuntime()) return null;
    return invoke<StorageLocationInfo | null>("storage_location_info");
  },

  /** The storage chooser to show at startup (first run / "ask at startup"), once per run. */
  async storageLocationPrompt(): Promise<StorageLocationInfo | null> {
    if (!isTauriRuntime()) return null;
    return invoke<StorageLocationInfo | null>("storage_location_prompt").catch(() => null);
  },

  async setStorageLocation(mode: StorageMode, path: string, askAtStartup: boolean, migrate: boolean): Promise<StorageApplyOutcome> {
    return invoke<StorageApplyOutcome>("set_storage_location", { mode, path, askAtStartup, migrate });
  },

  async restartApp(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("restart_app");
  },

  async checkUpdate(): Promise<UpdateInfo> {
    if (!isTauriRuntime()) throw new Error("not in Tauri");
    return invoke<UpdateInfo>("check_update");
  },

  /** Reaches GitHub through the proxy as entered (not yet saved); round trip in ms. */
  async testHttpProxy(mode: string, url: string): Promise<number> {
    if (!isTauriRuntime()) throw new Error("not in Tauri");
    return invoke<number>("test_http_proxy", { mode, url });
  },

  /** Downloads the update the last check offered; progress arrives via `onUpdateProgress`. */
  async downloadUpdate(): Promise<void> {
    await invoke("download_update");
  },

  /** Stops the update download; `downloadUpdate` then rejects with "cancelled". */
  async cancelUpdate(): Promise<void> {
    await invoke("cancel_update");
  },

  /** Starts the downloaded update and quits the app. */
  async applyUpdate(): Promise<void> {
    await invoke("apply_update");
  },

  async onUpdateProgress(handler: (p: UpdateProgress) => void): Promise<UnlistenFn> {
    return listen<UpdateProgress>("update-progress", (e) => handler(e.payload));
  },

  /** Command names for completion, from WindTerm's terminal/commands (empty when absent). */
  async commandCatalog(scheme: string): Promise<{ name: string; description: string }[]> {
    if (!isTauriRuntime()) return [];
    return invoke<{ name: string; description: string }[]>("command_catalog", { scheme }).catch(() => []);
  },

  async directoryCommands(instanceId: string, cwd: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    return invoke<string[]>("directory_commands", { instanceId, cwd }).catch(() => []);
  },

  async commandOptions(scheme: string, name: string): Promise<{ flags: string[]; label: string; description: string }[]> {
    if (!isTauriRuntime()) return [];
    return invoke<{ flags: string[]; label: string; description: string }[]>("command_options", { scheme, name }).catch(() => []);
  },

  async remoteStatus(): Promise<RemoteStatus | null> {
    if (!isTauriRuntime()) return null;
    return invoke<RemoteStatus>("remote_status").catch(() => null);
  },

  async remotePairing(reset = false): Promise<RemotePairing | null> {
    if (!isTauriRuntime()) return null;
    return invoke<RemotePairing>(reset ? "remote_reset_pairing" : "remote_pairing").catch(() => null);
  },

  async remoteKick(phone: number): Promise<void> {
    if (isTauriRuntime()) await invoke("remote_kick", { phone }).catch(() => undefined);
  },

  async remoteReportTabs(tabs: RemoteTab[]): Promise<void> {
    if (isTauriRuntime()) await invoke("remote_report_tabs", { tabs }).catch(() => undefined);
  },

  async remoteWatchState(): Promise<{ watched: WatchState; sizes: { paneId: string; cols: number; rows: number }[] }> {
    const none = { watched: { full: [], screen: [] }, sizes: [] };
    if (!isTauriRuntime()) return none;
    return invoke<typeof none>("remote_watch_state").catch(() => none);
  },

  async remoteRelease(paneId: string): Promise<void> {
    if (isTauriRuntime()) await invoke("remote_release", { paneId }).catch(() => undefined);
  },

  /** Records of a watched pane: [kind u8][len u32 LE][payload] (see remote.rs). */
  async remoteFeed(paneId: string, body: Uint8Array): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("remote_feed", body, { headers: { "x-pane": paneId } }).catch(() => undefined);
  },

  async onRemoteState(handler: (s: RemoteStatus) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<RemoteStatus>("remote-state", (e) => handler(e.payload));
  },

  /** Share a pane; errors: "no-relay" | "no-pane" | "too-many" | "old-relay" | a message. */
  async shareStart(paneId: string, options: ShareOptions): Promise<ShareInfo> {
    if (!isTauriRuntime()) throw new Error("no-relay");
    return invoke<ShareInfo>("share_start", { paneId, options });
  },

  async shareStop(id: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("share_stop", { id }).catch(() => undefined);
  },

  async shareUpdate(id: string, options: ShareOptions): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("share_update", { id, options }).catch(() => undefined);
  },

  async shareGrant(id: string, viewer: number, on: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("share_grant", { id, viewer, on }).catch(() => undefined);
  },

  async shareApprove(id: string, viewer: number, allow: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("share_approve", { id, viewer, allow }).catch(() => undefined);
  },

  async shareKick(id: string, viewer: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("share_kick", { id, viewer }).catch(() => undefined);
  },

  async shareList(): Promise<ShareInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<ShareInfo[]>("share_list").catch(() => []);
  },

  async onShareState(handler: (shares: ShareInfo[]) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<ShareInfo[]>("share-state", (e) => handler(e.payload));
  },

  async onSharePrompt(handler: (prompt: SharePrompt) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<SharePrompt>("share-prompt", (e) => handler(e.payload));
  },

  async onRemoteWatch(handler: (state: WatchState) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<WatchState>("remote-watch", (e) => handler(e.payload));
  },

  async onRemoteSnapshot(handler: (paneId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("remote-snapshot", (e) => handler(e.payload));
  },

  /** A phone asked to open a saved session (payload: its id). */
  async onRemoteOpenSession(handler: (sessionId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("remote-open-session", (e) => handler(e.payload));
  },

  /** A phone asked to close a tab (payload: its pane id); it asked for confirmation itself. */
  async onRemoteClosePane(handler: (paneId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("remote-close-pane", (e) => handler(e.payload));
  },

  async onRemoteSize(handler: (p: RemoteSizePayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<RemoteSizePayload>("remote-size", (e) => handler(e.payload));
  },

  async onRemoteLogin(handler: (p: RemoteLoginPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<RemoteLoginPayload>("remote-login", (e) => handler(e.payload));
  },

  async onRemotePhoneJoined(handler: (name: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<string>("remote-phone-joined", (e) => handler(e.payload));
  },

  async xserverStatus(): Promise<XServerStatus | null> {
    if (!isTauriRuntime()) return null;
    return invoke<XServerStatus>("xserver_status").catch(() => null);
  },

  async xserverStart(): Promise<XServerStatus> {
    if (!isTauriRuntime()) throw new Error("Browser preview mode");
    return invoke<XServerStatus>("xserver_start");
  },

  async xserverStop(): Promise<XServerStatus | null> {
    if (!isTauriRuntime()) return null;
    return invoke<XServerStatus>("xserver_stop");
  },

  async onXServerState(handler: (s: XServerStatus) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<XServerStatus>("xserver-state", (e) => handler(e.payload));
  },

  /** The backend asks before quitting with `count` sessions open (tray quit / closing the main window). */
  async onConfirmQuit(handler: (count: number) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return getCurrentWindow().listen<number>("confirm-quit", (e) => handler(e.payload));
  },

  /** Closing the main window with `closeAction: "ask"`: the page asks tray or quit. */
  async onCloseChoice(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return getCurrentWindow().listen("close-choice", () => handler());
  },

  /** Answer to `close-choice`: hide to the tray, or quit (still asks about open sessions). */
  async closeMainWindow(toTray: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("close_main_window", { toTray });
  },

  async stopSessionLog(instanceId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("stop_session_log", { instanceId });
  },

  async revealLog(path?: string | null): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("reveal_log", { path: path ?? null });
  },

  /** Open (or focus) the standalone session manager window. */
  /** Cross-window notification: sessions.json was saved. */
  async emitSessionsChanged(): Promise<void> {
    if (isTauriRuntime()) await emit("sessions-changed");
  },

  async onSessionsChanged(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen("sessions-changed", () => handler());
  },

  async reportLockedSessions(count: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("report_locked_sessions", { count }).catch(() => undefined);
  },

  /** confirmed: the user already agreed to end the open sessions. */
  async quitApp(confirmed = false): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("quit_app", { confirmed });
  },

  /**
   * Receive a pane's output as raw bytes over a binary channel. Call `ack(n)` once the
   * terminal has parsed n bytes: the backend sends at most ~512 KB ahead of that, and
   * stops reading the connection when it is far behind (flow control).
   */
  subscribeOutput(instanceId: string, handler: (bytes: Uint8Array) => void): OutputSubscription {
    if (!isTauriRuntime()) return { ack: () => {}, dispose: () => {} };
    const channel = new Channel<ArrayBuffer>((buf) => handler(new Uint8Array(buf)));
    const token = invoke<number>("subscribe_output", { instanceId, onOutput: channel });
    let unacked = 0;
    let timer = 0;
    let disposed = false;
    const send = () => {
      window.clearTimeout(timer);
      timer = 0;
      if (unacked === 0 || disposed) return;
      const bytes = unacked;
      unacked = 0;
      void invoke("ack_output", { instanceId, bytes }).catch(() => undefined);
    };
    return {
      // Acks are batched: big ones right away so the backend keeps streaming,
      // small interactive ones a moment later to save an IPC call per keystroke echo.
      ack: (bytes) => {
        unacked += bytes;
        if (unacked >= 64 * 1024) send();
        else if (!timer) timer = window.setTimeout(send, 16);
      },
      dispose: () => {
        send();
        disposed = true;
        channel.onmessage = () => {};
        void token.then((t) => invoke("unsubscribe_output", { instanceId, token: t })).catch(() => undefined);
      },
    };
  },

  async onTerminalState(
    handler: (payload: TerminalStatePayload) => void
  ): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<TerminalStatePayload>("terminal-state", (event) => {
      handler(event.payload);
    });
  },
};
