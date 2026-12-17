// A GraphQL subscription over WebSocket: connects through the pane's route with the request's
// URL, headers and auth (`api_ws_connect`), offering graphql-transport-ws and the older
// subscriptions-transport-ws (`graphql-ws`); the server's choice decides the messages. Sends
// connection_init, subscribes (`subscribe` / `start`) after the ack, answers pings, and logs what
// goes each way (connection_init, subscribe, next / data / error / complete, pings) in the shared
// message log. The connection goes to the pane's console too.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiBackend } from "../../services/apiBackend";
import type { ApiRequestSettings, ApiWsEvent } from "../../types/api";
import { wsClosedEntry, wsFailedEntry, wsOpenEntry } from "../../utils/apiConsole";
import type { Json } from "../../utils/apiJson";
import { connectionInit, GQL_WS_LEGACY, GQL_WS_PROTOCOL, parseTransport, protocolOf, startMessage, stopMessages, subscribeMessage, subscriptionItem, type GqlWsProtocol } from "../../utils/apiGraphqlWire";
import { logEntry, utf8Length, type LogState } from "../../utils/apiMessages";
import { requestDisplayName } from "../../utils/apiUx";
import { routeText } from "../../utils/apiRoute";
import { wsEventEntry } from "../../utils/apiWs";
import { useMessageLog } from "./MessageLog";
import { useApiPane } from "./context";

export type SubscriptionState = "idle" | "connecting" | "subscribing" | "open" | "closed";

export interface GqlSubscription {
  state: SubscriptionState;
  log: LogState;
  clear: () => void;
  startedAt: number;
  /** Why it ended (close code / reason, or an error). */
  ended: string;
  /** `requestSettings`: an unsaved request's own settings (its proxy), instead of `nexterm.json`'s. */
  start: (doc: Json, path: string, query: string, variables: string, operationName?: string, requestSettings?: ApiRequestSettings) => Promise<void>;
  stop: () => void;
}

const SUB_ID = "1";

/** A protocol message as a log entry (`kind` sent / received, named by its `type`). */
function wireEntry(kind: "sent" | "received", text: string, type: string, payload?: unknown) {
  return logEntry({ kind, format: "text", text, size: utf8Length(text), name: type, json: payload });
}

export function useGqlSubscription(): GqlSubscription {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [state, setState] = useState<SubscriptionState>("idle");
  const [startedAt, setStartedAt] = useState(0);
  const [ended, setEnded] = useState("");
  const { log, push, clear, skipped } = useMessageLog();
  const conn = useRef<string | null>(null);
  // The handshake in progress, so stopping cancels it.
  const connecting = useRef<string | null>(null);
  // The protocol the server picked.
  const protocol = useRef<GqlWsProtocol>("transport");
  const gen = useRef(0);

  /** Sends a protocol message and logs it. */
  const sendWire = useCallback(
    (id: string, text: string, type: string) =>
      apiBackend.wsSend(id, "json", text).then(
        (s) => push(wireEntry("sent", s.text, type)),
        (err) => {
          push(logEntry({ kind: "error", text: String(err) }), true);
          throw err;
        }
      ),
    [push]
  );

  const close = useCallback(
    (id: string | null) => {
      const c = connecting.current;
      connecting.current = null;
      if (c) void apiBackend.cancel(pane.paneId, c).catch(() => undefined);
      if (!id) return;
      const proto = protocol.current;
      void (async () => {
        for (const m of stopMessages(SUB_ID, proto)) await apiBackend.wsSend(id, "json", m).catch(() => undefined);
        await apiBackend.wsClose(id, 1000, "").catch(() => undefined);
      })();
    },
    [pane.paneId]
  );

  useEffect(
    () => () => {
      gen.current++;
      close(conn.current);
    },
    [close]
  );

  const start = useCallback(
    async (doc: Json, path: string, query: string, variables: string, operationName?: string, requestSettings?: ApiRequestSettings) => {
      close(conn.current);
      conn.current = null;
      const g = ++gen.current;
      clear();
      setEnded("");
      setStartedAt(Date.now());
      setState("connecting");
      const request = requestDisplayName(pane.snapshot.tree, path, doc);
      let url = "";
      const onEvent = (e: ApiWsEvent) => {
        if (g !== gen.current) return;
        const id = conn.current;
        switch (e.type) {
          case "message": {
            if (e.kind !== "text") {
              push(wsEventEntry(e));
              return;
            }
            const m = parseTransport(e.data);
            const payload = m.type === "next" || m.type === "error" ? m.payload : undefined;
            if (m.type === "error") push(logEntry({ at: e.at, kind: "error", text: e.data, size: e.size, name: "error", json: payload }), true);
            else push(logEntry({ at: e.at, kind: "received", format: "text", text: e.data, size: e.size, name: m.type === "other" ? undefined : m.type, json: payload }));
            if (m.type === "connection_ack") {
              setState("subscribing");
              const legacy = protocol.current === "legacy";
              const msg = legacy ? startMessage(SUB_ID, query, variables, operationName) : subscribeMessage(SUB_ID, query, variables, operationName);
              if (id)
                void sendWire(id, msg, legacy ? "start" : "subscribe").then(
                  () => g === gen.current && setState("open"),
                  () => undefined
                );
            } else if (m.type === "ka") {
              // Keep-alive of the older protocol (logged above).
            } else if (m.type === "ping") {
              if (id) void sendWire(id, JSON.stringify({ type: "pong" }), "pong").catch(() => undefined);
            } else if (m.type === "complete") {
              push(logEntry({ kind: "info", text: "", marker: { key: "complete" } }));
              close(id);
            }
            return;
          }
          case "closed":
            push(wsEventEntry(e), true);
            setEnded(`${e.code}${e.reason ? ` ${e.reason}` : ""}`);
            setState("closed");
            conn.current = null;
            pane.console?.push([wsClosedEntry(request, url, `${e.code}${e.reason ? ` ${e.reason}` : ""}`, t("api.paneConsole.ws.closed"), e.code === 1000)]);
            return;
          default:
            push(wsEventEntry(e), e.type === "error");
            return;
        }
      };
      const connectId = `gql-${g}-${Date.now().toString(36)}`;
      connecting.current = connectId;
      try {
        const r = await apiBackend.wsConnect(
          pane.paneId,
          { root: pane.root, path, item: subscriptionItem(doc), environment: pane.environment || undefined, connectId, requestSettings },
          onEvent,
          (count) => g === gen.current && skipped(count)
        );
        if (connecting.current === connectId) connecting.current = null;
        if (g !== gen.current) {
          void apiBackend.wsClose(r.id, 1000, "").catch(() => undefined);
          return;
        }
        conn.current = r.id;
        url = r.info.url;
        pane.console?.push([wsOpenEntry(request, r.info, t("api.paneConsole.ws.connectTime"), (raw) => routeText(t, raw))]);
        push(logEntry({ kind: "open", text: r.info.url }), true);
        protocol.current = protocolOf(r.info.subprotocol);
        const sp = r.info.subprotocol?.trim().toLowerCase();
        if (sp && sp !== GQL_WS_PROTOCOL && sp !== GQL_WS_LEGACY) push(logEntry({ kind: "error", text: `subprotocol: ${r.info.subprotocol}` }));
        else if (protocol.current === "legacy") push(logEntry({ kind: "info", text: `subprotocol: ${GQL_WS_LEGACY} (subscriptions-transport-ws)` }));
        await sendWire(r.id, connectionInit(), "connection_init");
      } catch (e) {
        if (connecting.current === connectId) connecting.current = null;
        if (g !== gen.current) return;
        if (!conn.current) pane.console?.push([wsFailedEntry(request, url || path, String(e))]);
        setEnded(String(e));
        setState("closed");
      }
    },
    [pane.paneId, pane.root, pane.environment, pane.snapshot, pane.console, close, push, clear, skipped, sendWire, t]
  );

  const stop = useCallback(() => {
    gen.current++;
    const id = conn.current;
    conn.current = null;
    close(id);
    setState("closed");
  }, [close]);

  return { state, log, clear, startedAt, ended, start, stop };
}
