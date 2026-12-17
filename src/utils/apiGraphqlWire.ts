// GraphQL on the wire without the `graphql` library (kept out of the API pane's chunk): JSON
// with comments in the variables, the request a subscription opens over WebSocket, and the
// graphql-transport-ws protocol (https://github.com/enisdenjo/graphql-ws/blob/master/PROTOCOL.md).
import { isObject, list, str, type Json } from "./apiJson";

/** `//` and `/* *\/` comments removed outside strings (Bruno allows them in GraphQL variables). */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The variables text as it goes into a message: comments removed, `{}` when empty. */
export function variablesForWire(text: string): string {
  const t = stripJsonComments(text).trim();
  return t || "{}";
}

export const GQL_WS_PROTOCOL = "graphql-transport-ws";

/**
 * The WebSocket request a subscription opens: the GraphQL request's URL (the backend turns
 * http(s) into ws(s)), headers with the subprotocol, auth and settings.
 */
export function subscriptionItem(doc: Json): Json {
  const g: Json = isObject(doc.graphql) ? doc.graphql : {};
  const headers = list(g.headers).filter((h) => str(h.name).toLowerCase() !== "sec-websocket-protocol");
  headers.push({ name: "Sec-WebSocket-Protocol", value: GQL_WS_PROTOCOL });
  const settings: Json = isObject(doc.settings) ? doc.settings : {};
  const websocket: Json = { url: str(g.url), headers };
  if (g.auth !== undefined) websocket.auth = g.auth;
  const item: Json = {
    info: { ...(isObject(doc.info) ? doc.info : {}), type: "websocket" },
    websocket,
    settings: typeof settings.timeout === "number" ? { timeout: settings.timeout } : {},
  };
  // The request's own variables still apply to the URL, headers and messages.
  if (isObject(doc.runtime) && doc.runtime.variables !== undefined) item.runtime = { variables: doc.runtime.variables };
  return item;
}

export function connectionInit(payload?: unknown): string {
  return JSON.stringify(payload === undefined ? { type: "connection_init" } : { type: "connection_init", payload });
}

/**
 * The `subscribe` message. The variables go in as written (with `{{vars}}`, which the backend
 * fills in when it sends a JSON message), so the message is built as text.
 */
export function subscribeMessage(id: string, query: string, variablesText: string, operationName?: string): string {
  const op = operationName ? `,"operationName":${JSON.stringify(operationName)}` : "";
  return `{"id":${JSON.stringify(id)},"type":"subscribe","payload":{"query":${JSON.stringify(query)},"variables":${variablesForWire(variablesText)}${op}}}`;
}

export function completeMessage(id: string): string {
  return JSON.stringify({ id, type: "complete" });
}

export type TransportMessage =
  | { type: "connection_ack"; payload?: unknown }
  | { type: "ping"; payload?: unknown }
  | { type: "pong"; payload?: unknown }
  | { type: "next"; id: string; payload: unknown }
  | { type: "error"; id: string; payload: unknown }
  | { type: "complete"; id: string }
  | { type: "other"; raw: string };

/** A message from the server (`other` for anything that is not the protocol). */
export function parseTransport(text: string): TransportMessage {
  try {
    const m = JSON.parse(text) as Json;
    const type = str(m.type);
    const id = str(m.id);
    switch (type) {
      case "connection_ack":
      case "ping":
      case "pong":
        return { type, payload: m.payload };
      case "next":
      case "error":
        return { type, id, payload: m.payload };
      case "complete":
        return { type, id };
    }
  } catch {
    /* not JSON */
  }
  return { type: "other", raw: text };
}
