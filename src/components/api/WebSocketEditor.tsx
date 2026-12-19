// The WebSocket request editor (OpenCollection `info.type: websocket`): URL bar with connect /
// disconnect / ping, the message composer with saved messages, Headers, Auth, Vars, Settings
// (connect timeout, automatic ping) and Docs; on the other side the message log and the
// handshake. Ctrl+Enter connects (and sends once connected), Ctrl+S saves, Ctrl+Shift+S saves as.
// The connection belongs to the tab: closing it (or the pane) closes the connection.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Copy, CopyPlus, Loader2, Lock, Plug, Radio, RotateCw, Save, Send, ShieldAlert, Square, TerminalSquare, Unplug } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiWsConnectInfo, ApiWsEvent } from "../../types/api";
import { authKind } from "../../utils/apiAuth";
import { getIn, isObject, list, setIn, setList, str, type Json } from "../../utils/apiJson";
import { COMMON_HEADERS, type KvRow } from "../../utils/apiKv";
import { logEntry, selectedMessage, type MessageVariant } from "../../utils/apiMessages";
import { formatMs } from "../../utils/apiResponse";
import { wsCloseName, wsEventEntry, wsPayload, wsVariantsFromFile, wsVariantsToFile } from "../../utils/apiWs";
import { wsClosedEntry, wsFailedEntry, wsOpenEntry } from "../../utils/apiConsole";
import { requestDisplayName, requestSettingsArg } from "../../utils/apiUx";
import { AuthEditor } from "./AuthEditor";
import { VarIndexContext, useApiPane, type RequestEditorProps } from "./context";
import { DocsEditor } from "./DocsEditor";
import { ConflictBanner, VariablesTable } from "./HttpEditor";
import { KvTable } from "./KvTable";
import { MessageComposer } from "./MessageComposer";
import { MessageLog, useMessageLog } from "./MessageLog";
import { MsSetting, TagsSetting, useInheritedAuth, useProtectedConfirm } from "./MessageShared";
import { useRequestActions, useRequestDocument, useRequestSplit } from "./useRequestEditor";
import { useRequestVars } from "./useRequestVars";
import { VarInput } from "./VarInput";
import { RequestProxySettings } from "./RequestProxySettings";
import { routeText } from "../../utils/apiRoute";
import { connectWaterfall, formatClock } from "../../utils/apiPerf";
import { HeadersView } from "./HeadersView";
import { PerfWaterfallView } from "./PerfView";
import "../../styles/api-streams.css";

type SubTab = "message" | "headers" | "auth" | "vars" | "settings" | "docs";
type RespTab = "messages" | "handshake";

const WS_TYPES = ["text", "json", "xml", "binary"] as const;
const WS_HEADERS = [...COMMON_HEADERS, "Sec-WebSocket-Protocol", "Sec-WebSocket-Extensions"];

type Phase = "idle" | "connecting" | "open" | "closing" | "closed" | "failed";

interface Conn {
  phase: Phase;
  info?: ApiWsConnectInfo;
  /** Close code and reason from the closed event. */
  code?: number;
  reason?: string;
  /** Connecting failed. */
  error?: string;
  openedAt?: number;
  closedAt?: number;
}

export const WebSocketEditor: React.FC<RequestEditorProps> = (props) => {
  const { path, visible } = props;
  const { t } = useTranslation();
  const pane = useApiPane();
  const d = useRequestDocument(props);
  const vars = useRequestVars(path, d.doc);
  const [sub, setSub] = useState<SubTab>("message");
  const [respTab, setRespTab] = useState<RespTab>("messages");
  const [conn, setConn] = useState<Conn>({ phase: "idle" });
  const [binError, setBinError] = useState<string | null>(null);
  const { log, push, clear, skipped } = useMessageLog();
  const confirmProtected = useProtectedConfirm();
  const split = useRequestSplit();
  const ro = pane.readOnly;
  // An unsaved request's own proxy goes with every command (else nexterm.json's by path).
  const own = requestSettingsArg(props.draft);

  // The current connection: events of older ones (and of one given up while connecting) are dropped.
  const gen = useRef(0);
  const connId = useRef<string | undefined>(undefined);
  const closedGen = useRef(-1);
  const mounted = useRef(true);
  // The handshake in progress, so giving up cancels it.
  const connecting = useRef<string | undefined>(undefined);
  const abandonConnect = () => {
    const c = connecting.current;
    connecting.current = undefined;
    if (c) void apiBackend.cancel(pane.paneId, c).catch(() => undefined);
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current++;
      abandonConnect();
      const id = connId.current;
      connId.current = undefined;
      if (id) void apiBackend.wsClose(id, 1001, "").catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doc = d.doc ?? {};
  const ws: Json = isObject(doc.websocket) ? doc.websocket : {};
  const url = str(ws.url);
  const headers = list<KvRow>(ws.headers);
  const runtime: Json = isObject(doc.runtime) ? doc.runtime : {};
  const settings: Json = isObject(doc.settings) ? doc.settings : {};
  const tags = list<string>(getIn(doc, ["info", "tags"]));
  const variants = wsVariantsFromFile(ws.message);
  const update = d.setDoc;
  const setWs = (key: string, value: unknown) => update((x) => setIn(x, ["websocket", key], value));
  const setVariants = (next: MessageVariant[]) => update((x) => setIn(x, ["websocket", "message"], wsVariantsToFile(next)));
  const inherited = useInheritedAuth(sub === "auth", ws.auth, path);
  const open = conn.phase === "open";
  const busy = conn.phase === "connecting" || conn.phase === "closing";

  // The pane's console gets the handshake, failures and the close.
  const requestName = () => requestDisplayName(pane.snapshot.tree, path, d.doc);
  const connUrl = useRef("");
  const onEvent = useCallback(
    (g: number, ev: ApiWsEvent) => {
      if (g !== gen.current) return;
      const entry = wsEventEntry(ev);
      if (ev.type === "closed") {
        closedGen.current = g;
        connId.current = undefined;
        setConn((c) => ({ ...c, phase: "closed", code: ev.code, reason: ev.reason, closedAt: ev.at }));
        push(entry, true);
        pane.console?.push([wsClosedEntry(requestName(), connUrl.current || url, entry.text, t("api.paneConsole.ws.closed"), ev.code === 1000)]);
      } else push(entry, ev.type === "error");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [push, pane.console, url, t]
  );

  const connect = async () => {
    if (!d.doc || conn.phase === "connecting" || conn.phase === "open" || conn.phase === "closing") return;
    if (!url.trim()) {
      pane.toast(t("api.ws.noUrl"));
      return;
    }
    if (!(await confirmProtected(t("api.ws.protectedMessage", { env: pane.environment }), t("api.ws.connect")))) return;
    const g = ++gen.current;
    setConn({ phase: "connecting" });
    const connectId = `ws-${g}-${Date.now().toString(36)}`;
    connecting.current = connectId;
    try {
      const r = await apiBackend.wsConnect(
        pane.paneId,
        { root: pane.root, path, item: d.doc, environment: pane.environment || undefined, connectId, requestSettings: own },
        (ev) => onEvent(g, ev),
        (count) => g === gen.current && skipped(count)
      );
      if (g !== gen.current || !mounted.current) {
        // Given up while connecting (or the tab closed).
        void apiBackend.wsClose(r.id, 1000, "").catch(() => undefined);
        return;
      }
      const closedAlready = closedGen.current === g;
      if (!closedAlready) connId.current = r.id;
      connUrl.current = r.info.url;
      setConn((c) => (closedAlready ? { ...c, info: r.info } : { phase: "open", info: r.info, openedAt: Date.now() }));
      push(logEntry({ kind: "open", text: r.info.url }), true);
      pane.console?.push([wsOpenEntry(requestName(), r.info, t("api.paneConsole.ws.connectTime"), (raw) => routeText(t, raw))]);
    } catch (e) {
      if (g !== gen.current) return;
      setConn({ phase: "failed", error: String(e) });
      push(logEntry({ kind: "error", text: String(e) }), true);
      pane.console?.push([wsFailedEntry(requestName(), url, String(e))]);
    } finally {
      if (connecting.current === connectId) connecting.current = undefined;
    }
  };

  const disconnect = () => {
    if (conn.phase === "connecting") {
      // Gives up the handshake (a connection that still gets through is closed).
      gen.current++;
      abandonConnect();
      setConn({ phase: "idle" });
      return;
    }
    const id = connId.current;
    if (!id || conn.phase !== "open") return;
    setConn((c) => ({ ...c, phase: "closing" }));
    void apiBackend.wsClose(id, 1000, "").catch(() => undefined);
  };

  const send = async () => {
    const id = connId.current;
    if (!id || !open) {
      pane.toast(t("api.ws.notConnected"));
      return;
    }
    const v = selectedMessage(variants) ?? { type: "text" as const, data: "" };
    if (v.type === "binary" && binError) {
      pane.toast(binError);
      return;
    }
    const p = wsPayload(v);
    if (!p.ok) {
      pane.toast(t(`api.msg.binaryInvalid.${p.error}`));
      return;
    }
    try {
      const sent = await apiBackend.wsSend(id, p.kind, p.data);
      push(logEntry({ kind: "sent", format: p.kind === "binary" ? "binary" : "text", text: sent.text, size: sent.size }));
    } catch (e) {
      push(logEntry({ kind: "error", text: String(e) }), true);
    }
  };

  const ping = async () => {
    const id = connId.current;
    if (!id || !open) return;
    try {
      await apiBackend.wsPing(id);
      push(logEntry({ kind: "ping", text: "" }));
    } catch (e) {
      push(logEntry({ kind: "error", text: String(e) }), true);
    }
  };

  const actions = useRequestActions(props, d, () => {
    if (open) void send();
    else void connect();
  });

  if (d.error && !d.doc) {
    return (
      <div className="api-editor api-editor-error" style={{ display: visible ? "flex" : "none" }}>
        <div className="api-error-card">
          <AlertTriangle size={16} />
          <pre>{d.error}</pre>
        </div>
        <button type="button" className="btn-primary btn-sm" onClick={() => void d.reload()}>
          <RotateCw size={12} /> {t("api.conflict.reload")}
        </button>
      </div>
    );
  }
  if (!d.doc) {
    return (
      <div className="api-editor api-resp-center" style={{ display: visible ? "flex" : "none" }}>
        <Loader2 size={16} className="spin" />
      </div>
    );
  }

  const authNow = authKind(ws.auth);
  const subTabs: [SubTab, string, number | boolean][] = [
    ["message", t("api.ws.tab.message"), variants.length > 1 ? variants.length : variants.some((v) => v.data.trim())],
    ["headers", t("api.req.headers"), headers.filter((h) => !h.disabled).length],
    ["auth", t("api.req.auth"), authNow !== "none" && authNow !== "inherit"],
    ["vars", t("api.req.vars"), list(runtime.variables).length],
    ["settings", t("api.req.settings"), false],
    ["docs", t("api.req.docs"), Boolean(str(doc.docs).trim())],
  ];

  return (
    <VarIndexContext.Provider value={vars}>
      <div className="api-editor" style={{ display: visible ? "flex" : "none" }}>
        {d.conflict && <ConflictBanner kind={d.conflict} onReload={() => void d.reload()} onKeep={d.keepMine} onOverwrite={() => void d.save(true)} />}
        <div className="api-urlbar">
          <span className="api-stream-proto api-m-websocket">WS</span>
          <VarInput className="api-url" value={url} onChange={(v) => setWs("url", v)} readOnly={ro} placeholder={t("api.ws.urlPlaceholder")} />
          {conn.phase === "connecting" ? (
            <button type="button" className="btn-ghost btn-sm api-send" onClick={disconnect}>
              <Square size={12} /> {t("api.ws.cancel")}
            </button>
          ) : open || conn.phase === "closing" ? (
            <button type="button" className="btn-danger btn-sm api-send" disabled={conn.phase === "closing"} onClick={disconnect}>
              <Unplug size={12} /> {t("api.ws.disconnect")}
            </button>
          ) : (
            <button type="button" className="btn-primary btn-sm api-send" onClick={() => void connect()} title={`${t("api.ws.connect")} (Ctrl+Enter)`}>
              <Plug size={12} /> {t("api.ws.connect")}
            </button>
          )}
          <button type="button" className="btn-ghost btn-sm" title={t("api.ws.pingHint")} disabled={!open} onClick={() => void ping()}>
            <Radio size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={`${actions.unsaved ? t("apiUx.save.saveNew") : t("api.url.save")} (Ctrl+S)`} disabled={!actions.canSave} onClick={() => void actions.save()}>
            <Save size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={`${t("apiUx.save.saveAs")} (Ctrl+Shift+S)`} onClick={actions.saveAs}>
            <CopyPlus size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={t("apiLinks.command.copyWebsocat")} onClick={() => pane.copyCommand(path, "websocket", d.doc ?? undefined, own)}>
            <Copy size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={pane.runInTerminalLabel} onClick={() => pane.runInTerminal(path, "websocket", d.doc ?? undefined, own)}>
            <TerminalSquare size={13} />
          </button>
        </div>
        <div ref={split.boxRef} className={`api-split ${split.horizontal ? "horizontal" : "vertical"}`}>
          <div className="api-req" style={split.reqStyle}>
            <div className="api-subtabs">
              {subTabs.map(([k, label, n]) => (
                <button key={k} type="button" className={`api-subtab ${sub === k ? "active" : ""}`} onClick={() => setSub(k)}>
                  {label}
                  {typeof n === "number" ? n > 0 && <span className="api-count">{n}</span> : n && <span className="api-dot" />}
                </button>
              ))}
            </div>
            <div className="api-req-body">
              {sub === "message" && (
                <MessageComposer
                  variants={variants}
                  onChange={setVariants}
                  types={WS_TYPES}
                  defaultType="text"
                  readOnly={ro}
                  onBinaryError={setBinError}
                  placeholder={t("api.ws.messagePlaceholder")}
                  actions={
                    <button type="button" className="btn-primary btn-xs" disabled={!open} title={open ? `${t("api.ws.send")} (Ctrl+Enter)` : t("api.ws.notConnected")} onClick={() => void send()}>
                      <Send size={12} /> {t("api.ws.send")}
                    </button>
                  }
                />
              )}
              {sub === "headers" && (
                <div className="api-scroll">
                  <div className="api-muted api-section-hint">{t("api.ws.headersHint")}</div>
                  <KvTable rows={headers} onChange={(rows) => setWs("headers", rows.length ? rows : undefined)} suggestions={WS_HEADERS} description bulk readOnly={ro} />
                </div>
              )}
              {sub === "auth" && (
                <div className="api-scroll">
                  <AuthEditor auth={ws.auth} onChange={(a) => setWs("auth", a)} allowInherit inherited={inherited} readOnly={ro} />
                </div>
              )}
              {sub === "vars" && (
                <div className="api-scroll">
                  <div className="api-section-title">{t("api.vars.request")}</div>
                  <VariablesTable rows={list<KvRow>(runtime.variables)} onChange={(rows) => update((x) => setList(x, ["runtime", "variables"], rows))} readOnly={ro} />
                </div>
              )}
              {sub === "settings" && (
                <div className="api-scroll api-settings">
                  <MsSetting
                    label={t("api.ws.settings.timeout")}
                    hint={t("api.ws.settings.timeoutHint")}
                    value={settings.timeout}
                    readOnly={ro}
                    onChange={(ms) => update((x) => setIn(x, ["settings", "timeout"], ms))}
                  />
                  <MsSetting
                    label={t("api.ws.settings.keepAlive")}
                    hint={t("api.ws.settings.keepAliveHint")}
                    value={settings.keepAliveInterval}
                    readOnly={ro}
                    onChange={(ms) => update((x) => setIn(x, ["settings", "keepAliveInterval"], ms))}
                  />
                  <TagsSetting tags={tags} readOnly={ro} onChange={(next) => update((x) => setList(x, ["info", "tags"], next))} />
                  <RequestProxySettings path={path} readOnly={ro} draft={props.draft} />
                </div>
              )}
              {sub === "docs" && <DocsEditor value={str(doc.docs)} onChange={(text) => update((x) => setIn(x, ["docs"], text.trim() ? text : undefined))} readOnly={ro} />}
            </div>
          </div>
          <div className="api-splitter" onMouseDown={split.startDrag} />
          <div className="api-resp-pane">
            <div className="api-resp">
              <div className="api-resp-bar">
                <WsStatus conn={conn} />
                {conn.info && <span className="api-resp-meta" title={t("api.ws.handshake.connectTime")}>{formatMs(conn.info.connectMs)}</span>}
                {conn.info?.subprotocol && <span className="api-badge">{conn.info.subprotocol}</span>}
                {busy && <Loader2 size={13} className="spin" />}
              </div>
              <div className="api-subtabs">
                <button type="button" className={`api-subtab ${respTab === "messages" ? "active" : ""}`} onClick={() => setRespTab("messages")}>
                  {t("api.ws.tab.messages")}
                  {log.sent + log.received > 0 && <span className="api-count">{log.sent + log.received}</span>}
                </button>
                <button type="button" className={`api-subtab ${respTab === "handshake" ? "active" : ""}`} onClick={() => setRespTab("handshake")}>
                  {t("api.ws.tab.handshake")}
                </button>
              </div>
              {respTab === "messages" ? (
                <MessageLog
                  log={log}
                  onClear={clear}
                  exportName="websocket"
                  head={
                    conn.phase === "failed" && conn.error ? (
                      <div className="api-error-card">
                        <AlertTriangle size={16} />
                        <pre>{conn.error}</pre>
                      </div>
                    ) : null
                  }
                  emptyHint={
                    <>
                      {open ? t("api.ws.emptyOpen") : t("api.ws.empty")}
                      <span className="api-keys"> · Ctrl+Enter</span>
                    </>
                  }
                />
              ) : (
                <WsHandshake info={conn.info} />
              )}
            </div>
          </div>
        </div>
      </div>
    </VarIndexContext.Provider>
  );
};

const WsStatus: React.FC<{ conn: Conn }> = ({ conn }) => {
  const { t } = useTranslation();
  if (conn.phase === "closed") {
    const name = conn.code !== undefined ? wsCloseName(conn.code) : "";
    const detail = [conn.code, name, conn.reason].filter((x) => x !== undefined && x !== "").join(" · ");
    return (
      <span className={`api-status api-status-${conn.code === 1000 || conn.code === 1001 ? "none" : "client"}`} title={detail}>
        {t("api.ws.state.closed")}
        {conn.code !== undefined && ` ${conn.code}`}
        {conn.reason && <span className="api-ws-reason"> {conn.reason}</span>}
      </span>
    );
  }
  const cls = conn.phase === "open" ? "ok" : conn.phase === "failed" ? "server" : conn.phase === "idle" ? "none" : "info";
  return <span className={`api-status api-status-${cls}`}>{t(`api.ws.state.${conn.phase}`)}</span>;
};

const WsHandshake: React.FC<{ info?: ApiWsConnectInfo }> = ({ info }) => {
  const { t } = useTranslation();
  if (!info) return <div className="api-empty-hint">{t("api.ws.handshake.empty")}</div>;
  const cert = info.tls?.certificate;
  return (
    <div className="api-scroll api-msg-info">
      <div className="api-tl-grid">
        <span>URL</span>
        <span className="mono api-break">{info.url}</span>
        <span>{t("api.ws.handshake.status")}</span>
        <span className="mono">{info.status}</span>
        <span>{t("api.ws.handshake.subprotocol")}</span>
        <span>{info.subprotocol || t("api.msg.none")}</span>
        <span>{t("api.ws.handshake.route")}</span>
        <span>{routeText(t, info.route) || "—"}</span>
        <span>{t("api.ws.handshake.connectTime")}</span>
        <span>{formatMs(info.connectMs)}</span>
      </div>
      {info.timing && (
        <div className="api-perf-connect">
          <div className="api-perf-section">
            <span>{t("apiPerf.connectTitle")}</span>
            {info.startedAt ? <span className="api-perf-section-total">{formatClock(info.startedAt)}</span> : null}
          </div>
          <PerfWaterfallView wf={connectWaterfall(info.timing, info.connectMs)} totalLabel={t("apiPerf.total")} handshake="upgrade" />
        </div>
      )}
      {info.tls && (
        <>
          <div className="api-tl-section">
            {info.tls.insecure ? <ShieldAlert size={12} className="api-danger" /> : <Lock size={12} />} TLS
            {info.tls.alpn && <span className="api-badge">ALPN {info.tls.alpn}</span>}
            {info.tls.insecure && <span className="api-badge api-badge-danger">{t("api.timeline.insecure")}</span>}
          </div>
          {cert && (
            <div className="api-tl-grid">
              <span>{t("api.timeline.subject")}</span>
              <span>{cert.subject}</span>
              <span>{t("api.timeline.issuer")}</span>
              <span>{cert.issuer}</span>
              <span>{t("api.timeline.valid")}</span>
              <span>
                {cert.notBefore} — {cert.notAfter}
              </span>
              <span>SHA-256</span>
              <span className="mono api-break">{cert.sha256}</span>
            </div>
          )}
        </>
      )}
      <div className="api-tl-section">{t("api.ws.handshake.requestHeaders")}</div>
      <HeadersView headers={info.requestHeaders} compact emptyHint={t("api.msg.none")} />
      <div className="api-tl-section">{t("api.ws.handshake.responseHeaders")}</div>
      <HeadersView headers={info.responseHeaders} compact emptyHint={t("api.msg.none")} />
    </div>
  );
};
