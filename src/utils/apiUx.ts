// Pure helpers of the API pane's editing flow: requests that are not in the collection yet
// (new, unsaved tabs kept on this computer until the user saves them), the pane's keyboard
// shortcuts, and the request / response layout.
import type { ApiItemKind, ApiRequestProxy, ApiRequestSettings, ApiTreeNode } from "../types/api";
import { isObject, type Json } from "./apiJson";
import { parseRequestProxy } from "./apiProxy";
import { findNode, isInside, remapPath } from "./apiTree";
import { requestTabShortcut } from "./actions";

// ---- unsaved requests

/** Kinds of request the pane creates and edits. */
export type RequestKind = "http" | "graphql" | "grpc" | "websocket";

export function isEditableKind(kind: ApiItemKind): kind is RequestKind {
  return kind === "http" || kind === "graphql" || kind === "grpc" || kind === "websocket";
}

/**
 * A request that is not in the collection yet. Nothing is written into the collection until
 * the user saves it; meanwhile it lives in the tab and in this computer's local storage.
 */
export interface UnsavedDraft {
  id: string;
  kind: RequestKind;
  /** The folder it was created in (the save dialog's default). */
  parent: string;
  /** Its name until it is saved (the save dialog's default). */
  name: string;
  /**
   * `<parent>/<name>.yml`, a path that did not exist when the request was made: the backend
   * commands take it with the content as `item` (`run::item_context` reads only the folders).
   */
  path: string;
  /** The edited content (an OpenCollection request as JSON). */
  doc: Json;
  /** What it started as: unchanged, closing the tab asks nothing. */
  base: Json;
  /**
   * Its own proxy and certificate check. A saved request keeps them in `nexterm.json` by its
   * path; this one has none there yet, so they stay with the draft, go with every command
   * (`requestSettingsArg`) and are written there by its first save.
   */
  settings?: ApiRequestSettings;
  updatedAt: number;
}

/** Local storage: the drafts of each collection, by collection root. */
export type UnsavedStore = Record<string, Record<string, UnsavedDraft>>;

export const UNSAVED_KEY = "nexterm.api.unsaved";
/** One draft larger than this is kept in the tab only (not on disk). */
export const MAX_DRAFT_BYTES = 256 * 1024;
/** All drafts together. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_DRAFTS_PER_COLLECTION = 50;

/** The store key of a collection root (Windows paths: case and trailing separators do not matter). */
export function rootKey(root: string): string {
  return root.trim().replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
}

/** The skeleton of a new request, as the backend's `new_request` writes one. */
export function newRequestDoc(kind: RequestKind, name: string): Json {
  const info = { name, type: kind, seq: 1 };
  const httpSettings = { encodeUrl: true, timeout: 0, followRedirects: true, maxRedirects: 5, forwardAuthorizationHeader: true };
  switch (kind) {
    case "graphql":
      return { info, graphql: { method: "POST", url: "", auth: "inherit" }, settings: httpSettings };
    case "grpc":
      return { info, grpc: { url: "", method: "", methodType: "unary", auth: "inherit" } };
    case "websocket":
      return { info, websocket: { url: "", auth: "inherit" }, settings: { timeout: 0, keepAliveInterval: 0 } };
    default:
      return { info, http: { method: "GET", url: "", auth: "inherit" }, settings: httpSettings };
  }
}

/** Bruno's `sanitizeName` (the backend's `naming::sanitize_name`): the file name of a request name. */
export function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let out = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-");
  out = out.replace(/^[\s-]+/, "").replace(/[\s.]+$/, "");
  out = [...out].slice(0, 200).join("");
  if (!out) out = "untitled";
  const upper = out.toUpperCase();
  if (["CON", "PRN", "AUX", "NUL"].includes(upper) || /^(COM|LPT)\d$/.test(upper)) out += "_";
  return out;
}

const joinPath = (parent: string, file: string) => {
  const p = parent.replace(/^\/+|\/+$/g, "");
  return p ? `${p}/${file}` : file;
};

/**
 * The path an unsaved request goes by: `<parent>/<name>.yml`, made unique (" (2)" ...) among
 * `taken` (paths in the collection and of other drafts, compared without case).
 */
export function virtualRequestPath(parent: string, name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((p) => p.toLowerCase()));
  const stem = sanitizeFileName(name.trim() || "untitled");
  for (let n = 1; ; n++) {
    const path = joinPath(parent, `${n === 1 ? stem : `${stem} (${n})`}.yml`);
    if (!used.has(path.toLowerCase())) return path;
  }
}

/** A new draft: its content starts as the skeleton of its kind, or `doc` (a request handed over). */
export function makeDraft(id: string, kind: RequestKind, parent: string, name: string, taken: Iterable<string>, doc?: Json, now = Date.now()): UnsavedDraft {
  const base = newRequestDoc(kind, name);
  return { id, kind, parent, name, path: virtualRequestPath(parent, name, taken), doc: doc ?? base, base, updatedAt: now };
}

/** The draft's content differs from what it started as, or it has settings of its own. */
export function draftChanged(d: Pick<UnsavedDraft, "doc" | "base" | "settings">): boolean {
  return JSON.stringify(d.doc) !== JSON.stringify(d.base) || cleanRequestSettings(d.settings) !== undefined;
}

// ---- an unsaved request's own settings (proxy, certificate check)

/** Settings as stored (anything unexpected is dropped); undefined when it has none of its own (inherits both). */
export function cleanRequestSettings(v: unknown): ApiRequestSettings | undefined {
  if (!isObject(v as Json)) return undefined;
  const x = v as Record<string, unknown>;
  const out: ApiRequestSettings = {};
  const proxy = parseRequestProxy(x.proxy);
  if (proxy) out.proxy = proxy;
  if (typeof x.insecureTls === "boolean") out.insecureTls = x.insecureTls;
  return Object.keys(out).length ? out : undefined;
}

/** The draft with its proxy setting changed (null: inherit). */
export function withDraftProxy(d: UnsavedDraft, proxy: ApiRequestProxy | null): UnsavedDraft {
  return { ...d, settings: cleanRequestSettings({ ...d.settings, proxy: proxy ?? undefined }) };
}

/** The draft with its certificate check changed (undefined: as the collection). */
export function withDraftTls(d: UnsavedDraft, insecureTls: boolean | undefined): UnsavedDraft {
  return { ...d, settings: cleanRequestSettings({ ...d.settings, insecureTls }) };
}

/**
 * The `requestSettings` commands get with a request: an unsaved request's own, always (none of
 * its own is sent as `{}`, so its virtual path never picks up the `nexterm.json` entries of a
 * saved request at the same path); a saved request: undefined (the backend reads `nexterm.json`
 * by its path).
 */
export function requestSettingsArg(draft: Pick<UnsavedDraft, "settings"> | undefined | null): ApiRequestSettings | undefined {
  if (!draft) return undefined;
  return cleanRequestSettings(draft.settings) ?? {};
}

/** Reads the store (anything unexpected is dropped). */
export function parseUnsavedStore(text: string | null): UnsavedStore {
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (!isObject(v as Json)) return {};
    const out: UnsavedStore = {};
    for (const [root, drafts] of Object.entries(v as Record<string, unknown>)) {
      if (!drafts || typeof drafts !== "object") continue;
      const ok: Record<string, UnsavedDraft> = {};
      for (const [id, d] of Object.entries(drafts as Record<string, unknown>)) {
        const x = d as Partial<UnsavedDraft> | null;
        if (!x || typeof x.path !== "string" || typeof x.name !== "string" || !x.kind || !isEditableKind(x.kind) || !isObject(x.doc as Json)) continue;
        const settings = cleanRequestSettings(x.settings);
        ok[id] = {
          id,
          kind: x.kind,
          parent: typeof x.parent === "string" ? x.parent : "",
          name: x.name,
          path: x.path,
          doc: x.doc as Json,
          base: isObject(x.base as Json) ? (x.base as Json) : newRequestDoc(x.kind, x.name),
          ...(settings ? { settings } : {}),
          updatedAt: typeof x.updatedAt === "number" ? x.updatedAt : 0,
        };
      }
      if (Object.keys(ok).length) out[root] = ok;
    }
    return out;
  } catch {
    return {};
  }
}

/** A collection's drafts, oldest first. */
export function draftsOf(store: UnsavedStore, root: string): UnsavedDraft[] {
  return Object.values(store[rootKey(root)] ?? {}).sort((a, b) => a.updatedAt - b.updatedAt);
}

/**
 * Keeps a draft. When it would not fit (one draft too large, too many drafts, all drafts too
 * large together) the store stays as it was and `kept` is false: the draft then lives in its tab
 * only. Other drafts are never dropped to make room.
 */
export function putDraft(store: UnsavedStore, root: string, draft: UnsavedDraft): { store: UnsavedStore; kept: boolean } {
  const key = rootKey(root);
  const own = { ...(store[key] ?? {}) };
  const size = JSON.stringify(draft).length;
  const isNew = !own[draft.id];
  if (size > MAX_DRAFT_BYTES || (isNew && Object.keys(own).length >= MAX_DRAFTS_PER_COLLECTION)) return { store, kept: false };
  own[draft.id] = draft;
  const next = { ...store, [key]: own };
  if (JSON.stringify(next).length > MAX_TOTAL_BYTES) return { store, kept: false };
  return { store: next, kept: true };
}

export function removeDraft(store: UnsavedStore, root: string, id: string): UnsavedStore {
  const key = rootKey(root);
  if (!store[key]?.[id]) return store;
  const { [id]: _gone, ...rest } = store[key];
  void _gone;
  const next = { ...store };
  if (Object.keys(rest).length) next[key] = rest;
  else delete next[key];
  return next;
}

/** A saved tab list entry: requests on disk by path, unsaved ones by draft id. */
export type StoredTab = { kind: string; path?: string; draft?: string; [k: string]: unknown };

/**
 * The tabs to open again: saved ones whose request / folder is still there (`exists`), drafts
 * by id when the draft is kept, then the collection's other drafts (tabs list of another pane,
 * or lost) so none is left out of sight.
 */
export function restoreTabs<T extends StoredTab>(saved: T[], drafts: UnsavedDraft[], exists: (path: string) => boolean): (T | { kind: "draft"; draft: UnsavedDraft })[] {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const used = new Set<string>();
  const out: (T | { kind: "draft"; draft: UnsavedDraft })[] = [];
  for (const tab of saved) {
    if (tab.kind === "request" && tab.draft) {
      const d = byId.get(tab.draft);
      if (d && !used.has(d.id)) {
        used.add(d.id);
        out.push({ kind: "draft", draft: d });
      }
      continue;
    }
    if ((tab.kind === "request" || tab.kind === "folder") && !exists(String(tab.path ?? ""))) continue;
    out.push(tab);
  }
  for (const d of drafts) if (!used.has(d.id)) out.push({ kind: "draft", draft: d });
  return out;
}

/**
 * A request's name for the console, the terminal tab and the like: as the tree shows it, else
 * its content's `info.name` (an unsaved request is not in the tree), else its file name.
 */
export function requestDisplayName(tree: ApiTreeNode | null | undefined, path: string, item?: Json | null): string {
  const node = tree ? findNode(tree, path) : null;
  if (node?.name) return node.name;
  const info = item && isObject(item.info) ? item.info : null;
  const own = typeof info?.name === "string" ? info.name.trim() : "";
  return own || path.split("/").pop()?.replace(/\.yml$/, "") || path;
}

/** Pick the nearest remaining tab on the right, falling back to the last one on the left. */
export function activeAfterClose(tabs: readonly { id: string }[], active: string, closing: ReadonlySet<string>): string {
  if (!closing.has(active)) return active;
  const index = tabs.findIndex((tab) => tab.id === active);
  for (let i = index + 1; i < tabs.length; i++) if (!closing.has(tabs[i].id)) return tabs[i].id;
  for (let i = index - 1; i >= 0; i--) if (!closing.has(tabs[i].id)) return tabs[i].id;
  return "";
}

// ---- recently closed requests (one stack per open pane, never persisted)

type ClosedRequest = { path: string; index: number; draft?: UnsavedDraft };

export class ClosedRequests {
  private entries: ClosedRequest[] = [];

  get empty() {
    return !this.entries.length;
  }

  remember(path: string, index: number, draft?: UnsavedDraft) {
    if (draft && JSON.stringify(draft).length > MAX_DRAFT_BYTES) return;
    if (!draft) this.entries = this.entries.filter((x) => x.draft || x.path !== path);
    this.entries.push({ path, index, draft });
    if (this.entries.length > 50) this.entries.shift();
  }

  /** Skip requests already reopened from the tree, or no longer available on disk. */
  take(tree: ApiTreeNode, open: ReadonlySet<string>) {
    while (this.entries.length) {
      const entry = this.entries.pop()!;
      if (entry.draft) return { index: entry.index, draft: entry.draft };
      if (open.has(entry.path)) continue;
      const node = findNode(tree, entry.path);
      if (node && isEditableKind(node.kind)) return { index: entry.index, node };
    }
    return null;
  }

  move(from: string, to: string) {
    for (const entry of this.entries) {
      if (entry.draft) entry.draft = { ...entry.draft, parent: remapPath(entry.draft.parent, from, to) };
      else entry.path = remapPath(entry.path, from, to);
    }
  }

  remove(path: string) {
    this.entries = this.entries.filter((x) => x.draft || !isInside(x.path, path));
  }
}

/** Tool tabs stay open. Only a separate press with no requests left closes the session. */
export function requestIdsToClose(tabs: readonly { kind: string; id: string }[]) {
  return tabs.filter((tab) => tab.kind === "request").map((tab) => tab.id);
}

// ---- keyboard shortcuts

export type PaneShortcut = "send" | "save" | "saveAs" | NonNullable<ReturnType<typeof requestTabShortcut>>;

export function shortcutOf(e: Parameters<typeof requestTabShortcut>[0]): PaneShortcut | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  if (e.key === "Enter") return e.shiftKey ? null : "send";
  const tabAction = requestTabShortcut(e);
  if (tabAction) return tabAction;
  if (e.key.toLowerCase() === "s") return e.shiftKey ? "saveAs" : "save";
  return null;
}

// ---- layout

export type ApiLayout = "vertical" | "horizontal";

/** Below this width (px) request and response are stacked whatever the preference. */
export const SIDE_BY_SIDE_MIN = 720;

/** The saved preference: side by side unless the user chose stacked. */
export function layoutPref(stored: string | null): ApiLayout {
  return stored === "vertical" ? "vertical" : "horizontal";
}

/** The layout shown: side by side needs room for two columns. */
export function effectiveLayout(pref: ApiLayout, width: number): ApiLayout {
  return pref === "horizontal" && width > 0 && width < SIDE_BY_SIDE_MIN ? "vertical" : pref;
}

/** Minimum sizes (px) of the request and response sides. */
export const SPLIT_MIN = { horizontal: [300, 260], vertical: [90, 70] } as const;

/**
 * The splitter at `fraction` (0..1) of a box `size` px long, kept so that the first side gets at
 * least `minA` px and the second `minB` (when the box is too small for both, the middle).
 */
export function clampSplit(fraction: number, size: number, minA: number, minB: number): number {
  if (!Number.isFinite(fraction)) return 0.5;
  if (!(size > 0)) return Math.min(0.85, Math.max(0.15, fraction));
  const lo = minA / size;
  const hi = 1 - minB / size;
  if (lo > hi) return Math.min(0.85, Math.max(0.15, minA / (minA + minB)));
  return Math.min(hi, Math.max(lo, fraction));
}

/** Split ratios kept per layout (`nexterm.api.split`). */
export function parseSplits(text: string | null): Record<ApiLayout, number> {
  const out: Record<ApiLayout, number> = { horizontal: 0.5, vertical: 0.5 };
  try {
    const v = JSON.parse(text ?? "null") as Record<string, unknown> | null;
    for (const k of ["horizontal", "vertical"] as const) {
      const n = v?.[k];
      if (typeof n === "number" && n > 0.05 && n < 0.95) out[k] = n;
    }
  } catch {
    /* defaults */
  }
  return out;
}
