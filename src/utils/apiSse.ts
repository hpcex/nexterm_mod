// Reconnecting an event stream (`text/event-stream`) after it ended or dropped, the way an
// EventSource does: wait the stream's `retry:` time (3 s by default) and send the request again
// with `Last-Event-ID`. Unlike EventSource it is optional (a toggle in the response view), waits
// longer after attempts that got nothing, and gives up after a number of them. Bruno has no
// reconnecting of its own to follow. Pure, for tests; the timer is in `useSender`.
import { isObject, type Json } from "./apiJson";

/** Reconnection time when the stream sets none (what browsers use). */
export const SSE_DEFAULT_RETRY = 3000;
/** Attempts in a row that got no events before giving up. */
export const SSE_MAX_FAILURES = 10;
/** Longest wait between attempts. */
export const SSE_MAX_DELAY = 60_000;

export interface AttemptOutcome {
  /** The user stopped it (or the response was aborted). */
  stopped: boolean;
  /** An earlier attempt of this send was an event stream. */
  wasStream: boolean;
  /** This attempt got `200` with `text/event-stream`. */
  stream: boolean;
  /** This attempt got a response (status line) at all. */
  responded: boolean;
}

/**
 * Whether to connect again after an attempt ended: an event stream that ended or dropped, or a
 * reconnect attempt that could not connect (network error). A response that is not a `200`
 * event stream (an error page, `204`) ends it, as for EventSource.
 */
export function shouldReconnect(o: AttemptOutcome): boolean {
  if (o.stopped) return false;
  if (o.stream) return true;
  return o.wasStream && !o.responded;
}

/** The wait before the next attempt: the stream's time, doubled for each attempt in a row that got nothing. */
export function reconnectDelay(retryMs: number | undefined, failures: number): number {
  const base = retryMs !== undefined && retryMs >= 0 ? retryMs : SSE_DEFAULT_RETRY;
  return Math.min(SSE_MAX_DELAY, Math.max(base, 0) * 2 ** Math.max(0, Math.min(failures, 16)));
}

/**
 * The request (OpenCollection item) with `Last-Event-ID: id` in its headers (replacing one it has);
 * unchanged without an id (an empty id means "none", as for EventSource).
 */
export function withLastEventId(item: Json, id: string | undefined): Json {
  if (!id) return item;
  const key = isObject(item.http) ? "http" : isObject(item.graphql) ? "graphql" : null;
  if (!key) return item;
  const block = item[key] as Json;
  const headers = (Array.isArray(block.headers) ? block.headers : []).filter((h) => !(isObject(h) && typeof h.name === "string" && h.name.toLowerCase() === "last-event-id"));
  return { ...item, [key]: { ...block, headers: [...headers, { name: "Last-Event-ID", value: id }] } };
}
