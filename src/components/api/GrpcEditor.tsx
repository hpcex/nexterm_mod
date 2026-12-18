// The gRPC request editor (OpenCollection `info.type: grpc`): URL bar with the method picker
// (server reflection or .proto files), the request message as JSON with saved messages and an
// example generated from the input type, Metadata, Auth, Vars, Script (Bruno's four gRPC hooks),
// Settings (deadline, .proto file) and Docs; on the other side the call's messages, the hooks'
// tests and console output, headers and trailers. Unary and
// server-streaming methods send one message (Invoke); client-streaming and bidi calls are
// started, fed message by message, half-closed with End, or cancelled. Ctrl+Enter invokes /
// starts (sends while a stream is open), Ctrl+S saves, Ctrl+Shift+S saves as. The call belongs to
// the tab.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CompletionSource } from "@codemirror/autocomplete";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Copy, CopyPlus, FolderOpen, ListOrdered, Loader2, Lock, Play, RotateCw, Save, Send, ShieldAlert, Square, StopCircle, TerminalSquare, Wand2, X } from "lucide-react";
import type { TFunction } from "i18next";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiGrpcCallEvent, ApiGrpcDescription, ApiGrpcMethod, ApiGrpcMethodKind, ApiTlsInfo } from "../../types/api";
import { authKind } from "../../utils/apiAuth";
import { collectionRelative } from "../../utils/apiBody";
import { GRPC_SCRIPT_TYPES } from "../../utils/apiDoc";
import {
  addScriptEvent,
  asGrpcKind,
  clientStreams,
  connectRows,
  EMPTY_SCRIPT_RESULTS,
  exampleText,
  findGrpcMethod,
  grpcEventEntry,
  GRPC_HOOKS,
  grpcScriptCount,
  grpcStatusClass,
  grpcVariantsFromFile,
  grpcVariantsToFile,
  isBlankMessage,
  scriptCounts,
  shortMethod,
  trailerStatus,
  type GrpcScriptResults,
} from "../../utils/apiGrpc";
import { getIn, isObject, list, setIn, setList, str, type Json } from "../../utils/apiJson";
import type { KvRow } from "../../utils/apiKv";
import { logEntry, selectedMessage, updateSelected, type MessageVariant } from "../../utils/apiMessages";
import { jsonSchemaCompletions, type JsonSchema } from "../../utils/apiJsonSchema";
import { formatMs } from "../../utils/apiResponse";
import { AuthEditor } from "./AuthEditor";
import { VarIndexContext, useApiPane, type RequestEditorProps } from "./context";
import { DocsEditor } from "./DocsEditor";
import { GrpcMethodPicker, type GrpcSource } from "./GrpcMethodPicker";
import { ConflictBanner, VariablesTable } from "./HttpEditor";
import { KvTable } from "./KvTable";
import { MessageComposer } from "./MessageComposer";
import { MessageLog, useMessageLog } from "./MessageLog";
import { MsSetting, TagsSetting, useInheritedAuth, useProtectedConfirm } from "./MessageShared";
import { ScriptConsole, ScriptTests } from "./ResponseView";
import { ScriptsEditor } from "./ScriptsEditor";
import { useRequestActions, useRequestDocument, useRequestSplit } from "./useRequestEditor";
import { useRequestVars } from "./useRequestVars";
import { VarInput } from "./VarInput";
import { RequestProxySettings } from "./RequestProxySettings";
import { requestSettingsArg } from "../../utils/apiUx";
import { connectWaterfall } from "../../utils/apiPerf";
import { HeadersView } from "./HeadersView";
import { PerfWaterfallView } from "./PerfView";
import { routeText } from "../../utils/apiRoute";
import "../../styles/api-streams.css";

type SubTab = "message" | "metadata" | "auth" | "vars" | "script" | "settings" | "docs";
type RespTab = "messages" | "tests" | "console" | "info";

/** The label of a gRPC hook (`before-call-start`, or the script type `grpc:before-call-start`). */
const hookLabel = (t: TFunction, hook: string) => t(`api.grpc.script.${hook.replace(/^grpc:/, "")}`);

const GRPC_TYPES = ["json"] as const;
const GRPC_METADATA = ["authorization", "user-agent", "grpc-timeout", "x-request-id", "x-api-key"];

/**
 * idle: no call yet; starting: connecting; open: the client stream is open (Send / End);
 * half-closed: everything is sent, replies are still coming; done: trailers or an error arrived.
 */
type Phase = "idle" | "starting" | "open" | "half-closed" | "done";

interface Call {
  phase: Phase;
  kind: ApiGrpcMethodKind;
  method: string;
  startedAt?: number;
  endedAt?: number;
  status?: ReturnType<typeof trailerStatus>;
  error?: string;
  cancelling?: boolean;
  connect?: ReturnType<typeof connectRows>;
  headers?: [string, string][];
  trailers?: [string, string][];
}

export const GrpcEditor: React.FC<RequestEditorProps> = (props) => {
  const { path, visible } = props;
  const { t } = useTranslation();
  const pane = useApiPane();
  const d = useRequestDocument(props);
  const vars = useRequestVars(path, d.doc);
  const [sub, setSub] = useState<SubTab>("message");
  const [respTab, setRespTab] = useState<RespTab>("messages");
  const [call, setCall] = useState<Call>({ phase: "idle", kind: "unary", method: "" });
  const [sendingAll, setSendingAll] = useState(false);
  const [desc, setDesc] = useState<ApiGrpcDescription | null>(null);
  const [describing, setDescribing] = useState(false);
  const [descError, setDescError] = useState("");
  const [sourceChoice, setSourceChoice] = useState<GrpcSource | null>(null);
  const [exampleBusy, setExampleBusy] = useState(false);
  const { log, push, clear, skipped } = useMessageLog();
  const [scripts, setScripts] = useState<GrpcScriptResults>(EMPTY_SCRIPT_RESULTS);
  const confirmProtected = useProtectedConfirm();
  const split = useRequestSplit();
  const ro = pane.readOnly;

  // The current call: events of older ones are dropped.
  const gen = useRef(0);
  const callId = useRef<string | undefined>(undefined);
  /** The call that got its final event (trailers / error). */
  const endedGen = useRef(-1);
  const mounted = useRef(true);
  // The start in progress, so giving up cancels the connection being made.
  const connecting = useRef<string | undefined>(undefined);
  const abandonStart = () => {
    const c = connecting.current;
    connecting.current = undefined;
    if (c) void apiBackend.cancel(pane.paneId, c).catch(() => undefined);
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current++;
      abandonStart();
      const id = callId.current;
      callId.current = undefined;
      if (id) void apiBackend.grpcCancel(id).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doc = d.doc ?? {};
  const grpc: Json = isObject(doc.grpc) ? doc.grpc : {};
  const url = str(grpc.url);
  const method = str(grpc.method);
  const protoFile = str(grpc.protoFilePath);
  const metadata = list<KvRow>(grpc.metadata);
  const runtime: Json = isObject(doc.runtime) ? doc.runtime : {};
  const settings: Json = isObject(doc.settings) ? doc.settings : {};
  const tags = list<string>(getIn(doc, ["info", "tags"]));
  const variants = grpcVariantsFromFile(grpc.message);
  const methodInfo = findGrpcMethod(desc, method);
  const kind: ApiGrpcMethodKind = methodInfo?.kind ?? asGrpcKind(grpc.methodType) ?? "unary";
  // JSON Schema of the input type: the message editor completes its fields and enum values.
  const [inputSchema, setInputSchema] = useState<JsonSchema | null>(null);
  const schemaMethod = methodInfo ? method : "";
  // The services are kept per request path: after saving under a new path they are loaded again (once).
  const redescribed = useRef("");
  useEffect(() => {
    setInputSchema(null);
    if (!schemaMethod) return;
    let live = true;
    apiBackend.grpcTemplate(pane.paneId, path, schemaMethod).then(
      (tpl) => live && setInputSchema(isObject(tpl.schema as Json) ? (tpl.schema as JsonSchema) : null),
      () => {
        if (!live || redescribed.current === path) return;
        redescribed.current = path;
        void describeRef.current();
      }
    );
    return () => {
      live = false;
    };
  }, [pane.paneId, path, schemaMethod, desc]);
  const completion = useMemo<CompletionSource | undefined>(() => {
    if (!inputSchema) return undefined;
    return (ctx) => {
      const r = jsonSchemaCompletions(inputSchema, ctx.state.doc.toString(), ctx.pos, ctx.explicit);
      return r && { from: r.from, to: r.to, filter: false, options: r.options.map((o) => ({ label: o.label, apply: o.apply, detail: o.detail, info: o.info, type: o.type })) };
    };
  }, [inputSchema]);
  const streaming = clientStreams(kind);
  const source: GrpcSource = sourceChoice ?? (protoFile.trim() ? "proto" : "reflection");
  const update = d.setDoc;
  const setGrpc = (key: string, value: unknown) => update((x) => setIn(x, ["grpc", key], value));
  const setVariants = (next: MessageVariant[]) => update((x) => setIn(x, ["grpc", "message"], grpcVariantsToFile(next)));
  /** A setting; the block goes away when nothing is left (new gRPC requests have none). */
  const setSetting = (key: string, value: unknown) =>
    update((x) => {
      const n = setIn(x, ["settings", key], value);
      return isObject(n.settings) && !Object.keys(n.settings).length ? setIn(n, ["settings"], undefined) : n;
    });
  const inherited = useInheritedAuth(sub === "auth", grpc.auth, path);
  // An unsaved request's own proxy goes with every command (else nexterm.json's by path).
  const own = requestSettingsArg(props.draft);
  const args = () => ({ root: pane.root, path, item: d.doc ?? undefined, environment: pane.environment || undefined, requestSettings: own });
  const docRef = useRef(d.doc);
  docRef.current = d.doc;

  // ---- services

  const describeSeq = useRef(0);
  const describe = async (src: GrpcSource = source): Promise<ApiGrpcDescription | null> => {
    if (!docRef.current) return null;
    const seq = ++describeSeq.current;
    setDescribing(true);
    setDescError("");
    try {
      const r = await apiBackend.grpcDescribe(pane.paneId, { root: pane.root, path, item: docRef.current, environment: pane.environment || undefined, requestSettings: own }, src);
      if (seq === describeSeq.current && mounted.current) setDesc(r);
      return r;
    } catch (e) {
      if (seq === describeSeq.current && mounted.current) setDescError(String(e));
      return null;
    } finally {
      if (seq === describeSeq.current && mounted.current) setDescribing(false);
    }
  };

  // Load the methods the first time the tab is shown (when there is something to load from).
  const autoLoaded = useRef(false);
  useEffect(() => {
    if (!visible || !d.doc || autoLoaded.current) return;
    autoLoaded.current = true;
    if (url.trim() || protoFile.trim()) void describe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, d.doc === null]);

  const describeRef = useRef(describe);
  describeRef.current = describe;

  const changeSource = (s: GrpcSource) => {
    setSourceChoice(s);
    void describe(s);
  };

  /** Fills the composer with an example of the method's input (only when it is blank, unless `force`). */
  const generateExample = async (m: string, force: boolean) => {
    if (!m.trim()) {
      pane.toast(t("api.grpc.noMethod"));
      return;
    }
    setExampleBusy(true);
    try {
      let tpl;
      try {
        tpl = await apiBackend.grpcTemplate(pane.paneId, path, m);
      } catch (e) {
        // The backend has no descriptors for this request yet (new pane, renamed request).
        if (!(await describe())) throw e;
        tpl = await apiBackend.grpcTemplate(pane.paneId, path, m);
      }
      const text = exampleText(tpl.example);
      if (!mounted.current) return;
      update((x) => {
        const vs = grpcVariantsFromFile(getIn(x, ["grpc", "message"]));
        if (!force && !isBlankMessage(selectedMessage(vs)?.data ?? "")) return x;
        return setIn(x, ["grpc", "message"], grpcVariantsToFile(updateSelected(vs, { data: text }, "json")));
      });
    } catch (e) {
      if (force) pane.toast(String(e));
    } finally {
      if (mounted.current) setExampleBusy(false);
    }
  };

  const pickMethod = (m: ApiGrpcMethod) => {
    update((x) => setIn(setIn(x, ["grpc", "method"], m.path), ["grpc", "methodType"], m.kind));
    void generateExample(m.path, false);
  };

  const pickProto = async () => {
    const f = await backend.pickFile(t("api.grpc.settings.pickProto"), ["proto"]);
    if (!f) return;
    setGrpc("protoFilePath", collectionRelative(pane.root, f));
    setSourceChoice("proto");
  };

  // ---- the call

  const onEvent = useCallback(
    (g: number, ev: ApiGrpcCallEvent) => {
      if (g !== gen.current) return;
      if (ev.type === "script") {
        setScripts((r) => addScriptEvent(r, ev));
        return;
      }
      const entry = grpcEventEntry(ev, (r) => routeText(t, r));
      switch (ev.type) {
        case "connected":
          setCall((c) => ({ ...c, connect: connectRows(ev) }));
          push(entry);
          break;
        case "headers":
          setCall((c) => ({ ...c, headers: ev.metadata }));
          push(entry);
          break;
        case "message":
          push(entry);
          break;
        case "trailers":
          endedGen.current = g;
          callId.current = undefined;
          setCall((c) => ({ ...c, phase: "done", status: trailerStatus(ev), trailers: ev.metadata, endedAt: Date.now(), cancelling: false }));
          push(entry, true);
          break;
        case "error":
          endedGen.current = g;
          callId.current = undefined;
          setCall((c) => ({ ...c, phase: "done", error: ev.message, endedAt: Date.now(), cancelling: false }));
          push(entry, true);
          break;
      }
    },
    [push]
  );

  /** Sends one message of the call; false when it failed (logged). */
  const sendText = async (id: string, g: number, text: string): Promise<boolean> => {
    try {
      const sent = await apiBackend.grpcSend(id, text);
      if (g === gen.current) push(logEntry({ kind: "sent", format: "text", text: sent.text, size: sent.size }));
      return true;
    } catch (e) {
      if (g === gen.current) push(logEntry({ kind: "error", text: String(e) }), true);
      return false;
    }
  };

  const start = async () => {
    if (!d.doc || (call.phase !== "idle" && call.phase !== "done")) return;
    if (!url.trim()) {
      pane.toast(t("api.grpc.noUrl"));
      return;
    }
    if (!method.trim()) {
      pane.toast(t("api.grpc.noMethod"));
      return;
    }
    if (!(await confirmProtected(t("api.grpc.protectedMessage", { env: pane.environment, method: shortMethod(method) }), streaming ? t("api.grpc.start") : t("api.grpc.invoke")))) return;
    const text = selectedMessage(variants)?.data ?? "";
    const g = ++gen.current;
    clear();
    setScripts(EMPTY_SCRIPT_RESULTS);
    setRespTab("messages");
    setCall({ phase: "starting", kind, method, startedAt: Date.now() });
    // Without the services loaded the saved method type is only a guess, and a wrong one makes an
    // Invoke wait for a stream that never ends. The backend would load them anyway.
    let callKind = kind;
    if (!desc) {
      const r = await describe();
      if (g !== gen.current) return;
      callKind = findGrpcMethod(r, method)?.kind ?? kind;
      setCall((c) => ({ ...c, kind: callKind, startedAt: Date.now() }));
    }
    const isStream = clientStreams(callKind);
    let id: string;
    const connectId = `grpc-${g}-${Date.now().toString(36)}`;
    connecting.current = connectId;
    try {
      id = (await apiBackend.grpcStart(pane.paneId, { ...args(), connectId }, (ev) => onEvent(g, ev), (count) => g === gen.current && skipped(count))).id;
    } catch (e) {
      if (g !== gen.current) return;
      setCall((c) => ({ ...c, phase: "done", error: String(e), endedAt: Date.now() }));
      push(logEntry({ kind: "error", text: String(e) }), true);
      return;
    } finally {
      if (connecting.current === connectId) connecting.current = undefined;
    }
    if (g !== gen.current || !mounted.current) {
      void apiBackend.grpcCancel(id).catch(() => undefined);
      return;
    }
    // Events arrive apart from the reply: the call may have failed already.
    if (endedGen.current === g) return;
    callId.current = id;
    setCall((c) => (c.phase === "done" ? c : { ...c, phase: isStream ? "open" : "half-closed" }));
    if (isStream) return;
    // Unary / server-streaming: the one message (sending it half-closes the call).
    if (!(await sendText(id, g, text)) && g === gen.current) {
      // The message was refused (bad JSON ...): the call would wait for it forever.
      setCall((c) => (c.phase === "done" ? c : { ...c, cancelling: true }));
      void apiBackend.grpcCancel(id).catch(() => undefined);
    }
  };

  const sendCurrent = async () => {
    const id = callId.current;
    if (!id || call.phase !== "open") return;
    await sendText(id, gen.current, selectedMessage(variants)?.data ?? "");
  };

  const sendAll = async () => {
    const id = callId.current;
    if (!id || call.phase !== "open" || sendingAll) return;
    const g = gen.current;
    setSendingAll(true);
    try {
      for (const v of variants) {
        if (g !== gen.current || !(await sendText(id, g, v.data))) break;
      }
    } finally {
      if (mounted.current) setSendingAll(false);
    }
  };

  const end = () => {
    const id = callId.current;
    if (!id || call.phase !== "open") return;
    setCall((c) => ({ ...c, phase: "half-closed" }));
    void apiBackend.grpcEnd(id).catch((e) => push(logEntry({ kind: "error", text: String(e) }), true));
  };

  const cancel = () => {
    if (call.phase === "starting") {
      // Gives up the connection being made (a start that still gets through is cancelled).
      gen.current++;
      abandonStart();
      setCall((c) => ({ ...c, phase: "done", error: t("api.grpc.cancelled"), endedAt: Date.now() }));
      return;
    }
    const id = callId.current;
    if (!id) return;
    setCall((c) => ({ ...c, cancelling: true }));
    void apiBackend.grpcCancel(id).catch(() => undefined);
  };

  const running = call.phase === "starting" || call.phase === "open" || call.phase === "half-closed";

  const actions = useRequestActions(props, d, () => {
    if (call.phase === "open") void sendCurrent();
    else if (!running) void start();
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

  const authNow = authKind(grpc.auth);
  const subTabs: [SubTab, string, number | boolean][] = [
    ["message", t("api.grpc.tab.message"), variants.length > 1 ? variants.length : variants.some((v) => !isBlankMessage(v.data))],
    ["metadata", t("api.grpc.tab.metadata"), metadata.filter((h) => !h.disabled).length],
    ["auth", t("api.req.auth"), authNow !== "none" && authNow !== "inherit"],
    ["vars", t("api.req.vars"), list(runtime.variables).length],
    ["script", t("api.req.script"), grpcScriptCount(runtime.scripts)],
    ["settings", t("api.req.settings"), Boolean(protoFile.trim()) || (typeof settings.timeout === "number" && settings.timeout > 0)],
    ["docs", t("api.req.docs"), Boolean(str(doc.docs).trim())],
  ];
  const lastAt = log.entries.length ? log.entries[log.entries.length - 1].at : undefined;
  const counts = scriptCounts(scripts);
  const hasTests = counts.total > 0 || counts.errors > 0;
  const shownTab: RespTab = (respTab === "tests" && !hasTests) || (respTab === "console" && !scripts.logs.length) ? "messages" : respTab;
  const elapsed = call.startedAt !== undefined ? (call.endedAt ?? lastAt ?? call.startedAt) - call.startedAt : undefined;

  return (
    <VarIndexContext.Provider value={vars}>
      <div className="api-editor" style={{ display: visible ? "flex" : "none" }}>
        {d.conflict && <ConflictBanner kind={d.conflict} onReload={() => void d.reload()} onKeep={d.keepMine} onOverwrite={() => void d.save(true)} />}
        <div className="api-urlbar">
          <span className="api-stream-proto api-m-grpc">gRPC</span>
          <VarInput className="api-url" value={url} onChange={(v) => setGrpc("url", v)} readOnly={ro} placeholder={t("api.grpc.urlPlaceholder")} />
          <GrpcMethodPicker
            method={method}
            desc={desc}
            loading={describing}
            error={descError}
            source={source}
            onSource={changeSource}
            onRefresh={() => void describe()}
            onPick={pickMethod}
            readOnly={ro}
          />
          {running ? (
            <>
              {call.phase === "open" && (
                <button type="button" className="btn-ghost btn-sm" title={t("api.grpc.endHint")} onClick={end}>
                  <StopCircle size={12} /> {t("api.grpc.end")}
                </button>
              )}
              <button type="button" className="btn-ghost btn-sm api-send" disabled={call.cancelling} onClick={cancel}>
                <Square size={12} /> {t("api.grpc.cancel")}
              </button>
            </>
          ) : (
            <button type="button" className="btn-primary btn-sm api-send" onClick={() => void start()} title={`${streaming ? t("api.grpc.start") : t("api.grpc.invoke")} (Ctrl+Enter)`}>
              {streaming ? <Play size={12} /> : <Send size={12} />} {streaming ? t("api.grpc.start") : t("api.grpc.invoke")}
            </button>
          )}
          <button type="button" className="btn-ghost btn-sm" title={`${actions.unsaved ? t("apiUx.save.saveNew") : t("api.url.save")} (Ctrl+S)`} disabled={!actions.canSave} onClick={() => void actions.save()}>
            <Save size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={`${t("apiUx.save.saveAs")} (Ctrl+Shift+S)`} onClick={actions.saveAs}>
            <CopyPlus size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={t("apiLinks.command.copyGrpcurl")} onClick={() => pane.copyCommand(path, "grpc", d.doc ?? undefined, own)}>
            <Copy size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={pane.runInTerminalLabel} onClick={() => pane.runInTerminal(path, "grpc", d.doc ?? undefined, own)}>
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
                  types={GRPC_TYPES}
                  defaultType="json"
                  readOnly={ro}
                  completion={completion}
                  placeholder={t("api.grpc.messagePlaceholder")}
                  extra={
                    <>
                      {!ro && (
                        <button type="button" className="btn-ghost btn-xs" title={t("api.grpc.exampleHint")} disabled={!method || exampleBusy} onClick={() => void generateExample(method, true)}>
                          {exampleBusy ? <Loader2 size={12} className="spin" /> : <Wand2 size={12} />} {t("api.grpc.example")}
                        </button>
                      )}
                      {methodInfo && (
                        <span className="api-muted api-grpc-types" title={`${methodInfo.inputType} → ${methodInfo.outputType}`}>
                          {methodInfo.inputType.split(".").pop()} → {methodInfo.outputType.split(".").pop()}
                        </span>
                      )}
                    </>
                  }
                  actions={
                    streaming && (
                      <>
                        {variants.length > 1 && (
                          <button type="button" className="btn-ghost btn-xs" title={t("api.grpc.sendAllHint")} disabled={call.phase !== "open" || sendingAll} onClick={() => void sendAll()}>
                            <ListOrdered size={12} /> {t("api.grpc.sendAll")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-primary btn-xs"
                          disabled={call.phase !== "open" || sendingAll}
                          title={call.phase === "open" ? `${t("api.grpc.send")} (Ctrl+Enter)` : t("api.grpc.startFirst")}
                          onClick={() => void sendCurrent()}
                        >
                          <Send size={12} /> {t("api.grpc.send")}
                        </button>
                      </>
                    )
                  }
                />
              )}
              {sub === "metadata" && (
                <div className="api-scroll">
                  <div className="api-muted api-section-hint">{t("api.grpc.metadataHint")}</div>
                  <KvTable rows={metadata} onChange={(rows) => setGrpc("metadata", rows.length ? rows : undefined)} suggestions={GRPC_METADATA} description bulk readOnly={ro} />
                </div>
              )}
              {sub === "auth" && (
                <div className="api-scroll">
                  <AuthEditor auth={grpc.auth} onChange={(a) => setGrpc("auth", a)} allowInherit inherited={inherited} readOnly={ro} />
                </div>
              )}
              {sub === "vars" && (
                <div className="api-scroll">
                  <div className="api-section-title">{t("api.vars.request")}</div>
                  <VariablesTable rows={list<KvRow>(runtime.variables)} onChange={(rows) => update((x) => setList(x, ["runtime", "variables"], rows))} readOnly={ro} />
                </div>
              )}
              {sub === "script" && (
                <ScriptsEditor
                  scripts={runtime.scripts}
                  onChange={(next) => update((x) => setList(x, ["runtime", "scripts"], next))}
                  readOnly={ro}
                  types={GRPC_SCRIPT_TYPES}
                  showOthers={false}
                  label={(type) => hookLabel(t, type)}
                  hint={(type) => t(`api.grpc.script.hint.${type.replace(/^grpc:/, "")}`)}
                  placeholder={t("api.grpc.script.placeholder")}
                  notice={!pane.trusted && <div className="api-hint api-grpc-script-notice">{t("api.grpc.script.untrusted")}</div>}
                />
              )}
              {sub === "settings" && (
                <div className="api-scroll api-settings">
                  <MsSetting
                    label={t("api.grpc.settings.timeout")}
                    hint={t("api.grpc.settings.timeoutHint")}
                    value={settings.timeout}
                    readOnly={ro}
                    onChange={(ms) => setSetting("timeout", ms || undefined)}
                  />
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.grpc.settings.protoFile")}</span>
                    <div className="api-form-control">
                      <input
                        className="text-input"
                        disabled={ro}
                        spellCheck={false}
                        placeholder="protos/service.proto"
                        title={protoFile || undefined}
                        value={protoFile}
                        onChange={(e) => setGrpc("protoFilePath", e.target.value.trim() ? e.target.value : undefined)}
                      />
                      {!ro && (
                        <button type="button" className="btn-ghost btn-xs" onClick={() => void pickProto()}>
                          <FolderOpen size={12} /> {t("api.grpc.settings.browse")}
                        </button>
                      )}
                      {!ro && protoFile && (
                        <button type="button" className="btn-ghost btn-xs" title={t("api.grpc.settings.clearProto")} onClick={() => setGrpc("protoFilePath", undefined)}>
                          <X size={12} />
                        </button>
                      )}
                      <span className="api-form-hint api-form-hint-full">{t("api.grpc.settings.protoHint")}</span>
                    </div>
                  </div>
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
                <GrpcStatus call={call} />
                {elapsed !== undefined && call.phase !== "idle" && (
                  <span className="api-resp-meta" title={t("api.grpc.elapsed")}>
                    {formatMs(elapsed)}
                  </span>
                )}
                {call.phase !== "idle" && <span className="api-badge">{t(`api.grpc.kind.${call.kind}`)}</span>}
                {running && <Loader2 size={13} className="spin" />}
                {call.status && call.status.code !== 0 && call.status.message && (
                  <span className="api-grpc-status-msg" title={call.status.message}>
                    {call.status.message}
                  </span>
                )}
                {hasTests && (
                  <span className={`api-badge api-badge-click ${counts.failed || counts.errors ? "api-badge-danger" : "api-badge-ok"}`} onClick={() => setRespTab("tests")}>
                    {counts.errors && !counts.total
                      ? t("api.resp.scriptFailed")
                      : counts.failed
                        ? t("api.resp.testsFailed", { count: counts.failed, total: counts.total })
                        : t("api.resp.testsPassed", { count: counts.total })}
                  </span>
                )}
              </div>
              <div className="api-subtabs">
                <button type="button" className={`api-subtab ${shownTab === "messages" ? "active" : ""}`} onClick={() => setRespTab("messages")}>
                  {t("api.grpc.tab.messages")}
                  {log.sent + log.received > 0 && <span className="api-count">{log.sent + log.received}</span>}
                </button>
                {hasTests && (
                  <button type="button" className={`api-subtab ${shownTab === "tests" ? "active" : ""}`} onClick={() => setRespTab("tests")}>
                    {t("api.resp.tab.tests")}
                    {counts.total > 0 && <span className="api-count">{counts.total}</span>}
                  </button>
                )}
                {scripts.logs.length > 0 && (
                  <button type="button" className={`api-subtab ${shownTab === "console" ? "active" : ""}`} onClick={() => setRespTab("console")}>
                    {t("api.resp.tab.console")}
                    <span className="api-count">{scripts.logs.length}</span>
                  </button>
                )}
                <button type="button" className={`api-subtab ${shownTab === "info" ? "active" : ""}`} onClick={() => setRespTab("info")}>
                  {t("api.grpc.tab.info")}
                </button>
              </div>
              {shownTab === "tests" || shownTab === "console" ? (
                <div className="api-resp-body">
                  {scripts.dropped > 0 && (
                    <div className="api-warn-strip">
                      <AlertTriangle size={13} />
                      <span>{t("api.grpc.script.dropped", { count: scripts.dropped })}</span>
                    </div>
                  )}
                  {shownTab === "tests" ? (
                    <ScriptTests
                      tests={scripts.tests.map((x) => ({ ...x, tag: hookLabel(t, x.hook) }))}
                      errors={scripts.errors.map((e) => t("api.grpc.script.error", { hook: hookLabel(t, e.hook), message: e.message }))}
                    />
                  ) : (
                    <ScriptConsole logs={scripts.logs} phases={GRPC_HOOKS} phaseLabel={(p) => hookLabel(t, p)} />
                  )}
                </div>
              ) : shownTab === "messages" ? (
                <MessageLog
                  log={log}
                  onClear={clear}
                  exportName="grpc"
                  head={
                    call.error && !call.status ? (
                      <div className="api-error-card">
                        <AlertTriangle size={16} />
                        <pre>{call.error}</pre>
                      </div>
                    ) : null
                  }
                  emptyHint={
                    <>
                      {streaming ? t("api.grpc.emptyStreaming") : t("api.grpc.empty")}
                      <span className="api-keys"> · Ctrl+Enter</span>
                    </>
                  }
                />
              ) : (
                <GrpcCallInfo call={call} />
              )}
            </div>
          </div>
        </div>
      </div>
    </VarIndexContext.Provider>
  );
};

const GrpcStatus: React.FC<{ call: Call }> = ({ call }) => {
  const { t } = useTranslation();
  if (call.status) {
    return (
      <span className={`api-status api-status-${grpcStatusClass(call.status.code)}`} title={call.status.message || undefined}>
        {call.status.code} {call.status.name}
      </span>
    );
  }
  if (call.phase === "done") return <span className="api-status api-status-server">{t("api.grpc.state.failed")}</span>;
  const cls = call.phase === "idle" ? "none" : "info";
  return <span className={`api-status api-status-${cls}`}>{t(`api.grpc.state.${call.phase === "half-closed" ? "halfClosed" : call.phase}`)}</span>;
};

const GrpcCallInfo: React.FC<{ call: Call }> = ({ call }) => {
  const { t } = useTranslation();
  if (call.phase === "idle") return <div className="api-empty-hint">{t("api.grpc.info.empty")}</div>;
  const c = call.connect;
  const tls = c?.tls as ApiTlsInfo | undefined;
  const cert = tls?.certificate;
  return (
    <div className="api-scroll api-msg-info">
      <div className="api-tl-grid">
        <span>{t("api.grpc.info.method")}</span>
        <span className="mono api-break">{call.method}</span>
        <span>{t("api.grpc.info.route")}</span>
        <span>{routeText(t, c?.route) || "—"}</span>
        <span>{t("api.grpc.info.remote")}</span>
        <span className="mono">{c?.remote || "—"}</span>
      </div>
      {c?.connectMs !== undefined && (
        <div className="api-perf-connect">
          <div className="api-perf-section">{t("apiPerf.connectTitle")}</div>
          <PerfWaterfallView
            wf={connectWaterfall({ dnsMs: c.dnsMs, connectMs: c.connectMs, tlsMs: c.tlsMs, handshakeMs: c.handshakeMs })}
            totalLabel={t("apiPerf.total")}
            handshake="h2"
          />
        </div>
      )}
      {tls && (
        <>
          <div className="api-tl-section">
            {tls.insecure ? <ShieldAlert size={12} className="api-danger" /> : <Lock size={12} />} TLS
            {tls.alpn && <span className="api-badge">ALPN {tls.alpn}</span>}
            {tls.insecure && <span className="api-badge api-badge-danger">{t("api.timeline.insecure")}</span>}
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
      <div className="api-tl-section">{t("api.grpc.info.headers")}</div>
      <HeadersView headers={call.headers ?? []} compact emptyHint={t("api.msg.none")} />
      {call.status && (
        <>
          <div className="api-tl-section">{t("api.grpc.info.status")}</div>
          <div className="api-tl-grid">
            <span>{t("api.grpc.info.code")}</span>
            <span className="mono">
              <span className={`api-status api-status-${grpcStatusClass(call.status.code)}`}>
                {call.status.code} {call.status.name}
              </span>
            </span>
            <span>{t("api.grpc.info.message")}</span>
            <span className="api-break">{call.status.message || "—"}</span>
          </div>
          {call.status.details !== undefined && (
            <>
              <div className="api-tl-section">{t("api.grpc.info.details")}</div>
              <pre className="api-raw">{JSON.stringify(call.status.details, null, 2)}</pre>
            </>
          )}
          <div className="api-tl-section">{t("api.grpc.info.trailers")}</div>
          <HeadersView headers={call.trailers ?? []} compact emptyHint={t("api.msg.none")} />
        </>
      )}
      {call.error && !call.status && (
        <div className="api-error-card">
          <AlertTriangle size={16} />
          <pre>{call.error}</pre>
        </div>
      )}
    </div>
  );
};
