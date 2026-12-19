// Sending a request from an editor (HTTP and GraphQL): the request id to stop it with, the live
// response while it arrives (status and headers first, then the body text, server-sent events and
// progress) and the result. Events are folded into a mutable state and copied into React once per
// frame, so a fast event stream does not re-render per event; handled event batches are
// acknowledged (flow control, `utils/apiFlow.ts`). An event stream can reconnect by itself
// (`utils/apiSse.ts`): the events stay listed and the request goes again with `Last-Event-ID`.
// Every send goes to the pane's console too.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiBackend } from "../../services/apiBackend";
import type { ApiSendArgs, ApiSendResult } from "../../types/api";
import { sendEntries, type ConsoleWords } from "../../utils/apiConsole";
import { createAcker } from "../../utils/apiFlow";
import type { Json } from "../../utils/apiJson";
import { applySendEvent, liveReconnect, liveSnapshot, liveStart, type LiveResponse } from "../../utils/apiLive";
import { bodyKind, decodeText, formatBytes, headerValue } from "../../utils/apiResponse";
import { reconnectDelay, shouldReconnect, SSE_MAX_FAILURES, withLastEventId } from "../../utils/apiSse";
import { requestDisplayName } from "../../utils/apiUx";
import { routeText } from "../../utils/apiRoute";
import { useApiPane } from "./context";
import type { SseControls } from "./ResponseView";

const AUTO_KEY = "nexterm.api.sseReconnect";
/** Bytes of a response body copied into the console. */
const CONSOLE_BODY_BYTES = 4096;

export interface Sender {
  /** Request id while sending. */
  sending: string | null;
  result: ApiSendResult | null;
  /** The send command itself failed. */
  error: string;
  /** The response as it arrived (kept after it finished: server-sent events stay listed). */
  live: LiveResponse | null;
  /** Bumped after every send (variables may have changed). */
  sent: number;
  send: (args: Omit<ApiSendArgs, "requestId">) => Promise<ApiSendResult | null>;
  /** Stops the request (what arrived so far stays) and any reconnecting. */
  stop: () => void;
  /** Reconnecting of event streams. */
  sse: SseControls;
}

export function useSender(tabId: string): Sender {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [sending, setSending] = useState<string | null>(null);
  const [result, setResult] = useState<ApiSendResult | null>(null);
  const [error, setError] = useState("");
  const [live, setLive] = useState<LiveResponse | null>(null);
  const [sent, setSent] = useState(0);
  const [auto, setAutoState] = useState(() => {
    try {
      return localStorage.getItem(AUTO_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [pending, setPending] = useState<{ at: number; attempt: number } | null>(null);
  const [gaveUp, setGaveUp] = useState(0);
  const state = useRef<LiveResponse | null>(null);
  const frame = useRef(0);
  const sendingRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const autoRef = useRef(auto);
  autoRef.current = auto;
  /** The send being reconnected: its arguments, attempts so far, attempts in a row without events. */
  const stream = useRef<{ args: Omit<ApiSendArgs, "requestId">; attempt: number; failures: number; stopped: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The latest `reconnect` (the timer calls it). */
  const reconnectRef = useRef<() => Promise<void>>(async () => undefined);
  const paneRef = useRef(pane);
  paneRef.current = pane;

  const words = useCallback(
    (): ConsoleWords => ({
      more: (count) => t("api.paneConsole.words.more", { count }),
      binary: (size) => t("api.paneConsole.words.binary", { size }),
      file: (path) => t("api.paneConsole.words.file", { path }),
      events: (count) => t("api.paneConsole.words.events", { count }),
      stopped: t("api.paneConsole.words.stopped"),
      reused: t("api.paneConsole.words.reused"),
      phase: (k) => (k === "total" ? t("api.paneConsole.words.total") : t(`api.timeline.phase.${k}`)),
      route: (raw) => routeText(t, raw),
    }),
    [t]
  );

  const flush = useCallback(() => {
    frame.current = 0;
    if (mounted.current && state.current) setLive(liveSnapshot(state.current));
  }, []);

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimer();
      if (frame.current) cancelAnimationFrame(frame.current);
      // A tab closed while its request runs: stop it rather than leave it streaming.
      if (sendingRef.current) void apiBackend.cancel(pane.paneId, sendingRef.current).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The request's console entries (with the start of a text body). */
  const record = useCallback(
    async (args: Omit<ApiSendArgs, "requestId">, r: ApiSendResult, s: LiveResponse) => {
      const p = paneRef.current;
      if (!p.console) return;
      const request = requestDisplayName(p.snapshot.tree, args.path, args.item as Json | undefined);
      let responseBody = "";
      const ct = headerValue(r.summary.headers, "content-type");
      if (r.responseId && r.summary.bodySize > 0 && !s.sse && r.charset) {
        try {
          const head = new Uint8Array(await apiBackend.responseBody(r.responseId, 0, CONSOLE_BODY_BYTES));
          const kind = bodyKind(ct, head);
          if (kind !== "binary" && kind !== "image") {
            responseBody = decodeText(head, r.charset.name);
            if (r.summary.bodySize > head.length) responseBody += `\n… (${formatBytes(r.summary.bodySize)})`;
          }
        } catch {
          /* the body expired; the console shows the rest */
        }
      }
      p.console.push(sendEntries({ request, summary: r.summary, responseBody, events: s.sse ? s.eventCount : undefined, words: words() }));
    },
    [words]
  );

  /** One attempt (the first send, or a reconnect of an event stream). */
  const attempt = useCallback(
    async (args: Omit<ApiSendArgs, "requestId">, s: LiveResponse): Promise<ApiSendResult | null> => {
      const requestId = `${tabId}-${Date.now().toString(36)}`;
      sendingRef.current = requestId;
      setSending(requestId);
      setError("");
      const acker = createAcker((id, seq) => apiBackend.streamAck(id, seq), undefined, requestId);
      let r: ApiSendResult | null = null;
      try {
        r = await apiBackend.send(pane.paneId, { ...args, requestId }, (e) => {
          if (state.current !== s) return;
          applySendEvent(s, e, Date.now());
          if (e.type === "sse") acker.saw(e.seq);
          if (!frame.current) frame.current = requestAnimationFrame(flush);
        });
        if (mounted.current) setResult(r);
        void record(args, r, s);
      } catch (e) {
        if (mounted.current) {
          setResult(null);
          setError(String(e));
        }
      } finally {
        sendingRef.current = null;
        if (mounted.current) {
          if (frame.current) cancelAnimationFrame(frame.current);
          flush();
          setSending(null);
          setSent((n) => n + 1);
        }
      }
      return r;
    },
    [pane.paneId, tabId, flush, record]
  );

  /** After an attempt: reconnect an event stream when that is on and it makes sense. */
  const afterAttempt = useCallback(
    (s: LiveResponse, r: ApiSendResult | null, eventsBefore: number) => {
      const st = stream.current;
      if (!st || state.current !== s || !mounted.current) return;
      const isStream = Boolean(s.attemptSse) && s.status === 200;
      const got = s.eventCount > eventsBefore;
      st.failures = got ? 0 : st.failures + 1;
      const go =
        autoRef.current &&
        shouldReconnect({
          stopped: st.stopped || Boolean(r?.summary.aborted),
          wasStream: s.sse,
          stream: isStream,
          responded: s.status !== undefined || r?.summary.status !== undefined,
        });
      if (!go) return;
      if (st.failures >= SSE_MAX_FAILURES) {
        setGaveUp(st.failures);
        return;
      }
      const delay = reconnectDelay(s.retryMs, st.failures);
      setPending({ at: Date.now() + delay, attempt: st.attempt + 1 });
      timer.current = setTimeout(() => void reconnectRef.current(), delay);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const reconnect = useCallback(async () => {
    clearTimer();
    setPending(null);
    const st = stream.current;
    const s = state.current;
    if (!st || !s || st.stopped || sendingRef.current || !mounted.current) return;
    st.attempt++;
    liveReconnect(s, st.attempt, Date.now());
    flush();
    const before = s.eventCount;
    const item = st.args.item as Json | undefined;
    const r = await attempt({ ...st.args, item: item ? withLastEventId(item, s.lastId) : item }, s);
    afterAttempt(s, r, before);
  }, [attempt, afterAttempt, flush]);
  reconnectRef.current = reconnect;

  const send = useCallback(
    async (args: Omit<ApiSendArgs, "requestId">) => {
      if (sendingRef.current) return null;
      clearTimer();
      setPending(null);
      setGaveUp(0);
      const s = liveStart(Date.now());
      state.current = s;
      setLive(liveSnapshot(s));
      // Reconnecting needs the request as sent (unsaved edits included).
      stream.current = { args, attempt: 0, failures: 0, stopped: false };
      const r = await attempt(args, s);
      afterAttempt(s, r, 0);
      return r;
    },
    [attempt, afterAttempt]
  );

  const cancelReconnect = useCallback(() => {
    clearTimer();
    setPending(null);
    if (stream.current) stream.current.stopped = true;
  }, []);

  const stop = useCallback(() => {
    cancelReconnect();
    if (sendingRef.current) void apiBackend.cancel(pane.paneId, sendingRef.current).catch(() => undefined);
  }, [pane.paneId, cancelReconnect]);

  const setAuto = useCallback(
    (on: boolean) => {
      setAutoState(on);
      autoRef.current = on;
      try {
        localStorage.setItem(AUTO_KEY, on ? "1" : "0");
      } catch {
        /* a convenience */
      }
      if (!on) cancelReconnect();
      else if (stream.current) stream.current.stopped = false;
    },
    [cancelReconnect]
  );

  const sse: SseControls = { auto, setAuto, pending, gaveUp, reconnectNow: () => void reconnect(), cancel: cancelReconnect };
  return { sending, result, error, live, sent, send, stop, sse };
}
