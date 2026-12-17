// Sending a request from an editor (HTTP and GraphQL): the request id to stop it with, the live
// response while it arrives (status and headers first, then server-sent events and progress) and
// the result. Events are folded into a mutable state and copied into React once per frame, so a
// fast event stream does not re-render per event.
import { useCallback, useEffect, useRef, useState } from "react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiSendArgs, ApiSendResult } from "../../types/api";
import { applySendEvent, liveSnapshot, liveStart, type LiveResponse } from "../../utils/apiLive";
import { useApiPane } from "./context";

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
  /** Stops the request; what arrived so far stays (`summary.aborted`). */
  stop: () => void;
}

export function useSender(tabId: string): Sender {
  const pane = useApiPane();
  const [sending, setSending] = useState<string | null>(null);
  const [result, setResult] = useState<ApiSendResult | null>(null);
  const [error, setError] = useState("");
  const [live, setLive] = useState<LiveResponse | null>(null);
  const [sent, setSent] = useState(0);
  const state = useRef<LiveResponse | null>(null);
  const frame = useRef(0);
  const sendingRef = useRef<string | null>(null);
  const mounted = useRef(true);

  const flush = useCallback(() => {
    frame.current = 0;
    if (mounted.current && state.current) setLive(liveSnapshot(state.current));
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (frame.current) cancelAnimationFrame(frame.current);
      // A tab closed while its request runs: stop it rather than leave it streaming.
      if (sendingRef.current) void apiBackend.cancel(pane.paneId, sendingRef.current).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = useCallback(
    async (args: Omit<ApiSendArgs, "requestId">) => {
      if (sendingRef.current) return null;
      const requestId = `${tabId}-${Date.now().toString(36)}`;
      sendingRef.current = requestId;
      const s = liveStart(Date.now());
      state.current = s;
      setLive(liveSnapshot(s));
      setSending(requestId);
      setError("");
      try {
        const r = await apiBackend.send(pane.paneId, { ...args, requestId }, (e) => {
          if (state.current !== s) return;
          applySendEvent(s, e, Date.now());
          if (!frame.current) frame.current = requestAnimationFrame(flush);
        });
        if (!mounted.current) return r;
        setResult(r);
        return r;
      } catch (e) {
        if (mounted.current) {
          setResult(null);
          setError(String(e));
        }
        return null;
      } finally {
        sendingRef.current = null;
        if (mounted.current) {
          if (frame.current) cancelAnimationFrame(frame.current);
          flush();
          setSending(null);
          setSent((n) => n + 1);
        }
      }
    },
    [pane.paneId, tabId, flush]
  );

  const stop = useCallback(() => {
    if (sendingRef.current) void apiBackend.cancel(pane.paneId, sendingRef.current).catch(() => undefined);
  }, [pane.paneId]);

  return { sending, result, error, live, sent, send, stop };
}
