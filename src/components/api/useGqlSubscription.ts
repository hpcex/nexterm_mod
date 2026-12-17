// A GraphQL subscription over WebSocket (graphql-transport-ws): connects through the pane's
// route with the request's URL, headers and auth (`api_ws_connect`), sends connection_init,
// subscribes after the ack, answers pings, and lists what arrives (next / error / complete) like
// server-sent events.
import { useCallback, useEffect, useRef, useState } from "react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiWsEvent } from "../../types/api";
import type { Json } from "../../utils/apiJson";
import { completeMessage, connectionInit, parseTransport, subscribeMessage, subscriptionItem } from "../../utils/apiGraphqlWire";
import { LIVE_EVENT_CAP, type LiveEvent } from "../../utils/apiLive";
import { useApiPane } from "./context";

export type SubscriptionState = "idle" | "connecting" | "subscribing" | "open" | "closed";

export interface GqlSubscription {
  state: SubscriptionState;
  events: LiveEvent[];
  dropped: number;
  startedAt: number;
  /** Why it ended (close code / reason, or an error). */
  ended: string;
  start: (doc: Json, path: string, query: string, variables: string, operationName?: string) => Promise<void>;
  stop: () => void;
}

const SUB_ID = "1";

export function useGqlSubscription(): GqlSubscription {
  const pane = useApiPane();
  const [state, setState] = useState<SubscriptionState>("idle");
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [dropped, setDropped] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [ended, setEnded] = useState("");
  const conn = useRef<string | null>(null);
  // The handshake in progress, so stopping cancels it.
  const connecting = useRef<string | null>(null);
  const gen = useRef(0);
  const buffer = useRef<LiveEvent[]>([]);
  const frame = useRef(0);

  const flush = useCallback(() => {
    frame.current = 0;
    const add = buffer.current;
    buffer.current = [];
    if (!add.length) return;
    setEvents((list) => {
      const next = list.concat(add);
      if (next.length <= LIVE_EVENT_CAP) return next;
      setDropped((d) => d + next.length - LIVE_EVENT_CAP);
      return next.slice(next.length - LIVE_EVENT_CAP);
    });
  }, []);
  const push = useCallback(
    (event: string, data: string) => {
      buffer.current.push({ at: Date.now(), event, data });
      if (!frame.current) frame.current = requestAnimationFrame(flush);
    },
    [flush]
  );

  const close = useCallback((id: string | null) => {
    const c = connecting.current;
    connecting.current = null;
    if (c) void apiBackend.cancel(pane.paneId, c).catch(() => undefined);
    if (!id) return;
    void apiBackend.wsSend(id, "json", completeMessage(SUB_ID)).catch(() => undefined);
    void apiBackend.wsClose(id, 1000, "").catch(() => undefined);
  }, [pane.paneId]);

  useEffect(
    () => () => {
      gen.current++;
      if (frame.current) cancelAnimationFrame(frame.current);
      close(conn.current);
    },
    [close]
  );

  const start = useCallback(
    async (doc: Json, path: string, query: string, variables: string, operationName?: string) => {
      close(conn.current);
      conn.current = null;
      const g = ++gen.current;
      buffer.current = [];
      setEvents([]);
      setDropped(0);
      setEnded("");
      setStartedAt(Date.now());
      setState("connecting");
      const onEvent = (e: ApiWsEvent) => {
        if (g !== gen.current) return;
        const id = conn.current;
        switch (e.type) {
          case "message": {
            if (e.kind !== "text") {
              push("binary", e.data);
              return;
            }
            const m = parseTransport(e.data);
            if (m.type === "connection_ack") {
              setState("subscribing");
              if (id) void apiBackend.wsSend(id, "json", subscribeMessage(SUB_ID, query, variables, operationName)).then(
                () => g === gen.current && setState("open"),
                (err) => push("error", String(err))
              );
            } else if (m.type === "ping") {
              if (id) void apiBackend.wsSend(id, "json", JSON.stringify({ type: "pong" })).catch(() => undefined);
            } else if (m.type === "next" || m.type === "error") {
              push(m.type, JSON.stringify(m.payload));
            } else if (m.type === "complete") {
              push("complete", "");
              close(id);
            } else if (m.type === "other") {
              push("message", m.raw);
            }
            return;
          }
          case "closed":
            if (frame.current) cancelAnimationFrame(frame.current);
            flush();
            setEnded(`${e.code}${e.reason ? ` ${e.reason}` : ""}`);
            setState("closed");
            conn.current = null;
            return;
          case "error":
            push("error", e.message);
            return;
          default:
            return;
        }
      };
      const connectId = `gql-${g}-${Date.now().toString(36)}`;
      connecting.current = connectId;
      try {
        const r = await apiBackend.wsConnect(pane.paneId, { root: pane.root, path, item: subscriptionItem(doc), environment: pane.environment || undefined, connectId }, onEvent);
        if (connecting.current === connectId) connecting.current = null;
        if (g !== gen.current) {
          void apiBackend.wsClose(r.id, 1000, "").catch(() => undefined);
          return;
        }
        conn.current = r.id;
        if (r.info.subprotocol && r.info.subprotocol !== "graphql-transport-ws") push("error", `subprotocol: ${r.info.subprotocol}`);
        await apiBackend.wsSend(r.id, "json", connectionInit());
      } catch (e) {
        if (connecting.current === connectId) connecting.current = null;
        if (g !== gen.current) return;
        setEnded(String(e));
        setState("closed");
      }
    },
    [pane.paneId, pane.root, pane.environment, close, push, flush]
  );

  const stop = useCallback(() => {
    gen.current++;
    const id = conn.current;
    conn.current = null;
    close(id);
    if (frame.current) cancelAnimationFrame(frame.current);
    flush();
    setState("closed");
  }, [close, flush]);

  return { state, events, dropped, startedAt, ended, start, stop };
}
