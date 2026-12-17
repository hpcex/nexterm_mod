// A response while it arrives (`apiBackend.send`'s events: status and headers, server-sent
// events, the text of a text body, bytes received) and the script results of a finished one, as
// the response viewer shows them. Server-sent events are message log entries (`MessageLog`).
// Pure, for tests; the batching into React state is in `components/api/useSender.ts`.
import type { ApiLogEntry, ApiRunSummary, ApiSendEvent } from "../types/api";
import { logEntry, MAX_LOG, utf8Length, type LogEntry, type LogState } from "./apiMessages";

/** Server-sent events kept per response; older ones are dropped (and counted). */
export const LIVE_EVENT_CAP = MAX_LOG;

export interface LiveResponse {
  startedAt: number;
  /** Set once the status line and headers arrived. */
  status?: number;
  headers: [string, string][];
  /** The body is `text/event-stream` (stays set across reconnects). */
  sse: boolean;
  /** The latest attempt's response is `text/event-stream` (reset by a reconnect). */
  attemptSse?: boolean;
  received: number;
  /** Server-sent events and markers (skipped, reconnects), oldest first. */
  events: LogEntry[];
  /** Entries dropped from the front of `events` (the list is capped). */
  dropped: number;
  /** Events received in all (dropped and skipped ones included). */
  eventCount: number;
  /** The start of a text body as it arrives. */
  text: string;
  /** Only the start of the body is shown while it arrives. */
  textCut: boolean;
  /** For reconnecting: the stream's last event ID (`""` after a reset) and reconnection time. */
  lastId?: string;
  retryMs?: number;
  /** `seq` of the last event batch (acknowledged with `apiBackend.streamAck`). */
  seq: number;
  /** A reconnect is being made (attempt number). */
  reconnecting?: number;
}

export function liveStart(now: number): LiveResponse {
  return { startedAt: now, headers: [], sse: false, received: 0, events: [], dropped: 0, eventCount: 0, text: "", textCut: false, seq: 0 };
}

function trim(state: LiveResponse, cap: number) {
  if (state.events.length > cap + Math.max(16, cap >> 3)) {
    const cut = state.events.length - cap;
    state.events.splice(0, cut);
    state.dropped += cut;
  }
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
      state.sse = state.sse || e.sse;
      state.attemptSse = e.sse;
      state.reconnecting = undefined;
      break;
    case "sse":
      for (const ev of e.events) {
        if ("type" in ev && ev.type === "skipped") {
          state.events.push(logEntry({ at, kind: "info", text: "", marker: { key: "skipped", count: ev.count } }));
          state.eventCount += ev.count;
          continue;
        }
        const s = ev as Exclude<typeof ev, { type: "skipped" }>;
        // An SSE "message" event has no `event:` line.
        state.events.push(logEntry({ at, kind: "received", format: "text", text: s.data, size: utf8Length(s.data), name: s.event || "message", eventId: s.id }));
        state.eventCount++;
      }
      trim(state, cap);
      if (e.seq > state.seq) state.seq = e.seq;
      if (e.lastId !== undefined) state.lastId = e.lastId;
      if (e.retry !== undefined) state.retryMs = e.retry;
      break;
    case "body":
      state.text += e.text;
      if (e.cut) state.textCut = true;
      break;
    case "progress":
      state.received = Math.max(state.received, e.received);
      break;
  }
}

/** The state before reconnect `attempt`: the events stay (with a marker), the rest starts over. */
export function liveReconnect(state: LiveResponse, attempt: number, at: number): void {
  state.status = undefined;
  state.attemptSse = undefined;
  state.headers = [];
  state.received = 0;
  state.text = "";
  state.textCut = false;
  state.reconnecting = attempt;
  state.events.push(logEntry({ at, kind: "info", text: "", marker: { key: "reconnect", attempt, lastId: state.lastId || undefined } }));
}

/** A copy for React (the event list trimmed to `cap`). */
export function liveSnapshot(state: LiveResponse, cap = LIVE_EVENT_CAP): LiveResponse {
  const over = Math.max(0, state.events.length - cap);
  return { ...state, headers: state.headers, events: over ? state.events.slice(over) : state.events.slice(), dropped: state.dropped + over };
}

/** The events as a message log. */
export function liveLog(live: LiveResponse): LogState {
  return { entries: live.events, dropped: live.dropped, sent: 0, received: live.eventCount };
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
