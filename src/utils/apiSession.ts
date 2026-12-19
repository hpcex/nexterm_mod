// Pure helpers of API workbench sessions (protocol "api", Issue #34).
import type { ApiConfig, SessionConfig } from "../types/domain";

/** A saved session always has private storage, even before its first open. */
export function apiLocation(cfg: ApiConfig | null | undefined): "drafts" | "managed" | "folder" {
  if (cfg?.folder?.trim()) return "folder";
  return cfg?.drafts ? "drafts" : "managed";
}

/** The backend also resolves directory aliases when writing the profiles. */
export function apiFolderOwner(sessions: SessionConfig[], id: string, folder: string): SessionConfig | undefined {
  const key = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const wanted = key(folder);
  return sessions.find((s) => s.protocol === "api" && s.id !== id && s.api?.folder && key(s.api.folder) === wanted);
}

/** Last path segment of a folder ("D:\\repo\\api" → "api"). */
export function folderName(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path.trim();
}

/** The session list's second line. */
export function apiTargetSummary(s: Pick<SessionConfig, "api">): string {
  switch (apiLocation(s.api)) {
    case "folder":
      return `API · ${s.api?.folder?.trim() ?? ""}`;
    case "managed":
      return "API · Nexterm";
    default:
      return "API";
  }
}

/** Methods that do not change data (no confirmation in protected environments). */
export const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

/** Whether sending `method` in `environment` needs a confirmation (`nexterm.json`). */
export function needsProtectedConfirm(method: string, environment: string | undefined, protectedEnvironments: string[] | undefined): boolean {
  if (!environment || !protectedEnvironments?.includes(environment)) return false;
  return !SAFE_METHODS.includes(method.trim().toUpperCase());
}

/** CSS class suffix of an HTTP method (colors in the tree and the URL bar). */
export function methodClass(method: string | undefined): string {
  const m = (method ?? "").toUpperCase();
  if (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(m)) return m.toLowerCase();
  return "other";
}

/** What a session's own network route is (the "经由" picker's "session" entry). */
export type SessionRoute =
  | { kind: "direct" }
  | { kind: "via"; sessionId: string; name?: string }
  | { kind: "jump"; host: string; port: number }
  | { kind: "node"; id: string }
  | { kind: "proxy"; type: string; host: string; port: number };

/** The route a session is configured with, in the backend's order (`api/route.rs` `describe`). */
export function sessionRoute(s: Pick<SessionConfig, "via" | "jumpHost" | "node" | "proxy">, sessions: Pick<SessionConfig, "id" | "label" | "host">[] = []): SessionRoute {
  const via = s.via?.trim();
  if (via) {
    const target = sessions.find((x) => x.id === via);
    return { kind: "via", sessionId: via, name: target ? target.label.trim() || target.host : undefined };
  }
  const j = s.jumpHost;
  if (j?.enabled && j.host.trim()) return { kind: "jump", host: j.host.trim(), port: j.port };
  if (s.node?.trim()) return { kind: "node", id: s.node.trim() };
  const p = s.proxy;
  if (p) {
    const kind = (p.kind ?? "").toLowerCase();
    const on = kind === "command" ? Boolean(p.command?.trim()) : Boolean(kind && kind !== "none" && p.host.trim() && p.port);
    if (on) return { kind: "proxy", type: kind, host: p.host.trim(), port: p.port };
  }
  return { kind: "direct" };
}

/**
 * The session fields that pin a route chosen in the pane ("保存到会话"). The other routes are
 * turned off (jump host disabled, proxy "none") rather than dropped, so their settings stay.
 */
export function routePatch(
  route: { kind: string; sessionId?: string; id?: string },
  s: Pick<SessionConfig, "proxy" | "jumpHost">
): Partial<Pick<SessionConfig, "via" | "node" | "proxy" | "jumpHost">> | null {
  const off = {
    proxy: s.proxy ? { ...s.proxy, kind: "none" as const } : s.proxy,
    jumpHost: s.jumpHost ? { ...s.jumpHost, enabled: false } : s.jumpHost,
  };
  switch (route.kind) {
    case "direct":
      return { ...off, via: undefined, node: null };
    case "via":
      return route.sessionId ? { ...off, via: route.sessionId, node: null } : null;
    case "node":
      return route.id ? { ...off, via: undefined, node: route.id } : null;
    default:
      return null;
  }
}
