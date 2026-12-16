// The editor of an HTTP request: method + URL bar, the request's sub-tabs (Params, Headers, Body,
// Auth, Vars, Assert, Script, Settings, Docs, Examples) and its last response. Ctrl+Enter
// sends, Ctrl+S saves; the request file is edited as OpenCollection JSON (`useApiDocument`).
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Code2, Copy, Loader2, RotateCw, Save, Send, Square, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiSendResult } from "../../types/api";
import { authKind, inheritedAuth, type AuthKind, type AuthLevel } from "../../utils/apiAuth";
import { activeBody, bodyMode } from "../../utils/apiBody";
import { actionRows, actionsFromRows, makeExample, typedValue, VALUE_TYPES, withTypedValue, type ActionRow } from "../../utils/apiDoc";
import { getIn, isObject, list, setIn, setList, str, type Json } from "../../utils/apiJson";
import { ASSERT_OPERATORS, COMMON_HEADERS, operatorTakesValue, type KvRow } from "../../utils/apiKv";
import { methodClass, needsProtectedConfirm } from "../../utils/apiSession";
import { findNode, folderChain } from "../../utils/apiTree";
import { looksLikeCurl, paramsFromUrl, urlWithParams, type ApiParam } from "../../utils/apiUrl";
import { AuthEditor } from "./AuthEditor";
import { BodyEditor } from "./BodyEditor";
import { VarIndexContext, useApiPane, type RequestEditorProps } from "./context";
import { parseCurlToItem } from "./curlAdapter";
import { DocsEditor } from "./DocsEditor";
import { snippet } from "./exportAdapter";
import { KvTable } from "./KvTable";
import { ResponseView } from "./ResponseView";
import { ScriptsEditor } from "./ScriptsEditor";
import { useApiDocument } from "./useApiDocument";
import { useRequestVars } from "./useRequestVars";
import { VarInput } from "./VarInput";

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

type SubTab = "params" | "headers" | "body" | "auth" | "vars" | "assert" | "script" | "settings" | "docs" | "examples";

/** The banner shown when the file changed elsewhere, or saving found it changed. */
export const ConflictBanner: React.FC<{ kind: "disk" | "save"; onReload: () => void; onKeep: () => void; onOverwrite: () => void }> = ({ kind, onReload, onKeep, onOverwrite }) => {
  const { t } = useTranslation();
  return (
    <div className="api-warn-strip api-conflict">
      <AlertTriangle size={13} />
      <span>{kind === "disk" ? t("api.conflict.disk") : t("api.conflict.save")}</span>
      <button type="button" className="btn-ghost btn-xs" onClick={onReload}>
        <RotateCw size={12} /> {t("api.conflict.reload")}
      </button>
      {kind === "disk" ? (
        <button type="button" className="btn-ghost btn-xs" onClick={onKeep}>
          {t("api.conflict.keep")}
        </button>
      ) : (
        <button type="button" className="btn-danger btn-xs" onClick={onOverwrite}>
          {t("api.conflict.overwrite")}
        </button>
      )}
    </div>
  );
};

/** Drag a splitter: calls `onRatio` with the pointer's place in `box` (0..1). */
export function useSplitter(box: React.RefObject<HTMLElement>, horizontal: boolean, onRatio: (r: number) => void) {
  const cb = useRef(onRatio);
  cb.current = onRatio;
  return useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const move = (ev: MouseEvent) => {
        const r = box.current?.getBoundingClientRect();
        if (!r) return;
        const f = horizontal ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
        cb.current(Math.min(0.85, Math.max(0.15, f)));
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    },
    [box, horizontal]
  );
}

export const HttpEditor: React.FC<RequestEditorProps> = ({ tabId, path, visible, onDirty }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const d = useApiDocument(path, onDirty);
  const [sub, setSub] = useState<SubTab>("params");
  const [sending, setSending] = useState<string | null>(null);
  const [result, setResult] = useState<ApiSendResult | null>(null);
  const [sendError, setSendError] = useState("");
  const [sent, setSent] = useState(0);
  const [split, setSplit] = useState(0.5);
  const vars = useRequestVars(path, d.doc, sent);
  const box = useRef<HTMLDivElement>(null);
  const urlInput = useRef<HTMLInputElement | null>(null);
  const horizontal = pane.layout === "horizontal";
  const startDrag = useSplitter(box, horizontal, setSplit);
  const ro = pane.readOnly;

  const doc = d.doc ?? {};
  const http: Json = isObject(doc.http) ? doc.http : {};
  const method = str(http.method) || "GET";
  const url = str(http.url);
  const params = list<ApiParam>(http.params);
  const update = d.setDoc;
  const setHttp = (key: string, value: unknown) => update((x) => setIn(x, ["http", key], value));

  const setUrl = (v: string) =>
    update((x) => {
      const old = list<ApiParam>(getIn(x, ["http", "params"]));
      return setList(setIn(x, ["http", "url"], v), ["http", "params"], paramsFromUrl(v, old));
    });
  const setParams = (next: ApiParam[]) =>
    update((x) => setList(setIn(x, ["http", "url"], urlWithParams(str(getIn(x, ["http", "url"])), next)), ["http", "params"], next));

  const send = async () => {
    if (!d.doc || sending) return;
    if (needsProtectedConfirm(method, pane.environment, pane.settings.protectedEnvironments)) {
      const a = await pane.ask({
        title: t("api.protected.title"),
        message: t("api.protected.message", { env: pane.environment, method }),
        okLabel: t("api.protected.send"),
        danger: true,
      });
      if (!a.ok) return;
    }
    const requestId = `${tabId}-${Date.now().toString(36)}`;
    setSending(requestId);
    setSendError("");
    try {
      const r = await apiBackend.send(pane.paneId, { root: pane.root, path, item: d.doc, environment: pane.environment || undefined, requestId });
      setResult(r);
    } catch (e) {
      setResult(null);
      setSendError(String(e));
    } finally {
      setSending(null);
      setSent((n) => n + 1);
    }
  };
  const cancel = () => sending && void apiBackend.cancel(pane.paneId, sending).catch(() => undefined);

  const copyCurl = async () => {
    try {
      const p = await apiBackend.prepare({ root: pane.root, path, item: d.doc ?? undefined, environment: pane.environment || undefined });
      await backend.writeClipboard(await snippet("curl", p.request));
      pane.toast(p.unresolved.length ? t("api.code.copiedUnresolved", { names: p.unresolved.join(", ") }) : t("api.code.copied"));
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const keyDown = (e: React.KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key.toLowerCase() === "s" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!ro) void d.save();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      void send();
    }
  };

  /** A pasted curl command replaces the request (when the importer understands it). */
  const pasteUrl = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!looksLikeCurl(text)) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? url.length;
    const end = el.selectionEnd ?? url.length;
    void parseCurlToItem(text).then((item) => {
      if (!item) {
        setUrl(url.slice(0, start) + text + url.slice(end));
        return;
      }
      update((x) => {
        let n: Json = { ...x, http: item.http ?? x.http };
        if (item.settings) n = { ...n, settings: item.settings };
        if (isObject(item.runtime)) n = { ...n, runtime: item.runtime };
        return n;
      });
      pane.toast(t("api.url.curlImported"));
    });
  };

  // Where an inherited auth comes from (read when the Auth tab shows it).
  const authKindNow = authKind(http.auth);
  const [inherited, setInherited] = useState<{ from: string; kind: AuthKind } | null>(null);
  useEffect(() => {
    if (sub !== "auth" || authKindNow !== "inherit") return;
    let live = true;
    void (async () => {
      const rootFile = await apiBackend.read(pane.root, "opencollection.yml").catch(() => null);
      const levels: AuthLevel[] = [{ kind: "collection", path: "", name: "", auth: getIn(rootFile?.json, ["request", "auth"]) }];
      for (const f of folderChain(path)) {
        const file = await apiBackend.read(pane.root, `${f}/folder.yml`).catch(() => null);
        levels.push({ kind: "folder", path: f, name: findNode(pane.snapshot.tree, f)?.name ?? f, auth: getIn(file?.json, ["request", "auth"]), hasFile: Boolean(file) });
      }
      const r = inheritedAuth(levels);
      if (live) setInherited({ from: r.from?.kind === "folder" ? t("api.auth.fromFolder", { name: r.from.name }) : t("api.auth.fromCollection"), kind: authKind(r.auth) });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub, authKindNow, path, pane.diskVersion]);

  const runtime: Json = isObject(doc.runtime) ? doc.runtime : {};
  const setRuntime = (key: string, value: unknown[] | undefined) => update((x) => setList(x, ["runtime", key], value));
  const queryRows = params.filter((p) => p.type !== "path");
  const pathRows = params.filter((p) => p.type === "path");
  const headers = list<KvRow>(http.headers);
  const assertions = list(runtime.assertions);
  const examples = list(doc.examples);
  const settings: Json = isObject(doc.settings) ? doc.settings : {};
  const setSetting = (key: string, value: unknown) => update((x) => setIn(x, ["settings", key], value));
  const scriptCount = list(runtime.scripts).filter((s) => str(s.code).trim()).length;
  const tags = list<string>(getIn(doc, ["info", "tags"]));

  const subTabs: [SubTab, string, number | boolean][] = [
    ["params", t("api.req.params"), params.filter((p) => !p.disabled).length],
    ["headers", t("api.req.headers"), headers.filter((h) => !h.disabled).length],
    ["body", t("api.req.body"), bodyMode(activeBody(http.body)) !== "none"],
    ["auth", t("api.req.auth"), authKindNow !== "none" && authKindNow !== "inherit"],
    ["vars", t("api.req.vars"), list(runtime.variables).length + actionRows(runtime.actions).length],
    ["assert", t("api.req.assert"), assertions.length],
    ["script", t("api.req.script"), scriptCount],
    ["settings", t("api.req.settings"), false],
    ["docs", t("api.req.docs"), Boolean(str(doc.docs).trim())],
  ];
  if (examples.length) subTabs.push(["examples", t("api.req.examples"), examples.length]);

  const saveExample = (bodyText: string, bodyType: string) => {
    if (!result || ro) return;
    const name = t("api.examples.defaultName", { n: examples.length + 1, status: result.summary.status ?? "" });
    update((x) => setIn(x, ["examples"], [...list(x.examples), makeExample(name, x, result.summary.request, result.summary, bodyText, bodyType)]));
    pane.toast(t("api.examples.added"));
  };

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

  const custom = !METHODS.includes(method);
  return (
    <VarIndexContext.Provider value={vars}>
      <div className="api-editor" style={{ display: visible ? "flex" : "none" }} onKeyDownCapture={keyDown}>
        {d.conflict && <ConflictBanner kind={d.conflict} onReload={() => void d.reload()} onKeep={d.keepMine} onOverwrite={() => void d.save(true)} />}
        <div className="api-urlbar">
          <select className={`text-input api-method api-m-${methodClass(method)}`} value={method} disabled={ro} onChange={(e) => setHttp("method", e.target.value)}>
            {METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            {custom && <option value={method}>{method}</option>}
          </select>
          <VarInput className="api-url" inputRef={urlInput} value={url} onChange={setUrl} onPaste={pasteUrl} readOnly={ro} placeholder={t("api.url.placeholder")} />
          {sending ? (
            <button type="button" className="btn-ghost btn-sm api-send" onClick={cancel}>
              <Square size={12} /> {t("api.resp.cancel")}
            </button>
          ) : (
            <button type="button" className="btn-primary btn-sm api-send" onClick={() => void send()} title="Ctrl+Enter">
              <Send size={12} /> {t("api.url.send")}
            </button>
          )}
          <button type="button" className="btn-ghost btn-sm" title={`${t("api.url.save")} (Ctrl+S)`} disabled={ro || !d.dirty} onClick={() => void d.save()}>
            <Save size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={t("api.code.copyCurl")} onClick={() => void copyCurl()}>
            <Copy size={13} />
          </button>
          <button type="button" className="btn-ghost btn-sm" title={t("api.code.generate")} onClick={() => pane.showCode(path, d.doc ?? undefined)}>
            <Code2 size={13} />
          </button>
        </div>
        <div ref={box} className={`api-split ${horizontal ? "horizontal" : "vertical"}`}>
          <div className="api-req" style={{ flexBasis: `${split * 100}%` }}>
            <div className="api-subtabs">
              {subTabs.map(([k, label, n]) => (
                <button key={k} type="button" className={`api-subtab ${sub === k ? "active" : ""}`} onClick={() => setSub(k)}>
                  {label}
                  {typeof n === "number" ? n > 0 && <span className="api-count">{n}</span> : n && <span className="api-dot" />}
                </button>
              ))}
            </div>
            <div className="api-req-body">
              {sub === "params" && (
                <div className="api-scroll">
                  <div className="api-section-title">{t("api.req.query")}</div>
                  <KvTable rows={queryRows} newRow={() => ({ type: "query" as const })} onChange={(rows) => setParams([...rows, ...pathRows])} description bulk readOnly={ro} />
                  <div className="api-section-title">{t("api.req.pathParams")}</div>
                  <KvTable rows={pathRows} onChange={(rows) => setParams([...queryRows, ...rows])} fixedNames noToggle description readOnly={ro} emptyHint={t("api.req.pathHint")} />
                </div>
              )}
              {sub === "headers" && (
                <div className="api-scroll">
                  <KvTable rows={headers} onChange={(rows) => setHttp("headers", rows.length ? rows : undefined)} suggestions={COMMON_HEADERS} description bulk readOnly={ro} />
                </div>
              )}
              {sub === "body" && <BodyEditor body={http.body} onChange={(b) => setHttp("body", b)} readOnly={ro} />}
              {sub === "auth" && (
                <div className="api-scroll">
                  <AuthEditor auth={http.auth} onChange={(a) => setHttp("auth", a)} allowInherit inherited={inherited} readOnly={ro} />
                </div>
              )}
              {sub === "vars" && (
                <div className="api-scroll">
                  <div className="api-section-title">{t("api.vars.request")}</div>
                  <VariablesTable rows={list<KvRow>(runtime.variables)} onChange={(rows) => setRuntime("variables", rows)} readOnly={ro} />
                  <div className="api-section-title">{t("api.vars.postResponse")}</div>
                  <div className="api-muted api-section-hint">{t("api.vars.postResponseHint")}</div>
                  <KvTable<ActionRow>
                    rows={actionRows(runtime.actions)}
                    onChange={(rows) => setRuntime("actions", actionsFromRows(runtime.actions, rows))}
                    namePlaceholder={t("api.vars.varName")}
                    valuePlaceholder="res.body.id"
                    readOnly={ro}
                  />
                </div>
              )}
              {sub === "assert" && (
                <div className="api-scroll">
                  <AssertTable rows={assertions} onChange={(rows) => setRuntime("assertions", rows)} readOnly={ro} />
                </div>
              )}
              {sub === "script" && <ScriptsEditor scripts={runtime.scripts} onChange={(s) => setRuntime("scripts", s)} readOnly={ro} />}
              {sub === "settings" && (
                <div className="api-scroll api-settings">
                  <label className="checkbox-row">
                    <input type="checkbox" disabled={ro} checked={settings.encodeUrl !== false} onChange={(e) => setSetting("encodeUrl", e.target.checked)} />
                    <span>{t("api.settings.encodeUrl")}</span>
                  </label>
                  <label className="checkbox-row">
                    <input type="checkbox" disabled={ro} checked={settings.followRedirects !== false} onChange={(e) => setSetting("followRedirects", e.target.checked)} />
                    <span>{t("api.settings.followRedirects")}</span>
                  </label>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.settings.maxRedirects")}</span>
                    <input className="text-input api-num" type="number" min={0} disabled={ro} value={typeof settings.maxRedirects === "number" ? settings.maxRedirects : 5} onChange={(e) => setSetting("maxRedirects", Math.max(0, Number(e.target.value) || 0))} />
                  </div>
                  <label className="checkbox-row">
                    <input type="checkbox" disabled={ro} checked={settings.forwardAuthorizationHeader !== false} onChange={(e) => setSetting("forwardAuthorizationHeader", e.target.checked)} />
                    <span>{t("api.settings.forwardAuth")}</span>
                  </label>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.settings.timeout")}</span>
                    <input className="text-input api-num" type="number" min={0} disabled={ro} value={typeof settings.timeout === "number" ? settings.timeout : 0} onChange={(e) => setSetting("timeout", Math.max(0, Number(e.target.value) || 0))} />
                    <span className="api-muted">{t("api.settings.timeoutHint")}</span>
                  </div>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.settings.httpVersion")}</span>
                    <select className="text-input api-num" disabled={ro} value={str(settings.httpVersion) || "auto"} onChange={(e) => setSetting("httpVersion", e.target.value === "auto" && settings.httpVersion === undefined ? undefined : e.target.value)}>
                      <option value="auto">{t("api.settings.auto")}</option>
                      <option value="1.1">HTTP/1.1</option>
                      <option value="2">HTTP/2</option>
                      {str(settings.httpVersion) === "inherit" && <option value="inherit">inherit</option>}
                    </select>
                  </div>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.settings.omitHeaders")}</span>
                    <input
                      className="text-input"
                      disabled={ro}
                      placeholder="User-Agent, Accept-Encoding"
                      key={`omit:${list<string>(settings.omitHeaders).join(",")}`}
                      defaultValue={list<string>(settings.omitHeaders).join(", ")}
                      onBlur={(e) => {
                        const names = e.target.value.split(",").map((s) => s.trim()).filter(Boolean);
                        setSetting("omitHeaders", names.length ? names : undefined);
                      }}
                    />
                  </div>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.settings.tags")}</span>
                    <input
                      className="text-input"
                      disabled={ro}
                      placeholder="smoke, users"
                      key={`tags:${tags.join(",")}`}
                      defaultValue={tags.join(", ")}
                      onBlur={(e) => {
                        const next = e.target.value.split(",").map((s) => s.trim()).filter(Boolean);
                        update((x) => setList(x, ["info", "tags"], next));
                      }}
                    />
                  </div>
                </div>
              )}
              {sub === "docs" && <DocsEditor value={str(doc.docs)} onChange={(text) => update((x) => setIn(x, ["docs"], text.trim() ? text : undefined))} readOnly={ro} />}
              {sub === "examples" && <ExamplesList examples={examples} onChange={(next) => update((x) => setList(x, ["examples"], next))} readOnly={ro} />}
            </div>
          </div>
          <div className="api-splitter" onMouseDown={startDrag} />
          <div className="api-resp-pane">
            <ResponseView result={result} sending={Boolean(sending)} onCancel={cancel} error={sendError} onSaveExample={ro ? undefined : saveExample} />
          </div>
        </div>
      </div>
    </VarIndexContext.Provider>
  );
};

/** Request / folder / collection variables: name, value (typed values keep their type), enabled. */
export const VariablesTable: React.FC<{ rows: KvRow[]; onChange: (rows: KvRow[]) => void; readOnly?: boolean }> = ({ rows, onChange, readOnly }) => {
  const { t } = useTranslation();
  return (
    <KvTable
      rows={rows}
      onChange={onChange}
      readOnly={readOnly}
      description
      extraHeader={t("api.vars.type")}
      renderValue={(row, set) => {
        const v = typedValue(row.value);
        return (
          <VarInput
            value={v.text}
            readOnly={readOnly}
            title={v.variants ? t("api.vars.variantsHint") : undefined}
            onChange={(text) => set({ ...row, value: withTypedValue(row.value, text, v.type) as string })}
          />
        );
      }}
      renderExtra={(row, set) => {
        const v = typedValue(row.value);
        return (
          <select className="api-kv-input" value={v.type} disabled={readOnly} onChange={(e) => set({ ...row, value: withTypedValue(row.value, v.text, e.target.value) as string })}>
            {VALUE_TYPES.map((x) => (
              <option key={x} value={x}>
                {t(`api.vars.t.${x}`)}
              </option>
            ))}
          </select>
        );
      }}
    />
  );
};

/** The Assert table: expression, Bruno's operator, value (unary operators take none). */
export const AssertTable: React.FC<{ rows: Json[]; onChange: (rows: Json[]) => void; readOnly?: boolean }> = ({ rows, onChange, readOnly }) => {
  const { t } = useTranslation();
  const set = (i: number, row: Json) => onChange(rows.map((r, j) => (j === i ? row : r)));
  return (
    <div className="api-kv">
      <table className="api-kv-table">
        <thead>
          <tr>
            <th className="api-kv-check" />
            <th>{t("api.assert.expression")}</th>
            <th className="api-assert-op">{t("api.assert.operator")}</th>
            <th>{t("api.assert.value")}</th>
            <th className="api-kv-del" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const op = str(r.operator) || "eq";
            return (
              <tr key={i} className={r.disabled ? "disabled" : ""}>
                <td className="api-kv-check">
                  <input type="checkbox" checked={r.disabled !== true} disabled={readOnly} onChange={(e) => set(i, { ...r, disabled: e.target.checked ? undefined : true })} />
                </td>
                <td>
                  <input className="api-kv-input mono" spellCheck={false} value={str(r.expression)} placeholder="res.status" readOnly={readOnly} onChange={(e) => set(i, { ...r, expression: e.target.value })} />
                </td>
                <td className="api-assert-op">
                  <select className="api-kv-input" value={op} disabled={readOnly} onChange={(e) => set(i, { ...r, operator: e.target.value, value: operatorTakesValue(e.target.value) ? r.value ?? "" : "" })}>
                    {!(ASSERT_OPERATORS as readonly string[]).includes(op) && <option value={op}>{op}</option>}
                    {ASSERT_OPERATORS.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                </td>
                <td>{operatorTakesValue(op) && <VarInput value={str(r.value)} placeholder={op === "between" ? "1, 10" : "200"} readOnly={readOnly} onChange={(v) => set(i, { ...r, value: v })} />}</td>
                <td className="api-kv-del">
                  {!readOnly && (
                    <button type="button" className="btn-ghost btn-xs" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!readOnly && (
        <div className="api-kv-tools">
          <button type="button" className="btn-ghost btn-xs" onClick={() => onChange([...rows, { expression: rows.length ? "" : "res.status", operator: "eq", value: rows.length ? "" : "200" }])}>
            + {t("api.assert.add")}
          </button>
        </div>
      )}
    </div>
  );
};

/** Saved example responses of a request. */
const ExamplesList: React.FC<{ examples: Json[]; onChange: (next: Json[]) => void; readOnly?: boolean }> = ({ examples, onChange, readOnly }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="api-scroll api-examples">
      {examples.map((ex, i) => {
        const resp = isObject(ex.response) ? ex.response : {};
        const body = isObject(resp.body) ? resp.body : {};
        const status = typeof resp.status === "number" ? resp.status : undefined;
        return (
          <div key={i} className="api-example">
            <div className="api-example-head">
              <input className="api-kv-input" value={str(ex.name)} readOnly={readOnly} onChange={(e) => onChange(examples.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              {status !== undefined && <span className={`api-status api-status-${status < 300 ? "ok" : status < 400 ? "redirect" : status < 500 ? "client" : "server"}`}>{status}</span>}
              <button type="button" className="btn-ghost btn-xs" onClick={() => setOpen(open === i ? null : i)}>
                {open === i ? t("api.examples.hide") : t("api.examples.show")}
              </button>
              {!readOnly && (
                <button type="button" className="btn-ghost btn-xs" title={t("api.kv.remove")} onClick={() => onChange(examples.filter((_, j) => j !== i))}>
                  <Trash2 size={12} />
                </button>
              )}
            </div>
            {open === i && <pre className="api-raw api-example-body">{str(body.data) || t("api.resp.noBody")}</pre>}
          </div>
        );
      })}
    </div>
  );
};
