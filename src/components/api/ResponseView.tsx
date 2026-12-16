// The response of a request: status, time and size, then Body (pretty / raw / preview / hex),
// Headers, Cookies, Timeline, and the script results when the engine reports them. Bodies are
// fetched as raw bytes (`api_response_body`); big ones only in part, with "save as".
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BookmarkPlus, CheckCircle2, Copy, Download, Loader2, Square, XCircle } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiSendResult } from "../../types/api";
import { bodyKind, charsetOf, decodeText, formatBytes, formatMs, headerValue, hexRows, jsonFilter, responseCookies, sniffImage, statusClass, type BodyKind } from "../../utils/apiResponse";
import { JsonTree } from "../JsonTree";
import { JsonView } from "../JsonView";
import { TimelineView } from "./TimelineView";

/** Bytes fetched for the viewer; bigger bodies show this much and offer "save as". */
const VIEW_LIMIT = 4 * 1024 * 1024;
/** Bytes shown in the hex view. */
const HEX_LIMIT = 64 * 1024;
/** Characters shown in the raw view. */
const RAW_LIMIT = 2 * 1024 * 1024;

type Tab = "body" | "headers" | "cookies" | "timeline" | "tests" | "console";
type BodyView = "pretty" | "raw" | "preview" | "hex";

export interface ResponseViewProps {
  result: ApiSendResult | null;
  sending: boolean;
  onCancel: () => void;
  /** The send command itself failed. */
  error?: string;
  /** Adds the response to the request's examples. */
  onSaveExample?: (bodyText: string, bodyType: string) => void;
}

export const ResponseView: React.FC<ResponseViewProps> = ({ result, sending, onCancel, error, onSaveExample }) => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("body");
  const [view, setView] = useState<BodyView>("pretty");
  const [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState("");
  const summary = result?.summary;
  const contentType = headerValue(summary?.headers, "content-type");

  // Fetch the body of each new response.
  useEffect(() => {
    setBytes(null);
    setLoadError("");
    const id = result?.responseId;
    if (!id || !summary) return;
    let live = true;
    void apiBackend
      .responseBody(id, 0, Math.min(summary.bodySize || VIEW_LIMIT, VIEW_LIMIT))
      .then((buf) => live && setBytes(new Uint8Array(buf)))
      .catch((e) => live && setLoadError(String(e)));
    return () => {
      live = false;
    };
  }, [result, summary]);

  const kind: BodyKind = useMemo(() => (bytes ? bodyKind(contentType, bytes) : "empty"), [bytes, contentType]);
  const text = useMemo(() => (bytes && kind !== "binary" && kind !== "image" ? decodeText(bytes, charsetOf(contentType)) : ""), [bytes, kind, contentType]);
  const parsed = useMemo(() => {
    if (kind !== "json" || !text) return { ok: false as const };
    try {
      return { ok: true as const, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false as const };
    }
  }, [kind, text]);
  const filtered = useMemo(() => {
    if (!parsed.ok || !filter.trim()) return null;
    try {
      return { value: jsonFilter(parsed.value, filter) };
    } catch (e) {
      return { error: String(e instanceof Error ? e.message : e) };
    }
  }, [parsed, filter]);
  const imageUrl = useMemo(() => {
    if (kind !== "image" || !bytes) return null;
    const type = contentType?.split(";")[0].trim() || sniffImage(bytes) || "application/octet-stream";
    return URL.createObjectURL(new Blob([bytes], { type }));
  }, [kind, bytes, contentType]);
  useEffect(() => () => void (imageUrl && URL.revokeObjectURL(imageUrl)), [imageUrl]);

  const cookies = useMemo(() => responseCookies(summary?.headers ?? []), [summary]);
  const partial = Boolean(summary && bytes && summary.bodySize > bytes.length);
  const tests = summary?.tests;
  const asserts = summary?.assertions;
  const hasTests = Boolean(tests?.length || asserts?.length || summary?.scriptErrors?.length);
  const logs = summary?.logs;

  // Show what makes sense for the new body.
  useEffect(() => {
    if (kind === "html" || kind === "image") setView(kind === "image" ? "preview" : "pretty");
    else if (kind === "binary") setView("hex");
    else setView("pretty");
  }, [kind]);

  const saveAs = async () => {
    if (!result?.responseId) return;
    const ext = kind === "json" ? "json" : kind === "html" ? "html" : kind === "xml" ? "xml" : kind === "text" ? "txt" : "bin";
    const path = await backend.pickSavePath(t("api.resp.saveAs"), `response.${ext}`);
    if (!path) return;
    try {
      await apiBackend.saveResponse(result.responseId, path);
    } catch (e) {
      setLoadError(String(e));
    }
  };

  if (sending) {
    return (
      <div className="api-resp api-resp-center">
        <Loader2 size={20} className="spin" />
        <span>{t("api.resp.sending")}</span>
        <button type="button" className="btn-ghost btn-sm" onClick={onCancel}>
          <Square size={12} /> {t("api.resp.cancel")}
        </button>
      </div>
    );
  }
  if (error) {
    return (
      <div className="api-resp api-resp-center">
        <div className="api-error-card">
          <XCircle size={16} />
          <pre>{error}</pre>
        </div>
      </div>
    );
  }
  if (!result || !summary) {
    return (
      <div className="api-resp api-resp-center api-muted">
        <span>{t("api.resp.empty")}</span>
        <span className="api-keys">Ctrl+Enter · Ctrl+S</span>
      </div>
    );
  }

  const bodyTabs: BodyView[] = ["pretty", "raw", "preview", "hex"];
  const tabs: [Tab, string, number?][] = [
    ["body", t("api.resp.tab.body")],
    ["headers", t("api.resp.tab.headers"), summary.headers.length],
    ["cookies", t("api.resp.tab.cookies"), cookies.length],
    ["timeline", t("api.resp.tab.timeline"), summary.timeline.length > 1 ? summary.timeline.length : undefined],
  ];
  if (hasTests) tabs.push(["tests", t("api.resp.tab.tests"), (tests?.length ?? 0) + (asserts?.length ?? 0)]);
  if (logs?.length) tabs.push(["console", t("api.resp.tab.console"), logs.length]);
  const failedTests = [...(tests ?? []), ...(asserts ?? [])].filter((x) => !x.passed).length;

  return (
    <div className="api-resp">
      <div className="api-resp-bar">
        {summary.status !== undefined ? (
          <span className={`api-status api-status-${statusClass(summary.status)}`}>
            {summary.status} {summary.statusText}
          </span>
        ) : (
          <span className="api-status api-status-none">{t("api.resp.noStatus")}</span>
        )}
        <span className="api-resp-meta" title={t("api.resp.timeHint")}>
          {formatMs(summary.totalMs)}
        </span>
        <span className="api-resp-meta" title={t("api.resp.sizeHint", { body: formatBytes(summary.bodySize), wire: formatBytes(summary.wireSize) })}>
          {formatBytes(summary.bodySize)}
          {summary.wireSize !== summary.bodySize && summary.wireSize > 0 && <span className="api-muted"> / {formatBytes(summary.wireSize)}</span>}
        </span>
        {summary.httpVersion && <span className="api-badge">{summary.httpVersion}</span>}
        {hasTests && (
          <span className={`api-badge ${failedTests ? "api-badge-danger" : "api-badge-ok"}`}>
            {failedTests ? t("api.resp.testsFailed", { count: failedTests }) : t("api.resp.testsPassed")}
          </span>
        )}
        <span className="api-spacer" />
        {result.responseId && (
          <>
            <button type="button" className="btn-ghost btn-xs" title={t("api.resp.copy")} disabled={!text} onClick={() => void backend.writeClipboard(text)}>
              <Copy size={12} />
            </button>
            <button type="button" className="btn-ghost btn-xs" title={t("api.resp.saveAs")} onClick={() => void saveAs()}>
              <Download size={12} />
            </button>
            {onSaveExample && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                title={t("api.resp.saveExample")}
                onClick={() => onSaveExample(kind === "binary" || kind === "image" ? "" : text, kind === "json" || kind === "xml" || kind === "html" ? kind : kind === "binary" || kind === "image" ? "binary" : "text")}
              >
                <BookmarkPlus size={12} />
              </button>
            )}
          </>
        )}
      </div>
      {summary.unresolved.length > 0 && (
        <div className="api-warn-strip">
          <AlertTriangle size={13} />
          <span>{t("api.resp.unresolved", { names: summary.unresolved.join(", ") })}</span>
        </div>
      )}
      {summary.error && (
        <div className="api-error-card">
          <XCircle size={16} />
          <pre>{summary.error}</pre>
        </div>
      )}
      {(summary.status !== undefined || summary.timeline.length > 0) && (
        <>
          <div className="api-subtabs">
            {tabs.map(([k, label, n]) => (
              <button key={k} type="button" className={`api-subtab ${tab === k ? "active" : ""}`} onClick={() => setTab(k)}>
                {label}
                {n ? <span className="api-count">{n}</span> : null}
              </button>
            ))}
            {tab === "body" && kind !== "empty" && (
              <>
                <span className="api-spacer" />
                <div className="api-seg">
                  {bodyTabs.map((v) => (
                    <button key={v} type="button" className={`btn-ghost btn-xs ${view === v ? "active" : ""}`} onClick={() => setView(v)}>
                      {t(`api.resp.view.${v}`)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <div className="api-resp-body">
            {tab === "body" && (
              <>
                {(partial || result.spilled) && (
                  <div className="api-warn-strip">
                    <AlertTriangle size={13} />
                    <span>{t("api.resp.partial", { shown: formatBytes(bytes?.length ?? 0), total: formatBytes(summary.bodySize) })}</span>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => void saveAs()}>
                      {t("api.resp.saveAs")}
                    </button>
                  </div>
                )}
                {loadError && <div className="api-error-card">{loadError}</div>}
                {!bytes && !loadError && result.responseId && <Loader2 size={14} className="spin" />}
                {bytes && kind === "empty" && <div className="api-empty-hint">{t("api.resp.noBody")}</div>}
                {bytes && kind !== "empty" && view === "pretty" && (
                  <>
                    {parsed.ok ? (
                      <div className="api-json">
                        <input className="text-input api-json-filter" placeholder={t("api.resp.filter")} value={filter} spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
                        {filtered && "error" in filtered ? (
                          <div className="api-muted">{filtered.error}</div>
                        ) : filtered ? (
                          filtered.value === undefined ? (
                            <div className="api-muted">{t("api.resp.filterNone")}</div>
                          ) : (
                            <JsonView value={filtered.value} className="api-json-tree" />
                          )
                        ) : (
                          <JsonTree value={parsed.value} openDepth={3} className="api-json-tree" />
                        )}
                      </div>
                    ) : kind === "image" ? (
                      imageUrl && <img className="api-image" src={imageUrl} alt="" />
                    ) : kind === "binary" ? (
                      <div className="api-empty-hint">{t("api.resp.binary")}</div>
                    ) : (
                      <pre className="api-raw">{text.slice(0, RAW_LIMIT)}</pre>
                    )}
                  </>
                )}
                {bytes && kind !== "empty" && view === "raw" && (
                  <pre className="api-raw">{kind === "binary" || kind === "image" ? decodeText(bytes.subarray(0, RAW_LIMIT), "latin1") : text.slice(0, RAW_LIMIT)}</pre>
                )}
                {bytes && kind !== "empty" && view === "preview" && (
                  <>
                    {kind === "image" && imageUrl ? (
                      <img className="api-image" src={imageUrl} alt="" />
                    ) : kind === "html" || kind === "xml" || kind === "text" ? (
                      // No scripts, an opaque origin: the page cannot reach Nexterm.
                      <iframe className="api-preview" sandbox="" srcDoc={kind === "html" ? text : `<pre style="white-space:pre-wrap">${escapeHtml(text)}</pre>`} title="preview" />
                    ) : parsed.ok ? (
                      <JsonView value={parsed.value} className="api-json-tree" />
                    ) : (
                      <div className="api-empty-hint">{t("api.resp.noPreview")}</div>
                    )}
                  </>
                )}
                {bytes && kind !== "empty" && view === "hex" && (
                  <pre className="api-hex">
                    {hexRows(bytes.subarray(0, HEX_LIMIT)).map((r) => (
                      <div key={r.offset}>
                        <span className="api-hex-off">{r.offset}</span> {r.hex} <span className="api-hex-ascii">{r.ascii}</span>
                      </div>
                    ))}
                    {bytes.length > HEX_LIMIT && <div className="api-muted">{t("api.resp.hexMore", { shown: formatBytes(HEX_LIMIT) })}</div>}
                  </pre>
                )}
              </>
            )}
            {tab === "headers" && (
              <table className="api-table">
                <tbody>
                  {summary.headers.map(([k, v], i) => (
                    <tr key={i}>
                      <td className="api-table-key">{k}</td>
                      <td className="api-break">{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {tab === "cookies" &&
              (cookies.length ? (
                <table className="api-table">
                  <thead>
                    <tr>
                      <th>{t("api.cookies.name")}</th>
                      <th>{t("api.cookies.value")}</th>
                      <th>{t("api.cookies.domain")}</th>
                      <th>{t("api.cookies.path")}</th>
                      <th>{t("api.cookies.expires")}</th>
                      <th>{t("api.cookies.flags")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cookies.map((c, i) => (
                      <tr key={i}>
                        <td className="api-table-key">{c.name}</td>
                        <td className="api-break">{c.value}</td>
                        <td>{c.domain ?? ""}</td>
                        <td>{c.path ?? ""}</td>
                        <td>{c.maxAge ? `max-age=${c.maxAge}` : c.expires ?? t("api.cookies.session")}</td>
                        <td>{[c.secure && "Secure", c.httpOnly && "HttpOnly", c.sameSite && `SameSite=${c.sameSite}`, c.partitioned && "Partitioned"].filter(Boolean).join(" ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="api-empty-hint">{t("api.resp.noCookies")}</div>
              ))}
            {tab === "timeline" && <TimelineView timeline={summary.timeline} />}
            {tab === "tests" && (
              <div className="api-tests">
                {summary.scriptErrors?.map((e, i) => (
                  <div key={`e${i}`} className="api-error-card">
                    <XCircle size={14} />
                    <pre>
                      {e.message}
                      {e.origin ? `\n${e.origin.file}${e.line ? `:${e.line}${e.column ? `:${e.column}` : ""}` : ""}` : ""}
                    </pre>
                  </div>
                ))}
                {tests?.map((r, i) => (
                  <div key={`t${i}`} className={`api-test ${r.passed ? "pass" : "fail"}`}>
                    {r.passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                    <span>{r.name}</span>
                    {r.error && <span className="api-test-error">{r.error}</span>}
                  </div>
                ))}
                {asserts?.map((r, i) => (
                  <div key={`a${i}`} className={`api-test ${r.passed ? "pass" : "fail"}`}>
                    {r.passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                    <span className="mono">
                      {r.lhsExpr} {r.rhsExpr}
                    </span>
                    {r.error && <span className="api-test-error">{r.error}</span>}
                  </div>
                ))}
              </div>
            )}
            {tab === "console" && (
              <div className="api-console">
                {logs?.map((l, i) => (
                  <div key={i} className={`api-log api-log-${l.level}`}>
                    {l.time !== undefined && <span className="api-muted">{new Date(l.time).toLocaleTimeString()}</span>}
                    <pre>{l.text}</pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
