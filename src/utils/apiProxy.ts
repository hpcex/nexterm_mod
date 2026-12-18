// A request's own proxy (`nexterm.json` `requestProxies`; Rust `nexterm_api::proxy` applies it):
// the setting in the map, the form of the request settings (Bruno's proxy connection format, as
// the collection proxy), and the proxy options of the commands "copy as command" / "run in
// terminal" build.
import type { ApiCommandProxy, ApiProxyConnection, ApiRequestProxy } from "../types/api";
import { isObject } from "./apiJson";
import { bashQuote, cmdQuote } from "./apiExport/snippets";

export type RequestProxyMode = "inherit" | "direct" | "custom";

/** A proxy setting as stored (an entry of `requestProxies`, an unsaved request's own); null: inherit (none or an unknown one). */
export function parseRequestProxy(v: unknown): ApiRequestProxy | null {
  if (!isObject(v)) return null;
  if (v.mode === "direct") return { mode: "direct" };
  if (v.mode === "custom") return { mode: "custom", config: isObject(v.config) ? (v.config as ApiProxyConnection) : {} };
  return null;
}

/** The request's setting in the `requestProxies` map; null: inherit (no entry or an unknown one). */
export function requestProxyOf(map: unknown, path: string): ApiRequestProxy | null {
  return parseRequestProxy(isObject(map) ? map[path] : undefined);
}

export function requestProxyMode(map: unknown, path: string): RequestProxyMode {
  return requestProxyOf(map, path)?.mode ?? "inherit";
}

/** The `requestProxies` map with `path` set to `value` (null: inherit, the entry goes); undefined once empty. */
export function withRequestProxy(map: unknown, path: string, value: ApiRequestProxy | null): Record<string, ApiRequestProxy> | undefined {
  const next: Record<string, ApiRequestProxy> = {};
  if (isObject(map)) {
    for (const k of Object.keys(map)) {
      const v = requestProxyOf(map, k);
      if (v) next[k] = v;
    }
  }
  delete next[path];
  if (value) next[path] = value;
  return Object.keys(next).length ? next : undefined;
}

/** The fields of the custom proxy form. */
export interface ConnectionForm {
  protocol: string;
  hostname: string;
  /** Digits or a `{{variable}}`. */
  port: string;
  authOn: boolean;
  username: string;
  password: string;
  bypassProxy: string;
}

const text = (x: unknown) => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");

export function connectionForm(c: ApiProxyConnection | undefined): ConnectionForm {
  const a = isObject(c?.auth) ? c!.auth! : null;
  return {
    protocol: text(c?.protocol) || "http",
    hostname: text(c?.hostname),
    port: text(c?.port),
    authOn: a !== null && a.disabled !== true,
    username: text(a?.username),
    password: text(a?.password),
    bypassProxy: text(c?.bypassProxy),
  };
}

/** The connection config of the form, as Bruno writes one; a port that is not a number stays text (a variable). */
export function connectionFromForm(f: ConnectionForm): ApiProxyConnection {
  const port = f.port.trim();
  const out: ApiProxyConnection = { protocol: f.protocol || "http", hostname: f.hostname.trim() };
  if (/^\d+$/.test(port)) out.port = Number(port);
  else if (port) out.port = port;
  const auth: NonNullable<ApiProxyConnection["auth"]> = { username: f.username, password: f.password };
  if (!f.authOn) auth.disabled = true;
  out.auth = auth;
  out.bypassProxy = f.bypassProxy;
  return out;
}

const isVariable = (s: string) => /^\{\{[^{}]+\}\}$/.test(s.trim());

/** A password typed as is (not a `{{variable}}`): it is written into `nexterm.json` in clear text. */
export function plainPassword(f: ConnectionForm): boolean {
  return f.authOn && f.password.trim() !== "" && !isVariable(f.password);
}

/** What keeps a custom proxy from working: no host, or a port that is neither 1–65535 nor a variable. */
export function connectionProblems(f: ConnectionForm): ("host" | "port")[] {
  const out: ("host" | "port")[] = [];
  if (!f.hostname.trim()) out.push("host");
  const port = f.port.trim();
  const n = Number(port);
  if (!(isVariable(port) || (/^\d+$/.test(port) && n > 0 && n < 65536))) out.push("port");
  return out;
}

// ---- commands ----

export type CommandTool = "curl" | "grpcurl" | "websocat";
export type CommandShell = "posix" | "cmd";
/** What a tool cannot take (i18n key under `apiProxy.command.`). */
export type ProxyNote = "grpcurlSocks" | "websocatProxy";

/** curl's `--noproxy` list: domains (`*.corp` → `corp`); entries it has no form for are left out. */
export function curlNoProxy(bypass: string[]): string {
  return bypass
    .map((b) => b.trim())
    .map((b) => (b === "*" ? b : b.replace(/^\*\./, "").replace(/^\./, "")))
    .filter((b) => b && (b === "*" || !/[*<>]/.test(b)))
    .join(",");
}

/** `text` with `args` right after its first `tool ` (at the start of a line or after a pipe). */
function afterTool(text: string, tool: string, args: string[]): string {
  if (!args.length) return text;
  return text.replace(new RegExp(`(^|\\n|\\| )${tool} `), (_m, lead: string) => `${lead}${tool} ${args.join(" ")} `);
}

/** `text` run with environment variables: `A=x tool ...` (bash) or `set "A=x" && tool ...` (cmd). */
function withEnv(text: string, tool: string, shell: CommandShell, env: [string, string][]): string {
  if (!env.length) return text;
  if (shell === "cmd") return `${env.map(([k, v]) => `set "${k}=${v}"`).join(" && ")} && ${text}`;
  return text.replace(new RegExp(`(^|\\n|\\| )${tool} `), (_m, lead: string) => `${lead}${env.map(([k, v]) => `${k}=${bashQuote(v)}`).join(" ")} ${tool} `);
}

/**
 * A command (`tool`, quoted for `shell`) with the request's own proxy setting: curl `--proxy` /
 * `--noproxy`, grpcurl through `HTTPS_PROXY` / `NO_PROXY` (HTTP proxies only), websocat
 * `--socks5` (SOCKS5 only). `note`: the setting the tool cannot take (the command goes without it).
 */
export function withCommandProxy(text: string, tool: CommandTool, shell: CommandShell, proxy: ApiCommandProxy | undefined | null): { text: string; note?: ProxyNote } {
  if (!proxy) return { text };
  const q = shell === "cmd" ? cmdQuote : bashQuote;
  if (tool === "curl") {
    if (proxy.mode === "direct") return { text: afterTool(text, "curl", ["--noproxy", q("*")]) };
    const noProxy = curlNoProxy(proxy.bypass);
    return { text: afterTool(text, "curl", ["--proxy", q(proxy.url), ...(noProxy ? ["--noproxy", q(noProxy)] : [])]) };
  }
  if (tool === "grpcurl") {
    if (proxy.mode === "direct") return { text: withEnv(text, "grpcurl", shell, [["NO_PROXY", "*"]]) };
    if (proxy.protocol !== "http" && proxy.protocol !== "https") return { text, note: "grpcurlSocks" };
    const noProxy = curlNoProxy(proxy.bypass);
    return { text: withEnv(text, "grpcurl", shell, [["HTTPS_PROXY", proxy.url], ...(noProxy ? ([["NO_PROXY", noProxy]] as [string, string][]) : [])]) };
  }
  if (proxy.mode === "direct") return { text };
  if (proxy.protocol !== "socks5") return { text, note: "websocatProxy" };
  const host = proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host;
  const auth = proxy.username || proxy.password ? ["--socks5-user-pass", q(`${proxy.username ?? ""}:${proxy.password ?? ""}`)] : [];
  return { text: afterTool(text, "websocat", ["--socks5", q(`${host}:${proxy.port}`), ...auth]) };
}
