// Request bodies of HTTP requests in OpenCollection form: `{ type, data }`, or a list of variants
// `[{ title, selected?, body }]` of which the selected one (else the first) is sent.

import { isObject, str, type Json } from "./apiJson";

export const BODY_MODES = ["none", "json", "xml", "text", "sparql", "form-urlencoded", "multipart-form", "file"] as const;
export type BodyMode = (typeof BODY_MODES)[number];

export const RAW_MODES: BodyMode[] = ["json", "xml", "text", "sparql"];

export interface BodyVariant extends Json {
  title: string;
  selected?: boolean;
  body: Json;
}

/** The variants of a body, or null for a single body. */
export function bodyVariants(body: unknown): BodyVariant[] | null {
  return Array.isArray(body) ? (body as BodyVariant[]) : null;
}

/** Index of the variant that is sent. */
export function selectedVariant(variants: BodyVariant[]): number {
  const i = variants.findIndex((v) => v?.selected === true);
  return i >= 0 ? i : 0;
}

/** The body being edited / sent (the selected variant's). */
export function activeBody(body: unknown): Json | undefined {
  const variants = bodyVariants(body);
  if (variants) {
    const b = variants[selectedVariant(variants)]?.body;
    return isObject(b) ? b : undefined;
  }
  return isObject(body) ? body : undefined;
}

/** `body` with its active body replaced (inside the selected variant when there are variants). */
export function withActiveBody(body: unknown, active: Json | undefined): unknown {
  const variants = bodyVariants(body);
  if (!variants) return active;
  const i = selectedVariant(variants);
  return variants.map((v, j) => (j === i ? { ...v, body: active ?? { type: "text", data: "" } } : v));
}

export function bodyMode(active: Json | undefined): BodyMode {
  const t = str(active?.type);
  return (BODY_MODES as readonly string[]).includes(t) ? (t as BodyMode) : "none";
}

/**
 * Switches the active body to `mode`. What the old mode held goes into `stash` (kept by the editor
 * for the session) and comes back when switching to it again; raw text carries over between the
 * raw modes, form rows between the two form modes.
 */
export function switchBodyMode(active: Json | undefined, mode: BodyMode, stash: Partial<Record<BodyMode, Json>>): { body: Json | undefined; stash: Partial<Record<BodyMode, Json>> } {
  const from = bodyMode(active);
  const nextStash = { ...stash };
  if (active && from !== "none") nextStash[from] = active;
  if (mode === "none") return { body: undefined, stash: nextStash };
  if (nextStash[mode]) return { body: nextStash[mode], stash: nextStash };
  if (RAW_MODES.includes(mode)) {
    const text = RAW_MODES.includes(from) ? str(active?.data) : "";
    return { body: { type: mode, data: text }, stash: nextStash };
  }
  if (mode === "form-urlencoded" || mode === "multipart-form") {
    const rows = (from === "form-urlencoded" || from === "multipart-form") && Array.isArray(active?.data) ? (active!.data as Json[]) : [];
    const data =
      mode === "multipart-form"
        ? rows.map((r) => ({ ...r, type: str(r.type) || "text", value: r.value ?? "" }))
        : rows.filter((r) => str(r.type) !== "file").map(({ type: _t, contentType: _c, ...r }) => (void _t, void _c, { ...r, value: str(r.value) }));
    return { body: { type: mode, data }, stash: nextStash };
  }
  return { body: { type: "file", data: [] }, stash: nextStash };
}

/** Adds a variant: the first one turns the single body into a list. */
export function addVariant(body: unknown, title: string): BodyVariant[] {
  const variants = bodyVariants(body);
  if (!variants) {
    const first = activeBody(body) ?? { type: "json", data: "" };
    return [
      { title: "Default", selected: false, body: first },
      { title, selected: true, body: { ...first } },
    ];
  }
  return [...variants.map((v) => ({ ...v, selected: false })), { title, selected: true, body: { ...(activeBody(body) ?? { type: "json", data: "" }) } }];
}

export function selectVariant(variants: BodyVariant[], index: number): BodyVariant[] {
  return variants.map((v, i) => ({ ...v, selected: i === index }));
}

/** Removes a variant; the last one left becomes the single body again. */
export function removeVariant(variants: BodyVariant[], index: number): unknown {
  const rest = variants.filter((_, i) => i !== index);
  if (rest.length <= 1) return rest[0]?.body;
  return rest.some((v) => v.selected) ? rest : selectVariant(rest, 0);
}

/**
 * A file path as stored in the collection: relative (with `/`) when inside the collection's root,
 * else absolute as picked.
 */
export function collectionRelative(root: string, file: string): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root);
  const f = norm(file);
  if (r && f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return f.slice(r.length + 1);
  return file;
}

/** An absolute path for a path stored in the collection. */
export function collectionAbsolute(root: string, file: string): string {
  if (/^([a-z]:[\\/]|[\\/]{2}|\/)/i.test(file)) return file;
  return `${root.replace(/[\\/]+$/, "")}\\${file.replace(/\//g, "\\")}`;
}

/** The Content-Type a body mode is sent with when the request sets none (shown as a hint). */
export function defaultContentType(mode: BodyMode): string {
  switch (mode) {
    case "json":
      return "application/json";
    case "xml":
      return "application/xml";
    case "text":
      return "text/plain";
    case "sparql":
      return "application/sparql-query";
    case "form-urlencoded":
      return "application/x-www-form-urlencoded";
    case "multipart-form":
      return "multipart/form-data";
    default:
      return "";
  }
}

/** Pretty-prints JSON text; the text unchanged when it does not parse (it may hold `{{vars}}`). */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
