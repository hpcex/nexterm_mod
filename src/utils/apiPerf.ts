// The Performance view of an API response (`components/api/PerfView.tsx`): the waterfall of a hop
// or of every hop of a request on one time axis, the time not covered by the phases ("other"),
// and the traffic: what was uploaded and downloaded, heads and bodies, compressed and decoded.
// Also the connection waterfall of WebSocket and gRPC connections, and the header list helpers of
// the headers view (sorting, filtering, copying as text or JSON).

import type { ApiConnectTiming, ApiExchange, ApiRunSummary } from "../types/api";
import { headerValue } from "./apiResponse";

export type PerfPhase = "dns" | "connect" | "tls" | "handshake" | "send" | "wait" | "download" | "other";

export interface PerfBar {
  phase: PerfPhase;
  ms: number;
  /** Start and width in percent of the axis. */
  left: number;
  width: number;
}

/** The phases of one hop on the axis. */
export interface PerfGroup {
  /** Index in the timeline. */
  hop: number;
  /** The connection was reused: no DNS, connect or TLS. */
  reused: boolean;
  /** Connected through the route's tunnel (proxy, jump host, node): the far end resolved the name. */
  tunnel: boolean;
  bars: PerfBar[];
}

export interface PerfWaterfall {
  /** What the bars are percent of. */
  totalMs: number;
  groups: PerfGroup[];
  /** The total less the phases; null when they cover it. */
  other: PerfBar | null;
}

/** A hop, or all hops of the request (token requests have a clock of their own: not in "all"). */
export type PerfScope = "all" | number;

/** Timeline indexes of the request's own hops (not OAuth 2 token requests). */
export function mainHops(timeline: ApiExchange[]): number[] {
  return timeline.flatMap((ex, i) => (ex.tokenRequest ? [] : [i]));
}

/** The scope shown first: the whole request when it is one hop, else its final hop. */
export function defaultScope(timeline: ApiExchange[]): PerfScope {
  const hops = mainHops(timeline);
  return hops.length > 1 ? hops[hops.length - 1] : "all";
}

/** `scope` when it names something in `timeline`, else the default. */
export function validScope(timeline: ApiExchange[], scope: PerfScope | null): PerfScope {
  if (scope === "all" && mainHops(timeline).length) return "all";
  if (typeof scope === "number" && scope >= 0 && scope < timeline.length) return scope;
  return defaultScope(timeline);
}

const OTHER_MIN = 0.005;

function phasesOf(ex: ApiExchange): [PerfPhase, number][] {
  const t = ex.timings;
  const out: [PerfPhase, number][] = [];
  if (!ex.reusedConnection) {
    if (t.dnsMs !== undefined) out.push(["dns", t.dnsMs]);
    if (t.connectMs !== undefined) out.push(["connect", t.connectMs]);
    if (t.tlsMs !== undefined) out.push(["tls", t.tlsMs]);
  }
  out.push(["send", t.sendMs], ["wait", t.waitMs], ["download", t.downloadMs]);
  return out.map(([p, ms]) => [p, Number.isFinite(ms) && ms > 0 ? ms : 0]);
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** A hop connected through a tunnel: a new connection whose name was not resolved here. */
export function isTunnel(ex: ApiExchange): boolean {
  return !ex.reusedConnection && ex.timings.dnsMs === undefined && ex.timings.connectMs !== undefined;
}

/**
 * The waterfall of `scope`. A hop: its phases one after another on its own total. All hops: each
 * hop's phases from where it began (`startMs`; one after another for older entries) on the
 * request's total (`totalMs`, what the user waited). "Other" is what the phases leave of the
 * total, drawn at the end.
 */
export function perfWaterfall(timeline: ApiExchange[], scope: PerfScope, totalMs: number): PerfWaterfall {
  const hops = scope === "all" ? mainHops(timeline) : timeline[scope] ? [scope] : [];
  const placed: { hop: number; ex: ApiExchange; start: number; phases: [PerfPhase, number][] }[] = [];
  let cursor = 0;
  for (const hop of hops) {
    const ex = timeline[hop];
    const phases = phasesOf(ex);
    const start = scope === "all" && ex.startMs !== undefined && Number.isFinite(ex.startMs) ? Math.max(ex.startMs, 0) : cursor;
    placed.push({ hop, ex, start, phases });
    cursor = start + Math.max(ex.timings.totalMs, sum(phases.map(([, ms]) => ms)));
  }
  const covered = sum(placed.flatMap((p) => p.phases.map(([, ms]) => ms)));
  const declared = scope === "all" ? totalMs : (timeline[scope]?.timings.totalMs ?? 0);
  const total = Math.max(Number.isFinite(declared) ? declared : 0, cursor, covered, 0.001);
  const pct = (ms: number) => (ms / total) * 100;
  const groups: PerfGroup[] = placed.map(({ hop, ex, start, phases }) => {
    let at = start;
    const bars = phases.map(([phase, ms]) => {
      const bar = { phase, ms, left: pct(at), width: pct(ms) };
      at += ms;
      return bar;
    });
    return { hop, reused: ex.reusedConnection, tunnel: isTunnel(ex), bars };
  });
  const rest = total - covered;
  const other = rest > OTHER_MIN && hops.length ? { phase: "other" as const, ms: rest, left: pct(total - rest), width: pct(rest) } : null;
  return { totalMs: total, groups, other };
}

/** The connection of a WebSocket / gRPC call: DNS, connect, TLS, its handshake; `totalMs` (WebSocket's measured connect time) leaves "other". */
export function connectWaterfall(timing: ApiConnectTiming, totalMs?: number): PerfWaterfall {
  const phases: [PerfPhase, number][] = [];
  if (timing.dnsMs !== undefined) phases.push(["dns", timing.dnsMs]);
  phases.push(["connect", timing.connectMs]);
  if (timing.tlsMs !== undefined) phases.push(["tls", timing.tlsMs]);
  if (timing.handshakeMs !== undefined) phases.push(["handshake", timing.handshakeMs]);
  const clean = phases.map(([p, ms]): [PerfPhase, number] => [p, Number.isFinite(ms) && ms > 0 ? ms : 0]);
  const covered = sum(clean.map(([, ms]) => ms));
  const total = Math.max(totalMs !== undefined && Number.isFinite(totalMs) ? totalMs : 0, covered, 0.001);
  let at = 0;
  const bars = clean.map(([phase, ms]) => {
    const bar = { phase, ms, left: (at / total) * 100, width: (ms / total) * 100 };
    at += ms;
    return bar;
  });
  const rest = total - covered;
  return {
    totalMs: total,
    groups: [{ hop: 0, reused: false, tunnel: timing.dnsMs === undefined, bars }],
    other: rest > OTHER_MIN ? { phase: "other", ms: rest, left: ((total - rest) / total) * 100, width: (rest / total) * 100 } : null,
  };
}

/** The response came content-encoded (gzip, br ...): its body as received is the compressed size. */
export function isEncoded(headers: [string, string][]): boolean {
  const v = (headerValue(headers, "content-encoding") ?? "").trim().toLowerCase();
  return v !== "" && v !== "identity";
}

/** Sizes in bytes; `undefined` where there is no measurement (shown as N/A). */
export interface PerfTraffic {
  upload: { total?: number; header?: number; body: number };
  download: { total?: number; header?: number; bodyCompressed?: number; bodyDecoded?: number };
  total?: number;
}

/** The sum, or undefined when any part is unknown. */
function known(values: (number | undefined)[]): number | undefined {
  return values.every((v) => v !== undefined && Number.isFinite(v)) ? sum(values as number[]) : undefined;
}

/**
 * What `scope` sent and received. Compressed body: only when the response was content-encoded
 * (then the body as received; else N/A). Decoded body: the final response's decoded size from the
 * summary; a redirect / authentication hop's body is not decoded (known only when it was not
 * encoded). All hops: the sums (a part unknown in any hop is unknown).
 */
export function perfTraffic(summary: Pick<ApiRunSummary, "timeline" | "bodySize" | "wireSize">, scope: PerfScope): PerfTraffic {
  const timeline = summary.timeline;
  const hops = scope === "all" ? mainHops(timeline) : timeline[scope] ? [scope] : [];
  const main = mainHops(timeline);
  const final = main[main.length - 1];
  const parts = hops.map((i) => {
    const ex = timeline[i];
    const encoded = isEncoded(ex.responseHeaders);
    const isFinal = i === final;
    const received = ex.responseBodyBytes ?? (isFinal ? summary.wireSize : undefined);
    return {
      sent: ex.sentBytes,
      received: ex.receivedBytes,
      reqHead: ex.requestHeaderBytes,
      reqBody: ex.requestBodySize,
      respHead: ex.responseHeaderBytes,
      encoded,
      wire: received,
      decoded: isFinal ? summary.bodySize : encoded ? undefined : received,
    };
  });
  const upload = { total: known(parts.map((p) => p.sent)), header: known(parts.map((p) => p.reqHead)), body: sum(parts.map((p) => p.reqBody || 0)) };
  const download = {
    total: known(parts.map((p) => p.received)),
    header: known(parts.map((p) => p.respHead)),
    bodyCompressed: parts.some((p) => p.encoded) ? known(parts.map((p) => p.wire)) : undefined,
    bodyDecoded: known(parts.map((p) => p.decoded)),
  };
  return { upload, download, total: upload.total !== undefined && download.total !== undefined ? upload.total + download.total : undefined };
}

/** Milliseconds as the Performance view shows them: "3 ms", "22.4 ms", "137.53 ms", "1.24 s". */
export function formatPerfMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2).replace(/\.?0+$/, "")} s`;
  return `${(Math.round(ms * 100) / 100).toFixed(2).replace(/\.?0+$/, "")} ms`;
}

/** Local time with milliseconds: "2026-12-17 16:25:12.345". */
export function formatClock(unixMs: number | undefined): string {
  if (unixMs === undefined || !Number.isFinite(unixMs) || unixMs <= 0) return "";
  const d = new Date(unixMs);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** "HTTP/2 · TLS (ALPN h2)", "HTTP/1.1". */
export function protocolText(ex: Pick<ApiExchange, "httpVersion" | "tls"> | undefined): string {
  if (!ex) return "";
  const tls = ex.tls ? (ex.tls.alpn ? `TLS (ALPN ${ex.tls.alpn})` : "TLS") : "";
  return [ex.httpVersion, tls].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------- headers

export type HeaderSortKey = "original" | "name" | "value";

export interface HeaderSort {
  key: HeaderSortKey;
  desc: boolean;
}

/** A header with its place in the original list. */
export interface HeaderRow {
  name: string;
  value: string;
  index: number;
}

/** Clicking a column: ascending, descending, then back to the original order. */
export function nextSort(cur: HeaderSort, key: Exclude<HeaderSortKey, "original">): HeaderSort {
  if (cur.key !== key) return { key, desc: false };
  if (!cur.desc) return { key, desc: true };
  return { key: "original", desc: false };
}

/** Headers whose name or value contains `query` (any case), in `sort` order (ties keep their order). */
export function headerRows(headers: [string, string][], sort: HeaderSort, query = ""): HeaderRow[] {
  const q = query.trim().toLowerCase();
  const rows = headers.map(([name, value], index) => ({ name, value, index })).filter((r) => !q || r.name.toLowerCase().includes(q) || r.value.toLowerCase().includes(q));
  if (sort.key === "original") return rows;
  const field = sort.key;
  const cmp = (a: HeaderRow, b: HeaderRow) => {
    const x = a[field].toLowerCase();
    const y = b[field].toLowerCase();
    const c = x < y ? -1 : x > y ? 1 : 0;
    return (sort.desc ? -c : c) || a.index - b.index;
  };
  return rows.sort(cmp);
}

/** `Name: value` lines. */
export function headersText(headers: { name: string; value: string }[]): string {
  return headers.map((h) => `${h.name}: ${h.value}`).join("\n");
}

/**
 * Headers as a JSON object: names as first written, matched without regard to case; a header that
 * appears more than once (`set-cookie`) becomes an array of its values in order, one that appears
 * once a string.
 */
export function headersJson(headers: { name: string; value: string }[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const keyOf = new Map<string, string>();
  for (const { name, value } of headers) {
    const lower = name.toLowerCase();
    const key = keyOf.get(lower);
    if (key === undefined) {
      keyOf.set(lower, name);
      out[name] = value;
    } else {
      const cur = out[key];
      out[key] = Array.isArray(cur) ? [...cur, value] : [cur, value];
    }
  }
  return out;
}

/** `[name, value]` pairs from the request view's `{ name, value }` list. */
export function pairsOf(headers: { name: string; value: string }[]): [string, string][] {
  return headers.map((h) => [h.name, h.value]);
}
