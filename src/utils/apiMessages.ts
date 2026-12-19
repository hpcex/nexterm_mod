// What the WebSocket and gRPC editors of the API workbench share: saved messages ("variants",
// the selected one is in the composer), binary payloads typed as Base64 or hex, and the message
// log of a connection / call (bounded, newest kept).

export type MessageType = "text" | "json" | "xml" | "binary";

export const MESSAGE_TYPES: readonly MessageType[] = ["text", "json", "xml", "binary"];

/** A saved message, the same for both protocols (each maps it to its own file shape). */
export interface MessageVariant {
  /** Empty for the single untitled message (written in the file's short form). */
  title: string;
  selected: boolean;
  type: MessageType;
  /** The text as typed (`{{vars}}` left in); Base64 for binary. */
  data: string;
}

export function asMessageType(v: unknown, fallback: MessageType = "text"): MessageType {
  return typeof v === "string" && (MESSAGE_TYPES as readonly string[]).includes(v) ? (v as MessageType) : fallback;
}

/** Index of the message in the composer (the first when none is marked). */
export function selectedIndex(variants: MessageVariant[]): number {
  const i = variants.findIndex((v) => v.selected);
  return i >= 0 ? i : 0;
}

export function selectedMessage(variants: MessageVariant[]): MessageVariant | undefined {
  return variants[selectedIndex(variants)];
}

export function selectMessage(variants: MessageVariant[], index: number): MessageVariant[] {
  return variants.map((v, i) => ({ ...v, selected: i === index }));
}

/**
 * Edits the message in the composer. Without saved messages the first edit creates one, so an
 * untouched request keeps its file as it was.
 */
export function updateSelected(variants: MessageVariant[], patch: Partial<Omit<MessageVariant, "selected">>, defaultType: MessageType): MessageVariant[] {
  if (!variants.length) return [{ title: "", selected: true, type: defaultType, data: "", ...patch }];
  const i = selectedIndex(variants);
  return variants.map((v, j) => (j === i ? { ...v, ...patch } : v));
}

/**
 * Saves the composer's text as a new message and selects it. `titleOf(n)` names the n-th message;
 * an untitled first message gets a name too, so the list reads well.
 */
export function addMessage(variants: MessageVariant[], titleOf: (n: number) => string, defaultType: MessageType): MessageVariant[] {
  const current = selectedMessage(variants);
  const base = variants.length ? variants.map((v, i) => ({ ...v, selected: false, title: v.title || titleOf(i + 1) })) : [{ title: titleOf(1), selected: false, type: defaultType, data: "" }];
  return [...base, { title: titleOf(base.length + 1), selected: true, type: current?.type ?? defaultType, data: current?.data ?? "" }];
}

/** Removes a message; the one before it (or the new first) becomes selected when it was. */
export function removeMessage(variants: MessageVariant[], index: number): MessageVariant[] {
  const wasSelected = selectedIndex(variants) === index;
  const rest = variants.filter((_, i) => i !== index);
  if (!rest.length) return rest;
  if (!wasSelected && rest.some((v) => v.selected)) return rest;
  return selectMessage(rest, Math.max(0, Math.min(index - 1, rest.length - 1)));
}

export function renameMessage(variants: MessageVariant[], index: number, title: string): MessageVariant[] {
  const t = title.trim();
  if (!t) return variants;
  return variants.map((v, i) => (i === index ? { ...v, title: t } : v));
}

// ---- binary payloads ------------------------------------------------------------------------

export type BinaryFormat = "base64" | "hex";

export type BinaryResult = { ok: true; base64: string; size: number } | { ok: false; error: "base64" | "hexOdd" | "hexChar" };

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

/** Bytes of Base64 text (standard or URL-safe, padding optional, whitespace ignored); null when it is not Base64. */
export function base64ToBytes(text: string): Uint8Array | null {
  let s = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  s = s.replace(/=+$/, "");
  if (s.length % 4 === 1) return null;
  s += "=".repeat((4 - (s.length % 4)) % 4);
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function bytesToHex(bytes: Uint8Array, sep = " "): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) parts.push(bytes[i].toString(16).padStart(2, "0"));
  return parts.join(sep);
}

/**
 * Bytes of hex text: whitespace, `:` `,` `-` separators and `0x` prefixes are ignored
 * (`de ad`, `de:ad`, `0xde 0xad`, `DEAD`).
 */
export function hexToBytes(text: string): { ok: true; bytes: Uint8Array } | { ok: false; error: "hexOdd" | "hexChar" } {
  const s = text.replace(/0x/gi, "").replace(/[\s:,-]+/g, "");
  if (!/^[0-9a-fA-F]*$/.test(s)) return { ok: false, error: "hexChar" };
  if (s.length % 2) return { ok: false, error: "hexOdd" };
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return { ok: true, bytes: out };
}

/** Typed binary input -> the Base64 the backend takes. */
export function binaryToBase64(text: string, format: BinaryFormat): BinaryResult {
  if (format === "hex") {
    const r = hexToBytes(text);
    return r.ok ? { ok: true, base64: bytesToBase64(r.bytes), size: r.bytes.length } : r;
  }
  const bytes = base64ToBytes(text);
  return bytes ? { ok: true, base64: bytesToBase64(bytes), size: bytes.length } : { ok: false, error: "base64" };
}

/** Hex text of saved Base64 (for the hex input); null when the Base64 is broken. */
export function base64ToHexText(base64: string): string | null {
  const bytes = base64ToBytes(base64);
  return bytes ? bytesToHex(bytes) : null;
}

/** Bytes as UTF-8 text; null when they are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The text of a message switched to another type: between text and binary the bytes stay the
 * same (UTF-8 <-> Base64); binary that is not UTF-8 stays as Base64 text.
 */
export function convertMessageData(v: Pick<MessageVariant, "type" | "data">, type: MessageType): string {
  if (v.type === type) return v.data;
  if (type === "binary") return v.data ? bytesToBase64(new TextEncoder().encode(v.data)) : "";
  if (v.type === "binary") {
    const bytes = base64ToBytes(v.data);
    return (bytes && decodeUtf8(bytes)) ?? v.data;
  }
  return v.data;
}

/** UTF-8 size of text, as it goes on the wire (before `{{vars}}` are filled in). */
export function utf8Size(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Why JSON text does not parse; null when it does or when it has `{{vars}}` (filled in later). */
export function jsonProblem(text: string): string | null {
  if (!text.trim() || text.includes("{{")) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function looksLikeJson(text: string): boolean {
  const s = text.trim();
  return (s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"));
}

export function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  if (!looksLikeJson(text)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

// ---- message log ------------------------------------------------------------------------------

/** Entries kept per log; older ones are dropped (and counted). */
export const MAX_LOG = 2000;

export type LogKind = "sent" | "received" | "ping" | "pong" | "open" | "closed" | "error" | "headers" | "trailers" | "info";

export interface LogEntry {
  id: number;
  /** Unix milliseconds. */
  at: number;
  kind: LogKind;
  /** Message payloads: binary ones have Base64 in `text`. */
  format?: "text" | "binary";
  /** The payload, or a one-line description of the event. */
  text: string;
  /** Bytes on the wire (messages). */
  size?: number;
  /** An already decoded value (gRPC messages, status details). */
  json?: unknown;
  /** Headers / metadata of the event. */
  pairs?: [string, string][];
  /** gRPC status of trailers. */
  status?: { code: number; name: string; message: string; details?: unknown };
  /** Ping / pong frames: from the server (else sent by us). */
  incoming?: boolean;
  /** Server-sent event name / GraphQL message type. */
  name?: string;
  /** Server-sent event id. */
  eventId?: string;
  /** A line about the stream rather than a message (shown localized, `api.view.marker.<key>`). */
  marker?: LogMarker;
}

/**
 * `skipped`: messages left out while the view was behind (`count`); `reconnect`: an event stream
 * connected again (`attempt`, `lastId`); `complete`: a subscription ended.
 */
export interface LogMarker {
  key: "skipped" | "reconnect" | "complete";
  count?: number;
  attempt?: number;
  lastId?: string;
}

/** UTF-8 length of a string (without encoding it). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Distinct entry names (server-sent event names ...), in order of first appearance. */
export function entryNames(entries: LogEntry[]): string[] {
  const seen = new Set<string>();
  for (const e of entries) if (e.name) seen.add(e.name);
  return [...seen];
}

export interface LogState {
  /** Oldest first. */
  entries: LogEntry[];
  /** Entries dropped to stay within the limit. */
  dropped: number;
  /** Messages sent / received since the log was cleared (dropped ones included). */
  sent: number;
  received: number;
}

export const EMPTY_LOG: LogState = { entries: [], dropped: 0, sent: 0, received: 0 };

let logSeq = 0;

/** A log entry with a fresh id (`at` defaults to now). */
export function logEntry(e: Omit<LogEntry, "id" | "at"> & { at?: number }): LogEntry {
  return { ...e, id: ++logSeq, at: e.at ?? Date.now() };
}

/** `add` appended, the oldest dropped beyond `max` (still counted). */
export function appendLog(log: LogState, add: LogEntry[], max = MAX_LOG): LogState {
  if (!add.length) return log;
  let sent = log.sent;
  let received = log.received;
  for (const e of add) {
    if (e.kind === "sent") sent++;
    else if (e.kind === "received") received++;
  }
  const all = log.entries.concat(add);
  const over = Math.max(0, all.length - max);
  return { entries: over ? all.slice(over) : all, dropped: log.dropped + over, sent, received };
}

export type LogFilter = "all" | "sent" | "received";

/** Which way an entry went: out (sent by us), in (from the server) or a connection event. */
export function entryDirection(e: LogEntry): "out" | "in" | "event" {
  switch (e.kind) {
    case "sent":
      return "out";
    case "received":
    case "headers":
    case "trailers":
      return "in";
    case "ping":
    case "pong":
      return e.incoming ? "in" : "out";
    default:
      return "event";
  }
}

/** Entries matching the direction, text and name filter (`name` "" for all), newest first. Markers always show. */
export function filterLog(entries: LogEntry[], query: string, dir: LogFilter, name = ""): LogEntry[] {
  const q = query.trim().toLowerCase();
  const out: LogEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e.marker) {
      if (dir === "sent" && entryDirection(e) !== "out") continue;
      if (dir === "received" && entryDirection(e) !== "in") continue;
      if (name && e.name !== name) continue;
      if (
        q &&
        !e.text.toLowerCase().includes(q) &&
        !(e.name ?? "").toLowerCase().includes(q) &&
        !(e.eventId ?? "").toLowerCase().includes(q) &&
        !(e.pairs ?? []).some(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q))
      )
        continue;
    }
    out.push(e);
  }
  return out;
}

/** How many of `entries` came after the last of `seen` (the entries a paused view does not show yet). */
export function newerThan(entries: LogEntry[], seen: LogEntry[]): number {
  const last = seen.length ? seen[seen.length - 1].id : 0;
  let n = 0;
  for (let i = entries.length - 1; i >= 0 && entries[i].id > last; i--) if (!entries[i].marker) n++;
  return n;
}

/** `HH:MM:SS.mmm` in local time. */
export function formatClock(at: number): string {
  const d = new Date(at);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** The text copied for an entry: JSON pretty-printed, headers one per line. */
export function entryCopyText(e: LogEntry): string {
  if (e.json !== undefined && e.kind !== "trailers") return JSON.stringify(e.json, null, 2);
  if (e.status) {
    const lines = [`${e.status.code} ${e.status.name}${e.status.message ? `: ${e.status.message}` : ""}`];
    if (e.status.details !== undefined) lines.push(JSON.stringify(e.status.details, null, 2));
    for (const [k, v] of e.pairs ?? []) lines.push(`${k}: ${v}`);
    return lines.join("\n");
  }
  if (e.pairs?.length) return [e.text, ...e.pairs.map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join("\n");
  if (e.format !== "binary") {
    const p = parseJsonText(e.text);
    if (p.ok) return JSON.stringify(p.value, null, 2);
  }
  return e.text;
}

const ARROWS = { out: "↑", in: "↓", event: "•" } as const;

/** The whole log as text (oldest first), one entry a line; `markerText` words marker lines. */
export function logToText(entries: LogEntry[], label: (kind: LogKind) => string, markerText?: (m: LogMarker) => string): string {
  return entries
    .map((e) => {
      if (e.marker) return `${formatClock(e.at)} -- ${markerText ? markerText(e.marker) : e.marker.key} --`;
      const body = e.status ? `${e.status.code} ${e.status.name}${e.status.message ? ` ${e.status.message}` : ""}` : e.text;
      const extra = e.pairs?.length ? ` ${e.pairs.map(([k, v]) => `${k}=${v}`).join(", ")}` : "";
      const name = e.name ? ` ${e.name}${e.eventId !== undefined ? `#${e.eventId}` : ""}` : "";
      return `${formatClock(e.at)} ${e.kind === "error" ? "!" : ARROWS[entryDirection(e)]} [${label(e.kind)}${name}] ${body}${extra}`.trimEnd();
    })
    .join("\n");
}

/**
 * The log as JSON Lines (oldest first), one object an entry: ISO time, kind, direction, and the
 * payload (`text`, or `base64` for binary; `json` when decoded), size, name / id, headers, status.
 */
export function logToJsonLines(entries: LogEntry[]): string {
  return entries
    .map((e) => {
      const o: Record<string, unknown> = { time: new Date(e.at).toISOString(), kind: e.kind, direction: entryDirection(e) };
      if (e.marker) o.marker = e.marker;
      if (e.name) o.name = e.name;
      if (e.eventId !== undefined) o.id = e.eventId;
      if (e.size !== undefined) o.size = e.size;
      if (e.format === "binary") o.base64 = e.text;
      else if (e.text) o.text = e.text;
      if (e.json !== undefined) o.json = e.json;
      if (e.pairs?.length) o.headers = e.pairs;
      if (e.status) o.status = e.status;
      return JSON.stringify(o);
    })
    .join("\n");
}

/** A one-line preview of a payload. */
export function previewText(text: string, max = 300): string {
  const s = text.length > max * 2 ? text.slice(0, max * 2) : text;
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
