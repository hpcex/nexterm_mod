// "Run in terminal" of an API request (Issue #34, 与终端联动): where the command runs — decided by
// the pane's route, so the command reaches the server the way the request does — and the
// command line for that shell (curl / grpcurl / websocat, one line, variables filled in).
import type { SessionConfig } from "../types/domain";
import type { PreparedGrpc, PreparedRequest, PreparedWebSocket } from "./apiExport/types";
import { cmdQuote, toCurl, toCurlCmd, toGrpcurl, toWebsocat } from "./apiExport/snippets";
import type { RouteSsh } from "./apiRoute";

/** How arguments are quoted: bash / zsh (SSH, Linux nodes) or Windows cmd.exe. */
export type CommandShell = "posix" | "cmd";

/** Where the command runs. */
export type TerminalPlan =
  /** A new tab on the connection of an open SSH pane (no new login). */
  | { where: "pane"; paneId: string; session: SessionConfig; shell: "posix" }
  /** A new tab logging in to a saved SSH session. */
  | { where: "session"; session: SessionConfig; shell: "posix" }
  /** A shell on the remote node the route goes through. */
  | { where: "node"; node: string; shell: CommandShell }
  /** A local cmd.exe; `note`: the route (jump host / proxy) is not taken by the command. */
  | { where: "local"; shell: "cmd"; note?: "jump" | "proxy" };

/** Where to run the command for a route (`routeSsh`); `nodeOs` is the node's system when known. */
export function terminalPlan(r: RouteSsh, nodeOs?: (id: string) => string | undefined): TerminalPlan {
  if (r.kind === "session") return r.paneId ? { where: "pane", paneId: r.paneId, session: r.session, shell: "posix" } : { where: "session", session: r.session, shell: "posix" };
  if (r.kind === "pane") return { where: "pane", paneId: r.pane.paneId, session: r.pane.session, shell: "posix" };
  if (r.reason === "node" && r.node) return { where: "node", node: r.node, shell: /windows/i.test(nodeOs?.(r.node) ?? "") ? "cmd" : "posix" };
  return r.reason === "jump" || r.reason === "proxy" ? { where: "local", shell: "cmd", note: r.reason } : { where: "local", shell: "cmd" };
}

const QUICK: Pick<SessionConfig, "group" | "host" | "port" | "username" | "authType" | "term" | "keepAliveSecs"> = {
  group: "",
  host: "",
  port: 0,
  username: "",
  authType: "none",
  term: "xterm-256color",
  keepAliveSecs: 0,
};

/** The terminal session that runs `command` (its startup command); for `pane`, open it with `reuseFrom: plan.paneId`. */
export function terminalSession(plan: TerminalPlan, command: string, id: string, label: string): SessionConfig {
  switch (plan.where) {
    case "pane":
    case "session":
      // A copy of the SSH session; its saved port forwards stay with the original.
      return { ...plan.session, id, label, startupCommand: command, tunnels: [] };
    case "node":
      return { ...QUICK, id, label, protocol: plan.shell === "cmd" ? "cmd" : "custom", node: plan.node, startupCommand: command };
    default:
      return { ...QUICK, id, label, protocol: "cmd", startupCommand: command };
  }
}

/** JSON on one line (a terminal takes the command as typed lines); other text as is. */
export function compactJson(text: string): string {
  if (!/[\r\n]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

/** curl for the shell. */
export function httpCommand(req: PreparedRequest, shell: CommandShell): string {
  const r: PreparedRequest = req.body.kind === "text" ? { ...req, body: { kind: "text", text: compactJson(req.body.text) } } : req;
  return shell === "cmd" ? toCurlCmd(r, { multiline: false }) : toCurl(r, { multiline: false });
}

const grpcAddress = (url: string): string => url.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");

/**
 * grpcurl for the shell. `.proto` files are on this computer: a terminal elsewhere (`local`
 * false) leaves them out and relies on server reflection.
 */
export function grpcCommand(req: PreparedGrpc, shell: CommandShell, local: boolean): string {
  const messages = req.messages.map(compactJson).filter((m) => m.trim());
  const r: PreparedGrpc = { ...req, messages: messages.length ? [messages.join(" ")] : [], protoFiles: local ? req.protoFiles : [], importPaths: local ? req.importPaths : [] };
  if (shell === "posix") return toGrpcurl(r, { multiline: false });
  const args: string[] = [];
  if (r.plaintext) args.push("-plaintext");
  if (r.insecure) args.push("-insecure");
  for (const p of r.importPaths) args.push("-import-path", cmdQuote(p));
  for (const p of r.protoFiles) args.push("-proto", cmdQuote(p));
  for (const m of r.metadata) args.push("-H", cmdQuote(`${m.name}: ${m.value}`));
  if (r.messages.length) args.push("-d", cmdQuote(r.messages[0]));
  args.push(cmdQuote(grpcAddress(r.url)), cmdQuote(r.method.replace(/^\//, "")));
  return ["grpcurl", ...args].join(" ");
}

/** websocat for the shell, interactive: the user types the messages (the saved ones are not piped in). */
export function websocketCommand(req: PreparedWebSocket, shell: CommandShell): string {
  if (shell === "posix") return toWebsocat({ ...req, messages: [] }, { multiline: false });
  return ["websocat", ...req.headers.flatMap((h) => ["-H", cmdQuote(`${h.name}: ${h.value}`)]), cmdQuote(req.url)].join(" ");
}
