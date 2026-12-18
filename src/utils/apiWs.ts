// WebSocket requests of the API workbench: the `websocket.message` field of the request file
// (OpenCollection: one `{type, data}` or a list of `{title, selected, message: {type, data}}`),
// what the composer sends, and connection events as log entries.

import type { ApiWsEvent } from "../types/api";
import { isObject, str } from "./apiJson";
import { asMessageType, binaryToBase64, logEntry, utf8Size, type BinaryFormat, type LogEntry, type MessageVariant } from "./apiMessages";

/** The saved messages of `websocket.message`. */
export function wsVariantsFromFile(message: unknown): MessageVariant[] {
  if (Array.isArray(message)) {
    const items = message.filter(isObject);
    const anySelected = items.some((m) => m.selected === true);
    return items.map((m, i) => {
      const body = isObject(m.message) ? m.message : { data: m.message };
      return { title: str(m.title), selected: anySelected ? m.selected === true : i === 0, type: asMessageType(body.type ?? m.type), data: str(body.data) };
    });
  }
  if (isObject(message)) return [{ title: "", selected: true, type: asMessageType(message.type), data: str(message.data) }];
  if (typeof message === "string") return [{ title: "", selected: true, type: "text", data: message }];
  return [];
}

/**
 * `websocket.message` for saved messages: the short `{type, data}` form for one untitled message
 * (as Bruno writes it), the list otherwise; nothing for an empty untitled text message.
 */
export function wsVariantsToFile(variants: MessageVariant[]): unknown {
  if (!variants.length) return undefined;
  if (variants.length === 1 && !variants[0].title) {
    const v = variants[0];
    if (!v.data && v.type === "text") return undefined;
    return { type: v.type, data: v.data };
  }
  return variants.map((v) => ({ title: v.title, selected: v.selected, message: { type: v.type, data: v.data } }));
}

export type WsPayload = { ok: true; kind: "text" | "json" | "xml" | "binary"; data: string; size: number } | { ok: false; error: "base64" | "hexOdd" | "hexChar" };

/** What `wsSend` takes for a message; binary text in `format` becomes Base64. */
export function wsPayload(v: Pick<MessageVariant, "type" | "data">, format: BinaryFormat = "base64"): WsPayload {
  if (v.type === "binary") {
    const r = binaryToBase64(v.data, format);
    return r.ok ? { ok: true, kind: "binary", data: r.base64, size: r.size } : r;
  }
  return { ok: true, kind: v.type, data: v.data, size: utf8Size(v.data) };
}

/** RFC 6455 / IANA close code names. */
export function wsCloseName(code: number): string {
  const names: Record<number, string> = {
    1000: "Normal Closure",
    1001: "Going Away",
    1002: "Protocol Error",
    1003: "Unsupported Data",
    1005: "No Status Received",
    1006: "Abnormal Closure",
    1007: "Invalid Payload",
    1008: "Policy Violation",
    1009: "Message Too Big",
    1010: "Mandatory Extension",
    1011: "Internal Error",
    1012: "Service Restart",
    1013: "Try Again Later",
    1014: "Bad Gateway",
    1015: "TLS Handshake",
  };
  return names[code] ?? (code >= 4000 && code <= 4999 ? "Application" : "");
}

/** A connection event as a log entry. */
export function wsEventEntry(ev: ApiWsEvent): LogEntry {
  switch (ev.type) {
    case "message":
      return logEntry({ at: ev.at, kind: "received", format: ev.kind === "binary" ? "binary" : "text", text: ev.data, size: ev.size });
    // Frames from the server (our own pings are logged when sent).
    case "ping":
      return logEntry({ at: ev.at, kind: "ping", text: "", incoming: true });
    case "pong":
      return logEntry({ at: ev.at, kind: "pong", text: "", incoming: true });
    case "closed": {
      const name = wsCloseName(ev.code);
      return logEntry({ at: ev.at, kind: "closed", text: [String(ev.code), name, ev.reason].filter(Boolean).join(" · ") });
    }
    case "error":
      return logEntry({ at: ev.at, kind: "error", text: ev.message });
  }
}
