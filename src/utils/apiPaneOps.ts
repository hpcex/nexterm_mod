// Pure helpers of the API pane's collection-level features: drafts handed to a new pane, browser
// forwards, history (filtering, HAR), the collection runner (results, tags) and collection
// export (reading a collection back into the exporters' shape).
import type { ApiDraft } from "../services/apiDrafts";
import type { ApiHistoryDetail, ApiHistoryEntry, ApiItemKind, ApiRunnerItem, ApiTreeNode } from "../types/api";
import type { CollectionData, HarEntryInput } from "./apiExport/types";
import type { ImportedItem } from "./apiImport/types";
import { isObject, setIn, type Json } from "./apiJson";
import { folderChain } from "./apiTree";
import { paramsFromUrl } from "./apiUrl";

// ---- drafts

/** The block of a request file that holds its URL. */
export function requestBlock(kind: ApiItemKind): "http" | "graphql" | "grpc" | "websocket" {
  return kind === "graphql" || kind === "grpc" || kind === "websocket" ? kind : "http";
}

/**
 * The new request file for a draft: `created` is the skeleton the backend wrote; a whole request
 * (`draft.item`) replaces it but keeps its name and order, a URL (and method) fills it in.
 */
export function draftRequestJson(created: Json, draft: ApiDraft, kind: ApiItemKind): Json {
  const info = isObject(created.info) ? created.info : {};
  if (draft.item && isObject(draft.item)) {
    const item = draft.item as Json;
    const itemInfo = isObject(item.info) ? item.info : {};
    return { ...item, info: { ...itemInfo, name: info.name ?? itemInfo.name, seq: info.seq ?? itemInfo.seq } };
  }
  const block = requestBlock(kind);
  let out: Json = created;
  const url = (draft.url ?? "").trim();
  if (url) {
    out = setIn(out, [block, "url"], url);
    if (block === "http") {
      const params = paramsFromUrl(url, []);
      if (params.length) out = setIn(out, [block, "params"], params);
    }
  }
  if (draft.method && (block === "http" || block === "graphql")) out = setIn(out, [block, "method"], draft.method.toUpperCase());
  return out;
}

// ---- forwards

/** The address to open in the browser: the URL with its origin replaced by the local port. */
export function forwardLocalUrl(url: string, localPort: number): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(url.trim());
  if (!m) return `http://127.0.0.1:${localPort}/`;
  const scheme = m[1].toLowerCase() === "https" || m[1].toLowerCase() === "wss" ? "https" : "http";
  const rest = m[3] || "/";
  return `${scheme}://127.0.0.1:${localPort}${rest.startsWith("/") ? rest : `/${rest}`}`;
}

// ---- history

/** Entries whose name, method, URL or status contains `query`. */
export function filterHistory(entries: ApiHistoryEntry[], query: string): ApiHistoryEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((e) => e.name.toLowerCase().includes(q) || e.url.toLowerCase().includes(q) || e.method.toLowerCase() === q || String(e.status ?? "").startsWith(q) || (e.error ?? "").toLowerCase().includes(q));
}

/** "今天" / "昨天" style day buckets need the date; this gives a stable key per local day. */
export function dayKey(time: number): string {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A history entry for the HAR exporter (null when the request itself was not recorded). */
export function historyToHar(d: ApiHistoryDetail): HarEntryInput | null {
  const req = d.summary.request;
  if (!req) return null;
  const s = d.summary;
  return {
    request: req,
    response:
      s.status !== undefined
        ? {
            status: s.status,
            statusText: s.statusText,
            headers: s.headers.map(([name, value]) => ({ name, value })),
            bodyBase64: d.body,
            timeMs: s.totalMs,
            startedAt: new Date(d.entry.time).toISOString(),
          }
        : undefined,
  };
}

/** Base64 to bytes (history bodies). */
export function base64Bytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- runner

/** Comma / space separated tags. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];
}

export interface RunnerStats {
  requests: number;
  passed: number;
  failed: number;
  skipped: number;
  tests: number;
  testsFailed: number;
  assertions: number;
  assertionsFailed: number;
  totalMs: number;
  avgMs: number;
}

export function runnerStats(items: ApiRunnerItem[]): RunnerStats {
  const skipped = items.filter((i) => i.skipped).length;
  const passed = items.filter((i) => i.passed && !i.skipped).length;
  const count = (pick: (i: ApiRunnerItem) => { passed: boolean }[] | undefined, failedOnly: boolean) =>
    items.reduce((n, i) => n + (pick(i) ?? []).filter((x) => !failedOnly || !x.passed).length, 0);
  const totalMs = items.reduce((n, i) => n + i.ms, 0);
  return {
    requests: items.length,
    passed,
    failed: items.length - passed - skipped,
    skipped,
    tests: count((i) => i.tests, false),
    testsFailed: count((i) => i.tests, true),
    assertions: count((i) => i.assertions, false),
    assertionsFailed: count((i) => i.assertions, true),
    totalMs,
    avgMs: items.length ? totalMs / items.length : 0,
  };
}

/** Items to show: all, only failures, or one iteration. */
export function filterRunnerItems(items: ApiRunnerItem[], only: "all" | "failed", iteration?: number): ApiRunnerItem[] {
  return items.filter((i) => (only === "all" || (!i.passed && !i.skipped)) && (iteration === undefined || i.iteration === iteration));
}

/** A runner item has details to unfold (error, checks, script errors, stream counts). */
export function runnerItemHasDetail(i: ApiRunnerItem): boolean {
  return Boolean(i.error || i.tests.length || i.assertions?.length || i.scriptErrors?.length || i.messages !== undefined);
}

/** The status column of a runner row: gRPC shows its status name (`0 OK`), others the number. */
export function runnerStatusText(i: ApiRunnerItem): string | undefined {
  if (i.status === undefined) return undefined;
  if (i.kind === "grpc") return `${i.status} ${(i.statusText ?? "").split(" ")[0]}`.trim();
  return String(i.status);
}

// ---- collection export

/** Every folder (path, name) of a tree, depth first. */
export function folderPaths(tree: ApiTreeNode): { path: string; name: string; depth: number }[] {
  const out: { path: string; name: string; depth: number }[] = [];
  const walk = (n: ApiTreeNode, depth: number) => {
    for (const c of n.children ?? []) {
      if (c.kind !== "folder") continue;
      out.push({ path: c.path, name: c.name, depth });
      walk(c, depth + 1);
    }
  };
  walk(tree, 0);
  return out;
}

/** Requests (http / graphql / grpc / websocket) under a tree node, counted. */
export function countRequests(n: ApiTreeNode): number {
  let k = 0;
  for (const c of n.children ?? []) k += c.kind === "folder" ? countRequests(c) : c.kind === "http" || c.kind === "graphql" || c.kind === "grpc" || c.kind === "websocket" ? 1 : 0;
  return k;
}

/**
 * The collection as the exporters take it: `read(path)` gives a file's JSON (null when it
 * does not exist). Files that cannot be read are skipped and named in `skipped`.
 */
export async function collectionData(
  name: string,
  tree: ApiTreeNode,
  environments: { name: string; path: string }[],
  read: (path: string) => Promise<Json | null>
): Promise<{ data: CollectionData; skipped: string[] }> {
  const skipped: string[] = [];
  const safeRead = async (path: string, optional = false) => {
    try {
      const doc = await read(path);
      if (!doc && !optional) skipped.push(path);
      return doc;
    } catch {
      if (!optional) skipped.push(path);
      return null;
    }
  };
  const items = async (n: ApiTreeNode): Promise<ImportedItem[]> => {
    const out: ImportedItem[] = [];
    for (const c of n.children ?? []) {
      if (c.kind === "folder") {
        const folder = await safeRead(`${c.path}/folder.yml`, true);
        out.push({ kind: "folder", name: c.name, folder: folder ?? undefined, items: await items(c) });
      } else if (c.kind === "http" || c.kind === "graphql" || c.kind === "grpc" || c.kind === "websocket") {
        const json = await safeRead(c.path);
        if (json) out.push({ kind: "request", name: c.name, json });
      }
    }
    return out;
  };
  const root = (await safeRead("opencollection.yml")) ?? {};
  // A folder exported on its own needs the defaults of every folder up to and including it.
  const ancestors: Json[] = [];
  for (const path of folderChain(`${tree.path}/folder.yml`)) {
    const folder = await safeRead(`${path}/folder.yml`, true);
    if (folder) ancestors.push(folder);
  }
  const envs: CollectionData["environments"] = [];
  for (const e of environments) {
    const json = await safeRead(e.path);
    if (json) envs.push({ name: e.name, json });
  }
  return { data: { name, root, items: await items(tree), environments: envs, ...(ancestors.length ? { ancestors } : {}) }, skipped };
}

/**
 * The requests the runner runs under `folder` ("" for all), in tree order: HTTP and GraphQL,
 * filtered by tags (a folder's tags apply to what is inside it), like `runner::requests_in`.
 */
export function runnableRequests(tree: ApiTreeNode, folder: string, include: string[] = [], exclude: string[] = []): ApiTreeNode[] {
  const out: ApiTreeNode[] = [];
  const prefix = folder.replace(/^\/+|\/+$/g, "");
  const walk = (n: ApiTreeNode, inherited: string[]) => {
    const tags = [...inherited, ...(n.tags ?? [])];
    for (const c of n.children ?? []) {
      if (c.kind === "folder") {
        walk(c, [...tags, ...(c.tags ?? [])]);
        continue;
      }
      if (c.kind !== "http" && c.kind !== "graphql" && c.kind !== "grpc" && c.kind !== "websocket") continue;
      if (prefix && !c.path.startsWith(`${prefix}/`)) continue;
      const all = [...tags, ...(c.tags ?? [])];
      if (include.length && !all.some((x) => include.includes(x))) continue;
      if (all.some((x) => exclude.includes(x))) continue;
      out.push(c);
    }
  };
  walk(tree, []);
  return out;
}

/** Name of a request made from a draft: its path ("/api/users"), else its host. */
export function draftName(draft: ApiDraft, fallback: string): string {
  if (draft.name?.trim()) return draft.name.trim();
  const url = (draft.url ?? "").trim();
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(url);
  if (!m) return fallback;
  const path = m[2].replace(/\/+$/, "");
  const name = path && path !== "/" ? path : m[1];
  return name.length > 60 ? `${name.slice(0, 57)}…` : name || fallback;
}
