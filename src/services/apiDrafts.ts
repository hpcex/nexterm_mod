// Hand-off of a request to open in a new API pane: the place that starts it (server monitor
// port, port forward rule, a URL in the terminal, quick connect, "debug API through this
// session") queues a draft under the new session's id, the API pane takes it when it opens and
// creates the request in its collection (the drafts collection for quick sessions).
import type { SessionConfig } from "../types/domain";

export interface ApiDraft {
  /** `http(s)://…`, `ws(s)://…` or `grpc(s)://…`. */
  url?: string;
  method?: string;
  /** Request kind; from the URL scheme when absent. */
  kind?: "http" | "graphql" | "grpc" | "websocket";
  /** A whole OpenCollection request (pasted curl, imported command), instead of `url`. */
  item?: Record<string, unknown>;
  /** Name of the new request. */
  name?: string;
}

const pending = new Map<string, ApiDraft>();

export function queueApiDraft(sessionId: string, draft: ApiDraft): void {
  pending.set(sessionId, draft);
}

/** The draft queued for a session (once). */
export function takeApiDraft(sessionId: string): ApiDraft | undefined {
  const d = pending.get(sessionId);
  pending.delete(sessionId);
  return d;
}

/** Request kind of a URL. */
export function draftKind(d: ApiDraft): "http" | "graphql" | "grpc" | "websocket" {
  if (d.kind) return d.kind;
  const scheme = (d.url ?? "").trim().toLowerCase().split("://")[0];
  if (scheme === "ws" || scheme === "wss") return "websocket";
  if (scheme === "grpc" || scheme === "grpcs") return "grpc";
  return "http";
}

/** "API · host:port" for the tab. */
export function draftLabel(d: ApiDraft, via?: string): string {
  let host = "";
  try {
    host = d.url ? new URL(d.url.replace(/^grpcs?:\/\//i, "http://")).host : "";
  } catch {
    host = "";
  }
  const base = host ? `API · ${host}` : "API";
  return via ? `${base}（经 ${via}）` : base;
}

/**
 * A quick API session on the drafts collection, going through the saved SSH session `viaId`
 * when given (its open pane's connection is reused).
 */
export function draftSession(id: string, d: ApiDraft, base: SessionConfig, via?: { id: string; name: string }): SessionConfig {
  return {
    ...base,
    id,
    label: draftLabel(d, via?.name),
    protocol: "api",
    host: "",
    port: 0,
    api: {},
    via: via?.id,
    node: undefined,
    proxy: null,
    jumpHost: null,
    tunnels: [],
  };
}
