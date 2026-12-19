import type { NodeStatus, SessionConfig } from "../types/domain";
import { normalizeCwd, windowsPromptCwd } from "./directoryCompletion";
import { resolveTyped } from "./sftpPaths";

export type NodeShell = "powershell" | "cmd";

/** Only native shells share the Windows node's drive namespace. */
export function nodeShell(s: Pick<SessionConfig, "node" | "protocol" | "shellCommand">, status?: NodeStatus): NodeShell | undefined {
  if (!s.node || (status?.hello && status.hello.os !== "windows")) return;
  if (s.protocol === "powershell" || s.protocol === "cmd") return s.protocol;
  if (s.protocol === "custom" && !s.shellCommand?.trim() && status?.hello?.os === "windows") return "powershell";
}

export function nodeFileAccess(status?: NodeStatus) {
  const hello = status?.hello;
  const policy = hello?.policy as { files?: string; fileProtocol?: number } | undefined;
  const mode = policy?.files;
  if (mode === "off") return "off";
  if (hello && (!hello.caps.includes("files") || (policy?.fileProtocol ?? 0) < 2)) return "upgrade";
  return mode === "read" ? "read" : "write";
}

/** OSC 7 produces /C:/dir, Windows prompts produce C:/dir. Ignore non-filesystem providers. */
export function nodeCwd(raw?: string): string | undefined {
  const s = normalizeCwd(raw && /^\/[a-z]:$/i.test(raw) ? raw + "/" : raw);
  if (!s || !/^[a-z]:\//i.test(s) || /[<>:"|?*]/.test(s.slice(2)) || s.split("/").some(x => x === ".." || x === ".")) return;
  return "/" + s[0].toUpperCase() + s.slice(1).replace(/\/+$/, "");
}

export function nativePath(path: string) {
  if (!/^\/[a-z]:(?:\/|$)/i.test(path)) return path;
  return path.slice(1).replace(/\//g, "\\") + (path.length === 3 ? "\\" : "");
}

export function nodeInput(input: string) {
  const p = input.replace(/\\/g, "/");
  return p.replace(/^\/?([a-z]):(?=\/|$)/i, (_, drive: string) => "/" + drive.toUpperCase() + ":");
}

export function resolveNodePath(input: string, cwd: string, home: string) {
  const path = nodeInput(input.trim());
  if (path.startsWith("//")) return path; // UNC must not be interpreted as a local drive
  return resolveTyped(path, cwd, home);
}

export function nodeCd(shell: NodeShell, dir: string): string | undefined {
  const path = nativePath(dir);
  if (!/^[a-z]:\\/i.test(path) || /[\x00-\x1f\x7f"<>|?*]/.test(path)) return;
  if (shell === "cmd") {
    // CMD expands variables even in quoted paths.
    if (/[%!]/.test(path)) return;
    return 'cd /d "' + path + '"\r';
  }
  return "Set-Location -LiteralPath '" + path.replace(/['\u2018\u2019\u201a\u201b]/g, s => "'" + s) + "'\r";
}

export function canWriteNodeDir(dir: string, virtual: boolean, readOnly: boolean) {
  return !!dir && dir !== "/" && !virtual && !readOnly;
}

export function nodeDropDir(shell: NodeShell | undefined, prompt: string, reported?: string) {
  const visible = windowsPromptCwd(prompt);
  if (visible) return nodeCwd(visible);
  if (shell === "powershell" && !/^PS [^>]+>/.test(prompt)) return nodeCwd(reported);
}

/** A PS prompt can omit OSC 7 in registry/other providers. Only retain a
 * filesystem report from the current prompt cycle, including older nodes. */
export function nodePromptTracker() {
  let fresh = false;
  return {
    report() { fresh = true; },
    clearOnMark(mark: string) {
      if (mark[0] === "D" || mark[0] === "C") {
        fresh = false;
        return mark[0] === "C";
      }
      if (mark[0] !== "A") return false;
      const clear = !fresh;
      fresh = false;
      return clear;
    },
  };
}

export function sameDropSession(live: { status: string; reconnectCount: number; session: { node?: string | null } } | undefined,
                                original: { reconnectCount: number; session: { node?: string | null } }) {
  return live?.status === "connected" && !!original.session.node &&
    live.session.node === original.session.node && live.reconnectCount === original.reconnectCount;
}

export function retainPendingDrops<T>(pending: ReadonlyMap<string, T>, keep: (item: T) => boolean): ReadonlyMap<string, T> {
  let next: Map<string, T> | undefined;
  for (const [id, item] of pending) {
    if (keep(item)) continue;
    next ??= new Map(pending);
    next.delete(id);
  }
  return next ?? pending;
}

const preparing = new Set<string>();
export async function withDropLock(pane: string, work: () => Promise<void>): Promise<boolean> {
  if (preparing.has(pane)) return false;
  preparing.add(pane);
  try { await work(); return true; }
  finally { preparing.delete(pane); }
}
