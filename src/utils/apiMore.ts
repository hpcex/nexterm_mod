// Pure pieces of the API workbench's smaller features: the copy-to-collection target, the
// GraphQL schema cache key, variable value variants, the collection proxy form, the per-request
// certificate setting, the history size setting and secret variables taken from the credential
// manager. Kept apart from the components so vitest can cover them.

import { isObject, type Json } from "./apiJson";

// ---- copy a request into another collection ----

export type CopyTargetChoice = { kind: "managed"; id: string; name: string } | { kind: "folder"; folder: string; name: string };

/** The `target` of `api_copy_request` / `api_collection_folders`. */
export function copyTargetOf(c: CopyTargetChoice): { collectionId?: string; folder?: string } {
  return c.kind === "managed" ? { collectionId: c.id } : { folder: c.folder };
}

/** Folder paths as a tree list: sorted so children follow their parent, with depth and name. */
export function folderOptions(paths: string[]): { path: string; name: string; depth: number }[] {
  return [...paths]
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map((p) => {
      const parts = p.split("/").filter(Boolean);
      return { path: p, name: parts[parts.length - 1] ?? p, depth: Math.max(0, parts.length - 1) };
    });
}

// ---- GraphQL schema cache ----

const GQL_PARAMS = new Set(["query", "variables", "operationname", "extensions"]);

/**
 * The key a GraphQL schema is cached under: the collection, the environment and the request's
 * URL with its variables filled in (a GET request's query string carries the operation, which
 * does not change the schema, so those parameters are left out).
 */
export function gqlSchemaKey(collectionKey: string, environment: string, interpolatedUrl: string): string {
  let url = interpolatedUrl.trim();
  const hash = url.indexOf("#");
  if (hash >= 0) url = url.slice(0, hash);
  const q = url.indexOf("?");
  if (q >= 0) {
    const kept = url
      .slice(q + 1)
      .split("&")
      .filter((p) => p && !GQL_PARAMS.has(decodeURIComponent(p.split("=")[0].replace(/\+/g, " ")).toLowerCase()));
    url = url.slice(0, q) + (kept.length ? `?${kept.join("&")}` : "");
  }
  return `${collectionKey}|${environment}|${url}`;
}

// ---- variable value variants (OpenCollection `VariableValueVariant`) ----

export interface ValueVariant extends Json {
  title: string;
  selected?: boolean;
  value: unknown;
}

/** The variants of a variable value, or null for a single value. */
export function valueVariants(v: unknown): { titles: string[]; selected: number } | null {
  if (!Array.isArray(v)) return null;
  const list = v as Json[];
  const i = list.findIndex((x) => isObject(x) && x.selected === true);
  return { titles: list.map((x, j) => (isObject(x) && typeof x.title === "string" && x.title ? x.title : `#${j + 1}`)), selected: i < 0 ? 0 : i };
}

/** The value with variant `index` selected (exactly one `selected: true`). */
export function selectValueVariant(v: unknown, index: number): unknown {
  if (!Array.isArray(v)) return v;
  return (v as Json[]).map((x, j) => {
    const { selected: _s, ...rest } = isObject(x) ? x : { title: "", value: x };
    void _s;
    return j === index ? { ...rest, selected: true } : rest;
  });
}

/** A new variant `title` (empty value, selected); a single value becomes the first variant. */
export function addValueVariant(v: unknown, title: string, firstTitle = "Default"): ValueVariant[] {
  const list: Json[] = Array.isArray(v) ? (v as Json[]) : [{ title: firstTitle, value: v ?? "" }];
  const next = [...list, { title, value: "" }];
  return selectValueVariant(next, next.length - 1) as ValueVariant[];
}

/** Without variant `index`; one variant left becomes a plain value again. */
export function removeValueVariant(v: unknown, index: number): unknown {
  if (!Array.isArray(v)) return v;
  const list = (v as Json[]).filter((_, j) => j !== index);
  if (list.length === 0) return "";
  if (list.length === 1) return isObject(list[0]) ? list[0].value : list[0];
  const sel = list.findIndex((x) => isObject(x) && x.selected === true);
  return selectValueVariant(list, sel < 0 ? 0 : sel);
}

/** Renames variant `index`. */
export function renameValueVariant(v: unknown, index: number, title: string): unknown {
  if (!Array.isArray(v)) return v;
  return (v as Json[]).map((x, j) => (j === index && isObject(x) ? { ...x, title } : x));
}

/** A unique title for a new variant ("Variant 2", "Variant 3"...). */
export function nextVariantTitle(v: unknown, base: string): string {
  const taken = new Set(valueVariants(v)?.titles ?? []);
  for (let n = (valueVariants(v)?.titles.length ?? 1) + 1; ; n++) {
    const t = `${base} ${n}`;
    if (!taken.has(t)) return t;
  }
}

// ---- collection proxy (`config.proxy`, Bruno's shape) ----

export type ProxyMode = "inherit" | "on" | "off";

export interface ProxyForm {
  mode: ProxyMode;
  protocol: string;
  hostname: string;
  port: string;
  authOn: boolean;
  username: string;
  password: string;
  bypassProxy: string;
}

export const PROXY_PROTOCOLS = ["http", "https", "socks4", "socks5"] as const;

/** The form for `config.proxy` (missing: inherit, like Bruno). */
export function proxyForm(proxy: unknown): ProxyForm {
  const p: Json = isObject(proxy) ? proxy : {};
  const c: Json = isObject(p.config) ? p.config : {};
  const a: Json = isObject(c.auth) ? c.auth : {};
  const mode: ProxyMode = p.disabled === true ? "off" : p.inherit === false ? "on" : "inherit";
  const str = (x: unknown) => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");
  return {
    mode,
    protocol: str(c.protocol) || "http",
    hostname: str(c.hostname),
    port: str(c.port),
    authOn: a.disabled !== true,
    username: str(a.username),
    password: str(a.password),
    bypassProxy: str(c.bypassProxy),
  };
}

/**
 * `config.proxy` from the form, the way Bruno writes it (`inherit` and the whole `config`
 * block, `disabled` only when true); the port is a number (the schema's type) or left out.
 */
export function proxyFromForm(f: ProxyForm): Json {
  const port = Number(f.port.trim());
  const config: Json = { protocol: f.protocol || "http", hostname: f.hostname.trim() };
  if (f.port.trim() && Number.isInteger(port) && port > 0 && port < 65536) config.port = port;
  const auth: Json = { username: f.username, password: f.password };
  if (!f.authOn) auth.disabled = true;
  config.auth = auth;
  config.bypassProxy = f.bypassProxy;
  const out: Json = { inherit: f.mode !== "on", config };
  if (f.mode === "off") out.disabled = true;
  return out;
}

// ---- a request's own certificate check (`nexterm.json` `insecureTlsRequests`) ----

export type TlsChoice = "inherit" | "insecure" | "verify";

/** The choice of a stored value (an entry of `insecureTlsRequests`, an unsaved request's `insecureTls`). */
export function tlsChoiceOf(v: unknown): TlsChoice {
  return v === true ? "insecure" : v === false ? "verify" : "inherit";
}

/** The value a choice is stored as (undefined: inherit, no entry). */
export function insecureOfChoice(choice: TlsChoice): boolean | undefined {
  return choice === "inherit" ? undefined : choice === "insecure";
}

export function requestTlsChoice(map: unknown, path: string): TlsChoice {
  return tlsChoiceOf(isObject(map) ? map[path] : undefined);
}

/** The `insecureTlsRequests` map after choosing for `path` (undefined when it becomes empty). */
export function withRequestTls(map: unknown, path: string, choice: TlsChoice): Record<string, boolean> | undefined {
  const next: Record<string, boolean> = {};
  if (isObject(map)) for (const [k, v] of Object.entries(map)) if (typeof v === "boolean") next[k] = v;
  delete next[path];
  if (choice !== "inherit") next[path] = choice === "insecure";
  return Object.keys(next).length ? next : undefined;
}

// ---- history size (`settings.extra.apiHistoryLimit`) ----

export const HISTORY_DEFAULT_LIMIT = 500;
export const HISTORY_LIMIT_RANGE: [number, number] = [10, 100000];

/** The setting's value as the backend reads it (`history::limit_of`). */
export function historyLimit(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return HISTORY_DEFAULT_LIMIT;
  return Math.min(HISTORY_LIMIT_RANGE[1], Math.max(HISTORY_LIMIT_RANGE[0], Math.floor(v)));
}

// ---- secret variables from the credential manager ----

export const SECRET_REF_FIELDS = ["password", "passphrase", "username"] as const;
export type SecretRefField = (typeof SECRET_REF_FIELDS)[number];

/** The fields a credential can give (the ones it has a value for; the user name always). */
export function credentialFields(c: { username: string; hasPassword: boolean; hasPassphrase: boolean }): SecretRefField[] {
  const out: SecretRefField[] = [];
  if (c.hasPassword) out.push("password");
  if (c.hasPassphrase) out.push("passphrase");
  if (c.username) out.push("username");
  return out;
}
