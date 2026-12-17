// A response while it arrives (`apiBackend.send`'s events: status and headers, server-sent
// events, bytes received) and the script results of a finished one, as the response viewer shows
// them. Pure, for tests; the batching into React state is in `components/api/useSender.ts`.
import type { ApiLogEntry, ApiRunSummary, ApiSendEvent } from "../types/api";

/** Server-sent events kept per response; older ones are dropped (and counted). */
export const LIVE_EVENT_CAP = 5000;

export interface LiveEvent {
  /** Unix milliseconds when it arrived. */
  at: number;
  event: string;
  data: string;
  id?: string;
}

export interface LiveResponse {
  startedAt: number;
  /** Set once the status line and headers arrived. */
  status?: number;
  headers: [string, string][];
  /** The body is `text/event-stream`. */
  sse: boolean;
  received: number;
  events: LiveEvent[];
  /** Events dropped from the front of `events` (the list is capped). */
  dropped: number;
}

export function liveStart(now: number): LiveResponse {
  return { startedAt: now, headers: [], sse: false, received: 0, events: [], dropped: 0 };
}

/**
 * Applies one event to `state` in place (events can arrive by the thousand; the caller copies the
 * state into React once per frame). Trims the event list in chunks so pushing stays cheap.
 */
export function applySendEvent(state: LiveResponse, e: ApiSendEvent, at: number, cap = LIVE_EVENT_CAP): void {
  switch (e.type) {
    case "start":
      state.status = e.status;
      state.headers = e.headers;
      state.sse = e.sse;
      break;
    case "sse":
      // An SSE "message" event has no `event:` line.
      state.events.push({ at, event: e.event.event || "message", data: e.event.data, id: e.event.id });
      if (state.events.length > cap + Math.max(16, cap >> 3)) {
        const cut = state.events.length - cap;
        state.events.splice(0, cut);
        state.dropped += cut;
      }
      break;
    case "progress":
      state.received = Math.max(state.received, e.received);
      break;
  }
}

/** A copy for React (the event list trimmed to `cap`). */
export function liveSnapshot(state: LiveResponse, cap = LIVE_EVENT_CAP): LiveResponse {
  const over = Math.max(0, state.events.length - cap);
  return { ...state, headers: state.headers, events: over ? state.events.slice(over) : state.events.slice(), dropped: state.dropped + over };
}

/** Distinct event names, in order of first appearance. */
export function eventNames(events: LiveEvent[]): string[] {
  const seen = new Set<string>();
  for (const e of events) seen.add(e.event);
  return [...seen];
}

/** Events whose name is `name` (all for "") and whose name, id or data contains `query`. */
export function filterEvents(events: LiveEvent[], query: string, name = ""): LiveEvent[] {
  const q = query.trim().toLowerCase();
  if (!q && !name) return events;
  return events.filter((e) => (!name || e.event === name) && (!q || e.event.toLowerCase().includes(q) || e.data.toLowerCase().includes(q) || (e.id ?? "").toLowerCase().includes(q)));
}

/** The event's data as JSON when it is JSON (most streaming APIs send JSON). */
export function eventJson(data: string): { ok: true; value: unknown } | { ok: false } {
  const t = data.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    return { ok: false };
  }
}

/** The events as an SSE text stream (for copying). */
export function eventsToText(events: LiveEvent[]): string {
  return events
    .map((e) => {
      const lines: string[] = [];
      if (e.event !== "message") lines.push(`event: ${e.event}`);
      if (e.id !== undefined) lines.push(`id: ${e.id}`);
      for (const l of e.data.split("\n")) lines.push(`data: ${l}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/** Passed and failed counts of tests and assertions. */
export function testCounts(summary: Pick<ApiRunSummary, "tests" | "assertions"> | undefined): { total: number; failed: number } {
  const all = [...(summary?.tests ?? []), ...(summary?.assertions ?? [])];
  return { total: all.length, failed: all.filter((x) => !x.passed).length };
}

export const LOG_PHASES: ApiLogEntry["phase"][] = ["before-request", "after-response", "tests"];

/** Console lines of one phase ("" for all) and at least one of `levels` (all when empty). */
export function filterLogs(logs: ApiLogEntry[], phase: string, levels: string[] = []): ApiLogEntry[] {
  return logs.filter((l) => (!phase || l.phase === phase) && (!levels.length || levels.includes(l.level)));
}
