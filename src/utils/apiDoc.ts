// Pieces of OpenCollection request / folder / collection files the editors map to tables:
// scripts by phase, post-response variables (`runtime.actions` set-variable), typed variable
// values and saved examples.

import { isObject, list, str, type Json } from "./apiJson";
import type { KvRow } from "./apiKv";
import type { ApiRequestView, ApiRunSummary } from "../types/api";

export const SCRIPT_PHASES = ["before-request", "after-response", "tests"] as const;

/** `scripts` with the code of `type` replaced (empty code removes the entry), in Bruno's order. */
export function withScript(scripts: Json[], type: string, code: string): Json[] {
  const i = scripts.findIndex((s) => s.type === type);
  if (!code.trim()) return i < 0 ? scripts : scripts.filter((_, j) => j !== i);
  if (i >= 0) return scripts.map((s, j) => (j === i ? { ...s, code } : s));
  const order = (t: unknown) => {
    const n = SCRIPT_PHASES.indexOf(t as (typeof SCRIPT_PHASES)[number]);
    return n < 0 ? SCRIPT_PHASES.length : n;
  };
  return [...scripts, { type, code }].sort((a, b) => order(a.type) - order(b.type));
}

/** A post-response variable row: `value` is the expression, `index` the action it came from. */
export interface ActionRow extends KvRow {
  index?: number;
}

/** The set-variable actions as rows (other actions stay untouched in the file). */
export function actionRows(actions: unknown): ActionRow[] {
  return list(actions)
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => str(a.type) === "set-variable")
    .map(({ a, index }) => {
      const row: ActionRow = { name: str((a.variable as Json | undefined)?.name), value: str((a.selector as Json | undefined)?.expression), index };
      if (a.disabled === true) row.disabled = true;
      return row;
    });
}

/** The actions list after editing the rows. New rows become Bruno's set-variable action. */
export function actionsFromRows(actions: unknown, rows: ActionRow[]): Json[] {
  const old = list(actions);
  const others = old.filter((a) => str(a.type) !== "set-variable");
  const edited = rows.map((r) => {
    const prev = r.index !== undefined ? old[r.index] : undefined;
    const base: Json = prev ?? { type: "set-variable", phase: "after-response", selector: { expression: "", method: "jsonq" }, variable: { name: "", scope: "runtime" } };
    const next: Json = {
      ...base,
      selector: { ...(isObject(base.selector) ? base.selector : { method: "jsonq" }), expression: r.value },
      variable: { ...(isObject(base.variable) ? base.variable : { scope: "runtime" }), name: r.name },
    };
    if (r.disabled) next.disabled = true;
    else delete next.disabled;
    return next;
  });
  return [...edited, ...others];
}

export const VALUE_TYPES = ["string", "number", "boolean", "null", "object"] as const;

/** How a variable value is edited: its text, its type, and whether it is a list of variants. */
export function typedValue(v: unknown): { text: string; type: string; variants: boolean } {
  if (Array.isArray(v)) {
    const chosen = (v as Json[]).find((x) => x?.selected === true) ?? (v as Json[])[0];
    const inner = typedValue(chosen?.value);
    return { ...inner, variants: true };
  }
  if (isObject(v) && "type" in v && "data" in v) return { text: str(v.data), type: str(v.type) || "string", variants: false };
  if (v === undefined || v === null) return { text: "", type: "string", variants: false };
  if (typeof v === "string") return { text: v, type: "string", variants: false };
  return { text: typeof v === "object" ? JSON.stringify(v) : String(v), type: typeof v === "object" ? "object" : typeof v, variants: false };
}

/** A variable value after editing its text / type (plain strings stay plain strings). */
export function withTypedValue(old: unknown, text: string, type: string): unknown {
  if (Array.isArray(old)) {
    const variants = old as Json[];
    let i = variants.findIndex((x) => x?.selected === true);
    if (i < 0) i = 0;
    return variants.map((x, j) => (j === i ? { ...x, value: withTypedValue(x.value, text, type) } : x));
  }
  if (type === "string" && !(isObject(old) && "type" in old)) return text;
  return { type, data: text };
}

/** An example (`examples[]`) from a response: what was sent and what came back. */
export function makeExample(name: string, item: Json, sent: ApiRequestView | undefined, summary: ApiRunSummary, bodyText: string, bodyType: string): Json {
  const http = isObject(item.http) ? item.http : {};
  const request: Json = {
    url: sent?.url ?? str(http.url),
    method: sent?.method ?? (str(http.method) || "GET"),
  };
  if (Array.isArray(http.headers) && http.headers.length) request.headers = http.headers;
  if (Array.isArray(http.params) && http.params.length) request.params = http.params;
  if (isObject(http.body)) request.body = http.body;
  const response: Json = {
    status: summary.status,
    statusText: summary.statusText,
    headers: summary.headers.map(([n, v]) => ({ name: n, value: v })),
    body: { type: bodyType, data: bodyText },
  };
  return { name, request, response };
}
