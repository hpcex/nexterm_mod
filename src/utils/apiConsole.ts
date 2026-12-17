// The console of an API pane (the bar at its bottom): the raw log of every request the pane sent
// (request line and headers, status and headers, timings, errors, the start of the bodies) and
// the `console.*` output of the scripts, newest last. Kept in memory per pane, capped. Pure, plus a
// tiny store for `useSyncExternalStore`; the view is `components/api/ApiConsole.tsx`.
import type { ApiExchange, ApiLogEntry, ApiRequestView, ApiRunSummary, ApiWsConnectInfo } from "../types/api";
import { formatBytes, formatMs } from "./apiResponse";

export const CONSOLE_CAP = 1000;
/** Characters of a body kept in an entry. */
export const CONSOLE_BODY_CHARS = 4096;

export type ConsoleLevel = ApiLogEntry["level"];
export type ConsoleSource = "network" | "script";

export interface ConsoleEntry {
  id: number;
  /** Unix milliseconds. */
  at: number;
  source: ConsoleSource;
  level: ConsoleLevel;
  /** One line: `GET https://… 200 OK · 120 ms`, or the script's text. */
  title: string;
  /** The request it belongs to (its name). */
  request?: string;
  /** Script phase (`before-request` ...). */
  phase?: string;
  /** The raw exchange (network entries). */
  detail?: string;
}

export interface ConsoleState {
  entries: ConsoleEntry[];
  /** Entries dropped to stay within the cap. */
  dropped: number;
}

export const EMPTY_CONSOLE: ConsoleState = { entries: [], dropped: 0 };

let seq = 0;

export function consoleEntry(e: Omit<ConsoleEntry, "id" | "at"> & { at?: number }): ConsoleEntry {
  return { ...e, id: ++seq, at: e.at ?? Date.now() };
}

export function appendConsole(state: ConsoleState, add: ConsoleEntry[], cap = CONSOLE_CAP): ConsoleState {
  if (!add.length) return state;
  const all = state.entries.concat(add);
  const over = Math.max(0, all.length - cap);
  return { entries: over ? all.slice(over) : all, dropped: state.dropped + over };
}

export interface ConsoleFilter {
  source: "" | ConsoleSource;
  /** Levels shown (all when empty). */
  levels: ConsoleLevel[];
  query: string;
}

export function filterConsole(entries: ConsoleEntry[], f: ConsoleFilter): ConsoleEntry[] {
  const q = f.query.trim().toLowerCase();
  return entries.filter(
    (e) =>
      (!f.source || e.source === f.source) &&
      (!f.levels.length || f.levels.includes(e.level)) &&
      (!q || e.title.toLowerCase().includes(q) || (e.request ?? "").toLowerCase().includes(q) || (e.detail ?? "").toLowerCase().includes(q))
  );
}

/** Errors and warnings among the entries. */
export function consoleCounts(entries: ConsoleEntry[]): { error: number; warn: number } {
  let error = 0;
  let warn = 0;
  for (const e of entries) {
    if (e.level === "error") error++;
    else if (e.level === "warn") warn++;
  }
  return { error, warn };
}

/** The words of the log (the caller passes translated ones). */
export interface ConsoleWords {
  more: (count: number) => string;
  binary: (size: string) => string;
  file: (path: string) => string;
  events: (count: number) => string;
  stopped: string;
  reused: string;
  /** Timing phases: dns, connect, tls, send, wait, download, total. */
  phase: (key: "dns" | "connect" | "tls" | "send" | "wait" | "download" | "total") => string;
  /** A timeline's route (JSON, `utils/apiRoute.ts` `routeText`) as text; as is without it. */
  route?: (raw: string) => string;
}

export const PLAIN_WORDS: ConsoleWords = {
  more: (n) => `… (${n} more characters)`,
  binary: (size) => `<binary, ${size}>`,
  file: (path) => `<file ${path}>`,
  events: (n) => `<${n} server-sent events>`,
  stopped: "stopped",
  reused: "reused connection",
  phase: (k) => ({ dns: "DNS", connect: "TCP", tls: "TLS", send: "send", wait: "wait", download: "download", total: "total" })[k],
};

function clip(text: string, w: ConsoleWords, max = CONSOLE_BODY_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n${w.more(text.length - max)}` : text;
}

/** The request body as text for the log. */
export function requestBodyText(body: ApiRequestView["body"] | undefined, w: ConsoleWords = PLAIN_WORDS): string {
  if (!body) return "";
  switch (body.kind) {
    case "none":
      return "";
    case "text":
      return clip(body.text, w);
    case "base64":
      return w.binary(formatBytes(Math.floor((body.data.replace(/=+$/, "").length * 3) / 4)));
    case "form":
      return clip(body.fields.map((f) => `${encodeURIComponent(f.name)}=${encodeURIComponent(f.value)}`).join("&"), w);
    case "multipart":
      return clip(body.parts.map((p) => ("filePath" in p ? `--${p.name}: ${w.file(p.filePath)}` : `--${p.name}: ${p.value}`)).join("\n"), w);
    case "file":
      return w.file(body.filePath);
  }
}

function headerLines(headers: [string, string][]): string[] {
  return headers.map(([k, v]) => `${k}: ${v}`);
}

function timingLine(x: ApiExchange, w: ConsoleWords): string {
  const t = x.timings;
  const parts: string[] = [];
  if (t.dnsMs !== undefined) parts.push(`${w.phase("dns")} ${formatMs(t.dnsMs)}`);
  if (t.connectMs !== undefined) parts.push(`${w.phase("connect")} ${formatMs(t.connectMs)}`);
  if (t.tlsMs !== undefined) parts.push(`${w.phase("tls")} ${formatMs(t.tlsMs)}`);
  parts.push(
    `${w.phase("send")} ${formatMs(t.sendMs)}`,
    `${w.phase("wait")} ${formatMs(t.waitMs)}`,
    `${w.phase("download")} ${formatMs(t.downloadMs)}`,
    `${w.phase("total")} ${formatMs(t.totalMs)}`
  );
  return [w.route ? w.route(x.route) : x.route, x.remoteAddr, x.reusedConnection ? w.reused : "", parts.join(" · ")].filter(Boolean).join(" · ");
}

/** One exchange as raw HTTP text: request line and headers, the body, status and headers, timings. */
export function exchangeText(x: ApiExchange, requestBody: string, responseBody: string, w: ConsoleWords = PLAIN_WORDS): string {
  const lines = [`${x.method} ${x.url} ${x.httpVersion}`, ...headerLines(x.requestHeaders)];
  if (requestBody) lines.push("", requestBody);
  lines.push("", `${x.httpVersion} ${x.status} ${x.statusText}`.trim(), ...headerLines(x.responseHeaders));
  if (responseBody) lines.push("", responseBody);
  lines.push("", timingLine(x, w));
  return lines.join("\n");
}

export interface SendRecord {
  /** The request's name. */
  request: string;
  summary: ApiRunSummary;
  /** The start of the response body as text ("" when binary or not fetched). */
  responseBody?: string;
  /** Server-sent events received (an event stream has no body to show). */
  events?: number;
  at?: number;
  words?: ConsoleWords;
}

/**
 * The console entries of one send, in the order things happened: pre-request script output, each
 * exchange on the wire (redirect and authentication hops too) or the error, then the output of the
 * scripts after the response and their errors.
 */
export function sendEntries(r: SendRecord): ConsoleEntry[] {
  const at = r.at ?? Date.now();
  const w = r.words ?? PLAIN_WORDS;
  const s = r.summary;
  const logs = (phase: (p: string) => boolean) =>
    s.logs.filter((l) => phase(l.phase)).map((l) => consoleEntry({ at, source: "script", level: l.level, title: l.text, request: r.request, phase: l.phase }));
  const out: ConsoleEntry[] = logs((p) => p === "before-request");
  const reqBody = requestBodyText(s.request?.body, w);
  s.timeline.forEach((x, i) => {
    const last = i === s.timeline.length - 1;
    const body = last ? (r.events !== undefined ? w.events(r.events) : clip(r.responseBody ?? "", w)) : "";
    out.push(
      consoleEntry({
        at,
        source: "network",
        level: x.status >= 400 ? "warn" : "info",
        title: `${x.method} ${x.url} → ${x.status} ${x.statusText}`.trim() + ` · ${formatMs(x.timings.totalMs)}${last && s.aborted ? ` · ${w.stopped}` : ""}`,
        request: r.request,
        detail: exchangeText(x, i === 0 ? reqBody : "", body, w),
      })
    );
  });
  if (s.error && !s.timeline.length) {
    const method = s.request?.method ?? "";
    const url = s.request?.url ?? s.url;
    const detail = s.request ? [`${method} ${url}`, ...s.request.headers.map((h) => `${h.name}: ${h.value}`), ...(reqBody ? ["", reqBody] : []), "", s.error].join("\n") : s.error;
    out.push(consoleEntry({ at, source: "network", level: "error", title: `${method} ${url}`.trim() + ` ✕ ${s.error.split("\n")[0]}`, request: r.request, detail }));
  } else if (s.error && s.timeline.length) {
    out.push(consoleEntry({ at, source: "network", level: "error", title: s.error.split("\n")[0], request: r.request, detail: s.error }));
  }
  out.push(...logs((p) => p !== "before-request"));
  for (const e of s.scriptErrors ?? []) out.push(consoleEntry({ at, source: "script", level: "error", title: e.split("\n")[0], request: r.request, detail: e }));
  return out;
}

/** A WebSocket handshake that succeeded: the request and response headers, route (`route` renders it) and time. */
export function wsOpenEntry(request: string, info: ApiWsConnectInfo, connectWord: string, route: (raw: string) => string = (raw) => raw): ConsoleEntry {
  const detail = [
    `GET ${info.url}`,
    ...headerLines(info.requestHeaders),
    "",
    `HTTP/1.1 ${info.status}`,
    ...headerLines(info.responseHeaders),
    "",
    [route(info.route), `${connectWord} ${formatMs(info.connectMs)}`, info.subprotocol ? `Sec-WebSocket-Protocol: ${info.subprotocol}` : ""].filter(Boolean).join(" · "),
  ].join("\n");
  return consoleEntry({ source: "network", level: "info", title: `WS ${info.url} → ${info.status} · ${formatMs(info.connectMs)}`, request, detail });
}

/** A WebSocket connection that could not be made. */
export function wsFailedEntry(request: string, url: string, error: string): ConsoleEntry {
  return consoleEntry({ source: "network", level: "error", title: `WS ${url} ✕ ${error.split("\n")[0]}`, request, detail: error });
}

/** A WebSocket connection closed (`text`: code, name and reason). */
export function wsClosedEntry(request: string, url: string, text: string, closedWord: string, clean: boolean): ConsoleEntry {
  return consoleEntry({ source: "network", level: clean ? "info" : "warn", title: `WS ${url} · ${closedWord} ${text}`.trim(), request });
}

/** The entries as text (oldest first), with the raw exchanges. */
export function consoleToText(entries: ConsoleEntry[], withDetail = true): string {
  return entries
    .map((e) => {
      const d = new Date(e.at);
      const p = (n: number, w = 2) => String(n).padStart(w, "0");
      const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
      const head = `${time} [${e.level}] ${e.request ? `(${e.request}) ` : ""}${e.title}`;
      return withDetail && e.detail ? `${head}\n${e.detail.replace(/^/gm, "    ")}` : head;
    })
    .join("\n");
}

/** A pane's console: entries in memory, subscribed to with `useSyncExternalStore`. */
export interface ConsoleStore {
  push: (entries: ConsoleEntry[]) => void;
  clear: () => void;
  get: () => ConsoleState;
  subscribe: (fn: () => void) => () => void;
}

export function createConsoleStore(cap = CONSOLE_CAP): ConsoleStore {
  let state = EMPTY_CONSOLE;
  const subs = new Set<() => void>();
  const emit = () => subs.forEach((f) => f());
  return {
    push: (entries) => {
      if (!entries.length) return;
      state = appendConsole(state, entries, cap);
      emit();
    },
    clear: () => {
      state = EMPTY_CONSOLE;
      emit();
    },
    get: () => state,
    subscribe: (fn) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}
