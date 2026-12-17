// GraphQL on the wire without the `graphql` library (kept out of the API pane's chunk): JSON
// with comments in the variables, the request a subscription opens over WebSocket, and the two
// subscription protocols: graphql-transport-ws
// (https://github.com/enisdenjo/graphql-ws/blob/master/PROTOCOL.md) and the older
// subscriptions-transport-ws, whose subprotocol is named `graphql-ws`
// (https://github.com/apollographql/subscriptions-transport-ws/blob/master/PROTOCOL.md).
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
/** subscriptions-transport-ws (Apollo's older protocol). */
export const GQL_WS_LEGACY = "graphql-ws";

export type GqlWsProtocol = "transport" | "legacy";

/** The protocol a server chose (`Sec-WebSocket-Protocol` of the handshake response). */
export function protocolOf(subprotocol: string | null | undefined): GqlWsProtocol {
  return subprotocol?.trim().toLowerCase() === GQL_WS_LEGACY ? "legacy" : "transport";
}

/**
 * The WebSocket request a subscription opens: the GraphQL request's URL (the backend turns
 * http(s) into ws(s)), headers with the subprotocol, auth and settings. Both protocols are
 * offered and the server picks one; an enabled `Sec-WebSocket-Protocol` header of the request
 * that names one of them (`graphql-ws` for the older protocol) chooses instead.
 */
export function subscriptionItem(doc: Json): Json {
  const g: Json = isObject(doc.graphql) ? doc.graphql : {};
  const own = list(g.headers)
    .filter((h) => str(h.name).toLowerCase() === "sec-websocket-protocol" && h.disabled !== true)
    .map((h) => str(h.value).trim().toLowerCase())
    .find((v) => v === GQL_WS_PROTOCOL || v === GQL_WS_LEGACY);
  const headers = list(g.headers).filter((h) => str(h.name).toLowerCase() !== "sec-websocket-protocol");
  headers.push({ name: "Sec-WebSocket-Protocol", value: own ?? `${GQL_WS_PROTOCOL}, ${GQL_WS_LEGACY}` });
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

/** subscriptions-transport-ws: `start` (its `subscribe`), built as text like `subscribeMessage`. */
export function startMessage(id: string, query: string, variablesText: string, operationName?: string): string {
  return subscribeMessage(id, query, variablesText, operationName).replace(/"type":"subscribe"/, `"type":"start"`);
}

/** The messages that end a subscription: `complete` (graphql-transport-ws) or `stop` + `connection_terminate`. */
export function stopMessages(id: string, protocol: GqlWsProtocol): string[] {
  return protocol === "legacy" ? [JSON.stringify({ id, type: "stop" }), JSON.stringify({ type: "connection_terminate" })] : [completeMessage(id)];
}

export type TransportMessage =
  | { type: "connection_ack"; payload?: unknown }
  | { type: "ping"; payload?: unknown }
  | { type: "pong"; payload?: unknown }
  | { type: "next"; id: string; payload: unknown }
  | { type: "error"; id: string; payload: unknown }
  | { type: "complete"; id: string }
  /** subscriptions-transport-ws keep-alive. */
  | { type: "ka" }
  | { type: "other"; raw: string };

/**
 * A message from the server (`other` for anything that is not the protocol). The older
 * protocol's messages come back as their graphql-transport-ws counterparts: `data` as `next`,
 * `connection_error` as `error`, `ka` as itself.
 */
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
      case "data":
        return { type: "next", id, payload: m.payload };
      case "connection_error":
        return { type: "error", id, payload: m.payload };
      case "ka":
        return { type: "ka" };
      case "complete":
        return { type, id };
    }
  } catch {
    /* not JSON */
  }
  return { type: "other", raw: text };
}
