// gRPC requests of the API workbench: the `grpc.message` field of the request file (one JSON
// string, or a list of `{title, selected?, message}`), the methods of a description, call kinds,
// status codes and call events as log entries.

import type { ApiGrpcDescription, ApiGrpcEvent, ApiGrpcHook, ApiGrpcMethod, ApiGrpcMethodKind, ApiGrpcScriptEvent, ApiGrpcStatus, ApiLogEntry, ApiTestResult } from "../types/api";
import { GRPC_SCRIPT_TYPES } from "./apiDoc";
import { isObject, list, str } from "./apiJson";
import { logEntry, selectedIndex, type LogEntry, type MessageVariant } from "./apiMessages";

export const GRPC_KINDS: readonly ApiGrpcMethodKind[] = ["unary", "client-streaming", "server-streaming", "bidi-streaming"];

export function asGrpcKind(v: unknown): ApiGrpcMethodKind | undefined {
  return typeof v === "string" && (GRPC_KINDS as readonly string[]).includes(v) ? (v as ApiGrpcMethodKind) : undefined;
}

/** The client sends a stream (Start / Send / End); else exactly one message (Invoke). */
export function clientStreams(kind: ApiGrpcMethodKind | undefined): boolean {
  return kind === "client-streaming" || kind === "bidi-streaming";
}

/** The saved messages of `grpc.message` (always JSON). */
export function grpcVariantsFromFile(message: unknown): MessageVariant[] {
  if (Array.isArray(message)) {
    const items = message.filter(isObject);
    const anySelected = items.some((m) => m.selected === true);
    return items.map((m, i) => ({
      title: str(m.title),
      selected: anySelected ? m.selected === true : i === 0,
      type: "json" as const,
      data: isObject(m.message) ? str(m.message.data) : str(m.message),
    }));
  }
  if (typeof message === "string") return [{ title: "", selected: true, type: "json", data: message }];
  if (isObject(message)) return [{ title: "", selected: true, type: "json", data: str(message.data) }];
  return [];
}

/**
 * `grpc.message` for saved messages: a plain string for one untitled message, else the list.
 * Bruno marks none of them (a unary call sends the first), so `selected` is written only when
 * another one than the first is in the composer, and Bruno's lists stay as they were.
 */
export function grpcVariantsToFile(variants: MessageVariant[]): unknown {
  if (!variants.length) return undefined;
  if (variants.length === 1 && !variants[0].title) return variants[0].data || undefined;
  const sel = selectedIndex(variants);
  return variants.map((v, i) => (i === sel && sel > 0 ? { title: v.title, selected: true, message: v.data } : { title: v.title, message: v.data }));
}

/** `/pkg.Service/Method`, `pkg.Service/Method` and `pkg.Service.Method` name the same method. */
export function methodKey(path: string): string {
  const p = path.trim().replace(/^\//, "");
  if (p.includes("/")) return p;
  const dot = p.lastIndexOf(".");
  return dot > 0 ? `${p.slice(0, dot)}/${p.slice(dot + 1)}` : p;
}

export function findGrpcMethod(desc: ApiGrpcDescription | null | undefined, path: string): ApiGrpcMethod | undefined {
  if (!desc || !path.trim()) return undefined;
  const key = methodKey(path);
  for (const s of desc.services) for (const m of s.methods) if (methodKey(m.path) === key) return m;
  return undefined;
}

/** Number of methods in a description. */
export function methodCount(desc: ApiGrpcDescription | null | undefined): number {
  return desc ? desc.services.reduce((n, s) => n + s.methods.length, 0) : 0;
}

/** Services and methods matching a filter (service or method name), services without matches left out. */
export function filterMethods(desc: ApiGrpcDescription | null | undefined, query: string): { name: string; methods: ApiGrpcMethod[] }[] {
  if (!desc) return [];
  const q = query.trim().toLowerCase();
  return desc.services
    .map((s) => ({ name: s.name, methods: q && !s.name.toLowerCase().includes(q) ? s.methods.filter((m) => m.name.toLowerCase().includes(q) || m.fullName.toLowerCase().includes(q)) : s.methods }))
    .filter((s) => s.methods.length > 0);
}

/** A method path's short form for buttons: `Service/Method`. */
export function shortMethod(path: string): string {
  const key = methodKey(path);
  const [svc, m] = key.split("/");
  if (!m) return key;
  return `${svc.split(".").pop()}/${m}`;
}

const STATUS_NAMES = [
  "OK", "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS", "PERMISSION_DENIED", "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS", "UNAUTHENTICATED",
];

export function grpcStatusName(code: number): string {
  return STATUS_NAMES[code] ?? "UNKNOWN";
}

/** CSS suffix of a status (the `api-status-*` colours): OK, caller's fault, server's fault. */
export function grpcStatusClass(code: number | undefined): string {
  if (code === undefined) return "none";
  if (code === 0) return "ok";
  // CANCELLED, INVALID_ARGUMENT, NOT_FOUND, ALREADY_EXISTS, PERMISSION_DENIED, FAILED_PRECONDITION, OUT_OF_RANGE, UNAUTHENTICATED
  if ([1, 3, 5, 6, 7, 9, 11, 16].includes(code)) return "client";
  return "server";
}

/** Whether a message editor holds nothing worth keeping (a template may replace it). */
export function isBlankMessage(text: string): boolean {
  const s = text.replace(/\s+/g, "");
  return s === "" || s === "{}";
}

/** The example message of `api_grpc_template`, as editor text. */
export function exampleText(example: unknown): string {
  return JSON.stringify(example ?? {}, null, 2) ?? "{}";
}

/** What the `connected` event says about the connection, as label / value rows. */
export function connectRows(ev: Record<string, unknown>): {
  route?: string;
  remote?: string;
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  handshakeMs?: number;
  tls?: Record<string, unknown>;
} {
  const timing = isObject(ev.timing) ? ev.timing : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    route: str(ev.route) || undefined,
    remote: str(ev.remoteAddr) || undefined,
    dnsMs: num(timing.dnsMs),
    connectMs: num(timing.connectMs),
    tlsMs: num(timing.tlsMs),
    handshakeMs: num(timing.handshakeMs),
    tls: isObject(ev.tls) ? ev.tls : undefined,
  };
}

/** A call event as a log entry; `routeText` renders the connection's route (`utils/apiRoute.ts`). */
export function grpcEventEntry(ev: ApiGrpcEvent, routeText: (raw: string) => string = (raw) => raw): LogEntry {
  switch (ev.type) {
    case "connected": {
      const c = connectRows(ev);
      return logEntry({ kind: "open", text: [c.route && routeText(c.route), c.remote].filter(Boolean).join(" · ") });
    }
    case "headers":
      return logEntry({ kind: "headers", text: "", pairs: ev.metadata });
    case "message": {
      let text = "";
      try {
        text = JSON.stringify(ev.json) ?? "";
      } catch {
        text = String(ev.json);
      }
      return logEntry({ kind: "received", format: "text", text, size: ev.size, json: ev.json });
    }
    case "trailers": {
      const st = trailerStatus(ev);
      return logEntry({ kind: "trailers", text: st.message, status: st, pairs: ev.metadata });
    }
    case "error":
      return logEntry({ kind: "error", text: ev.message });
  }
}

/** The status of a trailers event (the name filled in when the backend left it out). */
export function trailerStatus(ev: ApiGrpcStatus): { code: number; name: string; message: string; details?: unknown } {
  return { code: ev.code, name: ev.name || grpcStatusName(ev.code), message: ev.message ?? "", details: ev.details };
}

// ---- hooks (Bruno's gRPC scripting) -----------------------------------------------------------

/** The hooks in the order they run. */
export const GRPC_HOOKS: readonly ApiGrpcHook[] = GRPC_SCRIPT_TYPES.map((t) => t.slice("grpc:".length) as ApiGrpcHook);

/** The hook of a script `type` (`grpc:before-call-start` -> `before-call-start`). */
export function grpcHookOf(type: string): ApiGrpcHook | undefined {
  return (GRPC_SCRIPT_TYPES as readonly string[]).includes(type) ? (type.slice("grpc:".length) as ApiGrpcHook) : undefined;
}

/** Hooks of a request with code (`runtime.scripts`). */
export function grpcScriptCount(scripts: unknown): number {
  return list(scripts).filter((s) => grpcHookOf(str(s.type)) && str(s.code).trim()).length;
}

/** What the hooks of a call reported. */
export interface GrpcScriptResults {
  tests: (ApiTestResult & { hook: ApiGrpcHook })[];
  errors: { hook: ApiGrpcHook; message: string }[];
  logs: ApiLogEntry[];
  /** Tests and console lines left out beyond the limit. */
  dropped: number;
}

export const EMPTY_SCRIPT_RESULTS: GrpcScriptResults = { tests: [], errors: [], logs: [], dropped: 0 };

/** Tests and console lines kept per call (a long stream with hooks on every message). */
export const MAX_SCRIPT_ENTRIES = 5000;

/** The results with one more hook run added. */
export function addScriptEvent(r: GrpcScriptResults, ev: ApiGrpcScriptEvent, max = MAX_SCRIPT_ENTRIES): GrpcScriptResults {
  const tests = (ev.tests ?? []).map((t) => ({ name: t.name, passed: t.passed, error: t.error ?? undefined, hook: ev.hook }));
  const logs = (ev.logs ?? []).map((l) => ({ ...l, phase: l.phase || ev.hook }));
  const roomTests = Math.max(0, max - r.tests.length);
  const roomLogs = Math.max(0, max - r.logs.length);
  return {
    tests: tests.length ? r.tests.concat(tests.slice(0, roomTests)) : r.tests,
    logs: logs.length ? r.logs.concat(logs.slice(0, roomLogs)) : r.logs,
    errors: ev.error ? [...r.errors, { hook: ev.hook, message: ev.error }] : r.errors,
    dropped: r.dropped + Math.max(0, tests.length - roomTests) + Math.max(0, logs.length - roomLogs),
  };
}

/** Tests run, failed ones, and script errors. */
export function scriptCounts(r: GrpcScriptResults): { total: number; failed: number; errors: number } {
  return { total: r.tests.length, failed: r.tests.filter((t) => !t.passed).length, errors: r.errors.length };
}
