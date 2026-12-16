// Response viewer logic of the API workbench: content sniffing, charsets, sizes, Set-Cookie,
// the timeline bar, hex rows and the JSON filter.

import type { ApiTimings } from "../types/api";

export function headerValue(headers: [string, string][] | { name: string; value: string }[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const h of headers ?? []) {
    const [k, v] = Array.isArray(h) ? h : [h.name, h.value];
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/** `charset=` of a Content-Type, lower case; undefined when absent. */
export function charsetOf(contentType: string | undefined): string | undefined {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? "");
  return m ? m[1].toLowerCase() : undefined;
}

export type BodyKind = "json" | "xml" | "html" | "image" | "text" | "binary" | "empty";

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 2048);
  if (!n) return false;
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 8 || (b > 13 && b < 32 && b !== 27)) control++;
  }
  return control / n > 0.1;
}

function firstChar(bytes: Uint8Array): string {
  let i = 0;
  // UTF-8 BOM
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  for (; i < Math.min(bytes.length, 512); i++) {
    const c = bytes[i];
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return String.fromCharCode(c);
  }
  return "";
}

/** The image type of a body from its magic bytes. */
export function sniffImage(head: Uint8Array): string | undefined {
  const at = (i: number, ...b: number[]) => b.every((x, j) => head[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}

/** How to show a body: by Content-Type, else by its first bytes. */
export function bodyKind(contentType: string | undefined, head: Uint8Array): BodyKind {
  if (!head.length) return "empty";
  const ct = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (/[/+]json$/.test(ct) || ct === "application/json") return "json";
  if (ct.startsWith("image/")) return "image";
  if (ct === "text/html" || ct === "application/xhtml+xml") return "html";
  if (/[/+]xml$/.test(ct)) return "xml";
  if (ct.startsWith("text/") || /javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv/.test(ct)) return "text";
  if (sniffImage(head)) return "image";
  if (looksBinary(head)) return "binary";
  const c = firstChar(head);
  if (c === "{" || c === "[") return "json";
  if (c === "<") {
    const start = new TextDecoder().decode(head.slice(0, 256)).trimStart().toLowerCase();
    return start.startsWith("<!doctype html") || start.startsWith("<html") ? "html" : "xml";
  }
  return "text";
}

/** Text of a body in its charset (UTF-8 when unknown or unsupported). */
export function decodeText(bytes: Uint8Array, charset: string | undefined): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset || "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(bytes);
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 2 : 1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/** CSS class suffix of a status code. */
export function statusClass(status: number | undefined): string {
  if (!status) return "none";
  if (status < 200) return "info";
  if (status < 300) return "ok";
  if (status < 400) return "redirect";
  if (status < 500) return "client";
  return "server";
}

export interface SetCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: string;
  maxAge?: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  partitioned: boolean;
}

/** A Set-Cookie header value. */
export function parseSetCookie(header: string): SetCookie | null {
  const parts = header.split(";");
  const first = parts.shift() ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const out: SetCookie = { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim(), secure: false, httpOnly: false, partitioned: false };
  for (const raw of parts) {
    const p = raw.trim();
    const i = p.indexOf("=");
    const key = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : p.slice(i + 1).trim();
    if (key === "domain") out.domain = val;
    else if (key === "path") out.path = val;
    else if (key === "expires") out.expires = val;
    else if (key === "max-age") out.maxAge = val;
    else if (key === "secure") out.secure = true;
    else if (key === "httponly") out.httpOnly = true;
    else if (key === "samesite") out.sameSite = val;
    else if (key === "partitioned") out.partitioned = true;
  }
  return out;
}

/** Every Set-Cookie of a response, parsed. */
export function responseCookies(headers: [string, string][]): SetCookie[] {
  return headers.filter(([k]) => k.toLowerCase() === "set-cookie").map(([, v]) => parseSetCookie(v)).filter((c): c is SetCookie => Boolean(c));
}

export type TimingPhase = "dns" | "connect" | "tls" | "send" | "wait" | "download";

export interface TimingBar {
  phase: TimingPhase;
  ms: number;
  /** Start and width in percent of `scale`. */
  left: number;
  width: number;
}

/** The phases of one exchange laid out one after another on a scale (its total by default). */
export function timingBars(t: ApiTimings, scale?: number): TimingBar[] {
  const phases: [TimingPhase, number | undefined][] = [
    ["dns", t.dnsMs],
    ["connect", t.connectMs],
    ["tls", t.tlsMs],
    ["send", t.sendMs],
    ["wait", t.waitMs],
    ["download", t.downloadMs],
  ];
  const sum = phases.reduce((s, [, ms]) => s + (ms && ms > 0 ? ms : 0), 0);
  const total = Math.max(scale ?? Math.max(t.totalMs, sum), 0.001);
  const out: TimingBar[] = [];
  let at = 0;
  for (const [phase, ms] of phases) {
    if (ms === undefined || ms < 0) continue;
    out.push({ phase, ms, left: (at / total) * 100, width: (ms / total) * 100 });
    at += ms;
  }
  return out;
}

export interface HexRow {
  offset: string;
  hex: string;
  ascii: string;
}

/** A hexdump: 16 bytes a row, offset in hex, printable ASCII on the right. */
export function hexRows(bytes: Uint8Array, base = 0, width = 16): HexRow[] {
  const rows: HexRow[] = [];
  for (let i = 0; i < bytes.length; i += width) {
    const chunk = bytes.subarray(i, i + width);
    const hex: string[] = [];
    let ascii = "";
    for (let j = 0; j < width; j++) {
      if (j < chunk.length) {
        hex.push(chunk[j].toString(16).padStart(2, "0"));
        ascii += chunk[j] >= 0x20 && chunk[j] < 0x7f ? String.fromCharCode(chunk[j]) : ".";
      } else hex.push("  ");
      if (j === 7) hex.push("");
    }
    rows.push({ offset: (base + i).toString(16).padStart(8, "0"), hex: hex.join(" "), ascii });
  }
  return rows;
}

type Step = { key: string } | { index: number } | { wildcard: true } | { deep: string };

function parseFilter(expr: string): Step[] {
  let s = expr.trim();
  if (s.startsWith("$")) s = s.slice(1);
  const steps: Step[] = [];
  let i = 0;
  const ident = () => {
    const m = /^[^.[\]\s]+/.exec(s.slice(i));
    if (!m) throw new Error(`syntax error at ${i}`);
    i += m[0].length;
    return m[0];
  };
  if (s && s[0] !== "." && s[0] !== "[") steps.push({ key: ident() });
  while (i < s.length) {
    if (s.startsWith("..", i)) {
      i += 2;
      steps.push({ deep: ident() });
    } else if (s[i] === ".") {
      i++;
      if (s[i] === "*") {
        i++;
        steps.push({ wildcard: true });
      } else steps.push({ key: ident() });
    } else if (s[i] === "[") {
      const end = s.indexOf("]", i);
      if (end < 0) throw new Error("missing ]");
      const inner = s.slice(i + 1, end).trim();
      i = end + 1;
      if (inner === "*") steps.push({ wildcard: true });
      else if (/^-?\d+$/.test(inner)) steps.push({ index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) steps.push({ key: inner.slice(1, -1) });
      else throw new Error(`bad index ${inner}`);
    } else throw new Error(`syntax error at ${i}`);
  }
  return steps;
}

function deepFind(v: unknown, key: string, out: unknown[]) {
  if (Array.isArray(v)) v.forEach((x) => deepFind(x, key, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === key) out.push(x);
      deepFind(x, key, out);
    }
  }
}

/**
 * A JSONPath-like filter: `$.items[0].id`, `items[*].name`, `$..id`, `['a b']`. A path with a
 * wildcard or `..` gives a list. Throws on bad syntax.
 */
export function jsonFilter(value: unknown, expr: string): unknown {
  const steps = parseFilter(expr);
  let cur: unknown[] = [value];
  let many = false;
  for (const step of steps) {
    const next: unknown[] = [];
    for (const v of cur) {
      if ("key" in step) {
        if (v && typeof v === "object" && !Array.isArray(v) && step.key in (v as object)) next.push((v as Record<string, unknown>)[step.key]);
        else if (Array.isArray(v) && /^\d+$/.test(step.key) && Number(step.key) < v.length) next.push(v[Number(step.key)]);
        else if (Array.isArray(v) && step.key === "length") next.push(v.length);
      } else if ("index" in step) {
        if (Array.isArray(v)) {
          const idx = step.index < 0 ? v.length + step.index : step.index;
          if (idx >= 0 && idx < v.length) next.push(v[idx]);
        }
      } else if ("wildcard" in step) {
        many = true;
        if (Array.isArray(v)) next.push(...v);
        else if (v && typeof v === "object") next.push(...Object.values(v));
      } else {
        many = true;
        deepFind(v, step.deep, next);
      }
    }
    cur = next;
  }
  return many ? cur : cur[0];
}
