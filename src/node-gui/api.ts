import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/**
 * Commands and events of `nexterm-node-gui` (Rust `src-tauri/crates/nexterm-node-gui/src/lib.rs`).
 * Status types mirror `nexterm-core` `node::host` (camelCase); `NodeConfig` and `Policy` mirror
 * `node.toml` and keep its snake_case keys.
 */

export type AuthKind = "device" | "one_time" | "permanent";

export type RelayState =
  | { state: "idle" }
  | { state: "connecting" }
  | { state: "online" }
  | { state: "offline"; error: string };

/** Mirrors `nexterm-core` `node::host::DirectState`. */
export type DirectState =
  | { state: "disabled" }
  | { state: "listening"; addr: string; reach: string[] }
  | { state: "error"; error: string };

export interface StreamStatus {
  /** `<session>/<stream>`: the `kick` target. */
  key: string;
  kind: string;
  target: string;
  since: number;
  bytesIn: number;
  bytesOut: number;
}

export interface SessionStatus {
  id: number;
  auth: AuthKind;
  device: string | null;
  deviceName: string;
  peer: string;
  since: number;
  rttMs: number | null;
  streams: StreamStatus[];
}

export interface FailureRecord {
  time: number;
  auth: string;
  peer: string;
  reason: string;
}

export interface HostStatus {
  nodeId: string | null;
  name: string;
  relay: string;
  relayState: RelayState;
  /** The LAN listener (`[direct]`); older nodes may not send it. */
  direct: DirectState;
  oneTimeEnabled: boolean;
  permanentSet: boolean;
  trustedDevices: number;
  sessions: SessionStatus[];
  recentFailures: FailureRecord[];
  recentFailureCount: number;
  /** Connections waiting for the owner's confirmation. */
  pending?: ApprovalRequest[];
}

export interface DeviceSummary {
  id: string;
  name: string;
  os: string;
  authKind: "oneTime" | "permanent";
  createdAt: number;
  lastSeen: number;
  connections: number;
}

export type TcpMode = "any" | "private" | "list" | "off";

/** `serial = "all" | "off" | [ports]`. */
export type SerialRule = "all" | "off" | string[];

export interface Policy {
  tcp: TcpMode;
  tcp_allow: string[];
  tcp_deny: string[];
  serial: SerialRule;
  adb: boolean;
  pty: boolean;
  pty_custom: boolean;
  files?: "off" | "read" | "read_write" | null;
  file_roots?: string[];
  max_streams: number;
}

export interface NodeConfig {
  relay: string;
  token: string;
  name: string;
  auth: {
    one_time: string;
    one_time_interval: string;
    trust_with_one_time: boolean;
    /** "新连接需要确认" (on by default). */
    require_confirm: boolean;
    /** Also ask for trusted devices (off: their reconnects stay silent). */
    confirm_trusted: boolean;
  };
  /** LAN listener: controllers connect by address, without the relay. */
  direct: { enabled: boolean; port: number; bind: string };
  default_policy: Policy;
  password_policy?: Policy | null;
}

export type Mode = "setup" | "host" | "viewer";

/** `get_state` and the `node-state` event. */
export interface Snapshot {
  mode: Mode;
  dataDir: string;
  status: HostStatus | null;
  code: string | null;
  config: NodeConfig | null;
  error: string | null;
}

export interface Prefs {
  closeToTray: boolean;
  language: string;
}

export interface PrefsView extends Prefs {
  autostart: boolean;
}

/** A connection waiting for confirmation; answer with `answerApproval(id, allow)`. */
export interface ApprovalRequest {
  id: number;
  auth: AuthKind;
  device: string | null;
  deviceName: string;
  peer: string;
  /** Unix ms when it is declined without an answer. */
  expiresAt: number;
}

export const api = {
  getState: () => invoke<Snapshot>("get_state"),
  /** First run; resolves with the node ID (3-3-4). */
  setupNode: (relay: string, token: string, name: string, direct: number | null) =>
    invoke<string>("setup_node", { relay, token, name, direct }),
  rotateCode: () => invoke<string | null>("rotate_code"),
  setPassword: (password: string, revokeDevices: boolean) => invoke<void>("set_password", { password, revokeDevices }),
  clearPassword: () => invoke<void>("clear_password"),
  listDevices: () => invoke<DeviceSummary[]>("list_devices"),
  revokeDevice: (id: string) => invoke<void>("revoke_device", { id }),
  revokeAllDevices: () => invoke<number>("revoke_all_devices"),
  /** `<session>`, `<session>/<stream>` or a device ID. */
  kick: (target: string) => invoke<string>("kick", { target }),
  resetId: () => invoke<void>("reset_id"),
  /** Resolves with the rules the node ignores. */
  saveConfig: (config: NodeConfig) => invoke<string[]>("save_config", { config }),
  getPrefs: () => invoke<PrefsView>("get_prefs"),
  savePrefs: (prefs: Prefs, autostart: boolean) => invoke<void>("save_prefs", { prefs, autostart }),
  setLanguage: (language: string) => invoke<void>("set_language", { language }),
  answerApproval: (id: number, allow: boolean) => invoke<void>("answer_approval", { id, allow }),
  auditLog: (lines?: number) => invoke<string[]>("audit_log", { lines: lines ?? null }),
  quit: () => invoke<void>("quit_app"),
  onState: (handler: (s: Snapshot) => void): Promise<UnlistenFn> => listen<Snapshot>("node-state", (e) => handler(e.payload)),
};

export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
