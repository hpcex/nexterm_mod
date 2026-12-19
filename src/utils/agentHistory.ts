import type { NodeSummary, SessionConfig, TerminalLeafNode } from "../types/domain";
import type { AgentStatus } from "./agentStatus";

export type AgentApp = "codex" | "claude" | "agy" | "opencode";
export interface Conversation {
  app: AgentApp;
  id: string;
  title: string;
  cwd: string;
  updated: number;
  model?: string;
  effort?: string;
  branch?: string;
  used?: number;
  window?: number;
  input?: number;
  output?: number;
  speed?: number;
  quota?: string;
  parentId?: string;
}
export interface HistoryMessage {
  role: "user" | "assistant" | "tool" | "result" | "diff" | "event";
  text: string;
  name?: string;
  time?: number;
}
export type HistoryRef = Pick<Conversation,"app"|"id"|"cwd"> & {
  updated?: number; // Absent on older nodes.
  projectRoot?: string;
  worktree?: string;
  continuedIn?: string;
};
export type HistoryRequest =
  | { op: "list"; q?: string; fullText?: boolean; offset?: number; limit?: number; app?:AgentApp; id?:string; shellPid?:number; index?:boolean; ids?:[AgentApp,string][] }
  | { op: "messages"; app: AgentApp; id: string; q?: string; offset?: number; limit?: number };
export interface HistorySource {
  key: string; // Stable identity for bookmarks; pane IDs are transient.
  target: string;
  label: string;
  leaf?: TerminalLeafNode;
  node?: string;
}

export function sourceKey(s: SessionConfig): string {
  if (s.protocol === "ssh") return JSON.stringify(["ssh", s.node, s.username, s.host.toLowerCase(), s.port, s.jumpHost?.host, s.jumpHost?.port, s.jumpHost?.username, s.credentialId, s.credentialHandoff ? s.id : ""]);
  if (s.node) return "node:" + s.node;
  return s.protocol === "wsl" ? "wsl" : "local";
}

export function historySources(leaves: TerminalLeafNode[], nodes: NodeSummary[], local: string): HistorySource[] {
  const sources: HistorySource[] = [{key: "local", target: "local", label: local}];
  for (const leaf of leaves) {
    const s = leaf.session;
    if (leaf.status !== "connected" || !(s.protocol === "ssh" || (s.protocol === "wsl" && !s.node))) continue;
    const key = sourceKey(s);
    if (!sources.some(v => v.key === key)) sources.push({
      key, target: "pane:" + leaf.paneId, leaf,
      label: s.protocol === "wsl" ? "WSL" : `SSH · ${s.label} · ${s.username}@${s.host}:${s.port}${s.node ? " · " + s.node : ""}`,
    });
  }
  for (const n of nodes) if (n.online) sources.push({key:"node:"+n.id, target:"node:"+n.id, label:"Node · " + (n.name || n.id), node:n.id});
  return sources;
}

export const historyKey = (source: HistorySource, item: HistoryRef) => JSON.stringify([source.key, item.app, item.id]);

export function findOpenPane(leaves: TerminalLeafNode[], states: Record<string,AgentStatus>, source: HistorySource, item: Conversation) {
  return leaves.find(l => {
    const st = states[l.paneId];
    return st?.app === item.app && st.sessionId === item.id && l.status === "connected" && sourceKey(l.session) === source.key;
  });
}

export function taskOrder(a:AgentStatus,b:AgentStatus) {
  const rank = {blocked: 0, error: 1, done: 2, working: 3, idle: 4};
  return rank[a.state] - rank[b.state] || a.since - b.since;
}
export function orderedTasks(leaves: TerminalLeafNode[], states: Record<string,AgentStatus>) {
  return leaves.filter(leaf => states[leaf.paneId]).map(leaf => ({leaf, status: states[leaf.paneId]}))
    .sort((a,b) => taskOrder(a.status,b.status));
}

export function resumeCommand(item: Conversation, fork: boolean) {
  const {app, id} = item;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,159}$/.test(id)) return null;
  if (app === "codex") return `codex ${fork ? "fork" : "resume"} ${id}`;
  if (app === "claude") return `claude --resume ${id}${fork ? " --fork-session" : ""}`;
  if (fork) return null;
  if (app === "agy") return "agy --conversation " + id;
  if (app === "opencode") return "opencode --session " + id;
  return null;
}

export function validHistoryDir(source: HistorySource, dir: string) {
  if (!dir || /[\x00-\x1f\x7f-\x9f]/.test(dir) || dir.length > 4096) return false;
  return source.leaf ? dir.startsWith("/") : /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(dir);
}

/** Start in the recorded directory, replacing any startup command inherited from
 * the source pane. Only a validated resume command may follow the POSIX cd. */
function historyTerminal(source: HistorySource, dir: string, label: string, newId: string, cmd?: string): SessionConfig | null {
  if (dir && !validHistoryDir(source,dir)) return null;
  const base = source.leaf?.session;
  const cd = base && dir ? "cd '" + dir.replace(/'/g, "'\\''") + "'" : undefined;
  const startupCommand = cd && cmd ? cd + " && " + cmd : cd || cmd;
  const fresh: SessionConfig = {
    id: newId, label, group: "", protocol: source.node ? "custom" : "powershell",
    node: source.node, host: "", port: 0, username: "", authType: "none", term: "xterm-256color", keepAliveSecs: 0,
  };
  return {...(base ?? fresh), startupCommand, workingDir: base ? undefined : dir || undefined};
}

export function projectTerminalConfig(source:HistorySource, dir:string, label:string, newId:string) {
  return dir ? historyTerminal(source,dir,label,newId) : null;
}

export function resumeConfig(source: HistorySource, item: Conversation, fork: boolean, newId: string): SessionConfig | null {
  const cmd = resumeCommand(item, fork);
  return cmd ? historyTerminal(source,item.cwd || "",item.app,newId,cmd) : null;
}

export function contextPct(item: Conversation) {
  if (!Number.isFinite(item.used) || !item.window || item.window <= 0) return null;
  return Math.round(100 * item.used! / item.window);
}

export function projectOf(item: Conversation) {
  return item.cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || item.cwd || "—";
}

/** A remote terminal may print any bytes. Validate before rendering an RPC response. */
export function validateHistoryPage(page: unknown, op: HistoryRequest["op"], index=false) {
  const valid = (value:unknown, keys:string[], optional:string[], numbers:string[]) => {
    if (!value || typeof value !== "object") return false;
    const obj = value as Record<string,unknown>;
    return keys.every(k=>typeof obj[k] === "string") &&
      optional.every(k=>obj[k] == null || typeof obj[k] === "string") &&
      numbers.every(k=>obj[k] == null || Number.isFinite(obj[k]));
  };
  const data = page as Record<string,unknown>;
  if (op === "list") {
    if (Number.isSafeInteger(data?.total) && Array.isArray(data.sessions) && (data.total as number)>=data.sessions.length && data.sessions.every(s =>
      valid(s, ["app","id","cwd"], ["projectRoot","worktree","continuedIn"], ["updated"]) &&
      (s.updated == null || (s.updated >= 0 && s.updated <= 8640000000000000)) &&
      ["codex","claude","agy","opencode"].includes(s.app) &&
      (index || (valid(s, ["title"], ["model","effort","branch","parentId","quota"], ["input","output","speed","used","window"]) &&
      Number.isFinite(s.updated))))) return;
  } else if (typeof data?.more === "boolean" && Array.isArray(data.messages) && data.messages.every(m =>
    valid(m, ["role","text"], ["name"], ["time"]) && ["assistant","user","tool","result","diff","event"].includes(m.role))) return;
  throw new Error("Invalid Agent history response");
}
