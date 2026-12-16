// Plain-object helpers for editing OpenCollection JSON (API workbench, Issue #34). Files are read
// as JSON, edited as immutable objects and sent back whole (`api_write` merges them into the YAML;
// keys left out are deleted), so every edit goes through `setIn` and dirty checks compare values.

export type Json = Record<string, unknown>;
export type JsonPath = (string | number)[];

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** The value at `path`, or undefined. */
export function getIn(obj: unknown, path: JsonPath): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[k as never];
  }
  return cur;
}

/**
 * A copy of `obj` with `value` at `path` (objects created on the way). `undefined` deletes the
 * key, so it is not written to the file.
 */
export function setIn<T>(obj: T, path: JsonPath, value: unknown): T {
  if (!path.length) return value as T;
  const [head, ...rest] = path;
  if (typeof head === "number") {
    const arr = Array.isArray(obj) ? [...obj] : [];
    const next = setIn(arr[head], rest, value);
    if (next === undefined && !rest.length) arr.splice(head, 1);
    else arr[head] = next;
    return arr as T;
  }
  const base: Json = isObject(obj) ? { ...obj } : {};
  const next = setIn(base[head], rest, value);
  if (next === undefined) delete base[head];
  else base[head] = next;
  return base as T;
}

/** Sets a list, dropping the key when it is empty (Bruno leaves empty lists out). */
export function setList<T>(obj: T, path: JsonPath, list: unknown[] | undefined): T {
  return setIn(obj, path, list && list.length ? list : undefined);
}

/** JSON text with sorted keys and without `undefined`, for comparisons. */
export function stableStringify(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableStringify(x))).join(",")}]`;
  const keys = Object.keys(v as Json)
    .filter((k) => (v as Json)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Json)[k])}`).join(",")}}`;
}

/** Whether two documents hold the same values (key order does not matter). */
export function sameJson(a: unknown, b: unknown): boolean {
  return a === b || stableStringify(a) === stableStringify(b);
}

/** A string field (numbers and booleans as text, everything else empty). */
export function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/** A list field (anything else is empty). */
export function list<T = Json>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}
