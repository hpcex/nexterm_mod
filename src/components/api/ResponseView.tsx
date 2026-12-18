// The response of a request: status, time and size, then Body (pretty / raw / preview / hex),
// Headers (table or text, sortable, copied as text or JSON), Cookies, Performance (the waterfall
// and traffic at a glance), Timeline, server-sent events, and the script results (tests,
// assertions, console). While a response arrives its status and headers show first, then the text of a text
// body as it comes in, or the server-sent events in the message log; it can be stopped, and an
// event stream can reconnect by itself. Bodies are fetched as raw bytes (`api_response_body`) and
// decoded in the charset the backend detected; big ones only in part, with "save as".
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BookmarkPlus, CheckCircle2, Copy, Download, Loader2, RotateCw, Square, XCircle } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiLogEntry, ApiSendResult, ApiTestResult } from "../../types/api";
import { filterLogs, liveLog, LOG_PHASES, testCounts, type LiveResponse } from "../../utils/apiLive";
import { bodyKind, charsetOf, decodeText, formatBytes, formatMs, headerValue, hexRows, jsonFilter, responseCookies, sniffImage, statusClass, type BodyKind } from "../../utils/apiResponse";
import { JsonTree } from "../JsonTree";
import { JsonView } from "../JsonView";
import { HeadersView } from "./HeadersView";
import { MessageLog } from "./MessageLog";
import { PerfView } from "./PerfView";
import { TimelineView } from "./TimelineView";
import "../../styles/api-view.css";

/** Text shown while a text body arrives (as in `src-tauri/src/api/live.rs`). */
const LIVE_BODY_LIMIT = 2 * 1024 * 1024;

/** Reconnecting an event stream (`useSender`). */
export interface SseControls {
  /** Reconnect when the stream ends or drops. */
  auto: boolean;
  setAuto: (on: boolean) => void;
  /** A reconnect is waiting: when it fires (Unix ms) and its attempt number. */
  pending: { at: number; attempt: number } | null;
  /** Gave up after this many attempts without events (0: did not). */
  gaveUp: number;
  reconnectNow: () => void;
  cancel: () => void;
}

/** Bytes fetched for the viewer; bigger bodies show this much and offer "save as". */
const VIEW_LIMIT = 4 * 1024 * 1024;
/** Bytes shown in the hex view. */
const HEX_LIMIT = 64 * 1024;
/** Characters shown in the raw view. */
const RAW_LIMIT = 2 * 1024 * 1024;

type Tab = "events" | "body" | "headers" | "cookies" | "performance" | "timeline" | "tests" | "assertions" | "console";
type BodyView = "pretty" | "raw" | "preview" | "hex";

export interface ResponseViewProps {
  result: ApiSendResult | null;
  sending: boolean;
  /** Stops the request (what arrived so far stays). */
  onCancel: () => void;
  /** The response while it arrives, and its server-sent events after. */
  live?: LiveResponse | null;
  /** The send command itself failed. */
  error?: string;
  /** Adds the response to the request's examples. */
  onSaveExample?: (bodyText: string, bodyType: string) => void;
  /** The body when it does not come from `responseId` (a response from the history). */
  body?: Uint8Array<ArrayBuffer> | null;
  /** The body is only the start of the response (history keeps a part). */
  bodyTruncated?: boolean;
  /** Reconnecting of event streams (live responses only). */
  sse?: SseControls;
  /** The send's id when the summary has none (a history entry from before request ids). */
  requestId?: string;
}

export const ResponseView: React.FC<ResponseViewProps> = ({ result, sending, onCancel, live, error, onSaveExample, body, bodyTruncated, sse, requestId }) => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("body");
  const [view, setView] = useState<BodyView>("pretty");
  const [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState("");
  const [liveTab, setLiveTab] = useState<"body" | "headers">("body");
  const summary = result?.summary;
  const contentType = headerValue(summary?.headers, "content-type");
  const events = live?.sse ? live : null;
  const eventLog = useMemo(() => (events ? liveLog(events) : null), [events]);
  // The backend's charset (BOM, Content-Type, the document's declaration or a guess such as GBK).
  const charset = result?.charset?.name ?? charsetOf(contentType);

  // Fetch the body of each new response.
  useEffect(() => {
    setBytes(null);
    setLoadError("");
    if (body !== undefined) {
      setBytes(body);
      return;
    }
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
  }, [result, summary, body]);

  const kind: BodyKind = useMemo(() => (bytes ? bodyKind(contentType, bytes) : "empty"), [bytes, contentType]);
  const text = useMemo(() => (bytes && kind !== "binary" && kind !== "image" ? decodeText(bytes, charset) : ""), [bytes, kind, charset]);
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
  const partial = Boolean(summary && bytes && (summary.bodySize > bytes.length || bodyTruncated));
  const tests = summary?.tests ?? [];
  const asserts = summary?.assertions ?? [];
  const scriptErrors = summary?.scriptErrors ?? [];
  const logs = useMemo(() => summary?.logs ?? [], [summary]);
  const counts = testCounts(summary);

  // A new response opens its events (a stream) or stays on the same tab when it has one.
  useEffect(() => {
    if (!summary) return;
    if (events?.events.length) setTab("events");
    else
      setTab((cur) => {
        const has: Record<Tab, boolean> = {
          events: false,
          body: true,
          headers: true,
          cookies: true,
          performance: summary.timeline.length > 0,
          timeline: true,
          tests: Boolean(summary.tests?.length || summary.scriptErrors?.length),
          assertions: Boolean(summary.assertions?.length),
          console: Boolean(summary.logs?.length),
        };
        return has[cur] ? cur : "body";
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary]);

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

  const reconnectToggle = sse && (
    <label className="api-sse-auto" title={t("api.view.sse.autoReconnectHint")}>
      <input type="checkbox" checked={sse.auto} onChange={(e) => sse.setAuto(e.target.checked)} /> {t("api.view.sse.autoReconnect")}
    </label>
  );

  if (sending && live && (live.status !== undefined || live.reconnecting)) {
    // Status and headers arrived (or a stream is reconnecting); the body or events are still coming.
    const headersTable = <HeadersView headers={live.headers} />;
    return (
      <div className="api-resp">
        <div className="api-resp-bar">
          {live.status !== undefined ? (
            <span className={`api-status api-status-${statusClass(live.status)}`}>{live.status}</span>
          ) : (
            <span className="api-status api-status-none">
              <RotateCw size={11} />
            </span>
          )}
          <span className="api-resp-meta api-muted">
            <Loader2 size={12} className="spin" />{" "}
            {live.status === undefined && live.reconnecting ? t("api.view.sse.reconnecting", { attempt: live.reconnecting }) : t("api.resp.receiving")}{" "}
            {live.received > 0 && formatBytes(live.received)}
          </span>
          <span className="api-spacer" />
          {live.sse && reconnectToggle}
          <button type="button" className="btn-danger btn-xs" onClick={onCancel} title={t("api.resp.stopHint")}>
            <Square size={11} /> {t("api.resp.stop")}
          </button>
        </div>
        {live.sse ? (
          <div className="api-resp-body api-resp-log">
            <MessageLog log={liveLog(live)} emptyHint={t("api.sse.waiting")} exportName="events" receiveOnly />
          </div>
        ) : (
          <>
            <div className="api-subtabs">
              {(["body", "headers"] as const).map((k) => (
                <button key={k} type="button" className={`api-subtab ${liveTab === k ? "active" : ""}`} onClick={() => setLiveTab(k)}>
                  {t(`api.view.live.${k}`)}
                  {k === "headers" && <span className="api-count">{live.headers.length}</span>}
                </button>
              ))}
            </div>
            <div className="api-resp-body">
              {liveTab === "headers" ? (
                headersTable
              ) : live.text ? (
                <>
                  {live.textCut && (
                    <div className="api-warn-strip">
                      <AlertTriangle size={13} />
                      <span>{t("api.view.live.cut", { size: formatBytes(LIVE_BODY_LIMIT) })}</span>
                    </div>
                  )}
                  <LiveText text={live.text} />
                </>
              ) : (
                <div className="api-empty-hint">{live.received > 0 ? t("api.view.live.binary") : t("api.view.live.waiting")}</div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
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
        <span className="api-keys api-resp-keys">
          {t("api.url.send")} Ctrl+Enter · {t("api.url.save")} Ctrl+S · {t("apiUx.save.saveAs")} Ctrl+Shift+S
        </span>
      </div>
    );
  }

  const bodyTabs: BodyView[] = ["pretty", "raw", "preview", "hex"];
  const tabs: [Tab, string, number?][] = [];
  if (events?.events.length) tabs.push(["events", t("api.resp.tab.events"), events.eventCount]);
  tabs.push(
    ["body", t("api.resp.tab.body")],
    ["headers", t("api.resp.tab.headers"), summary.headers.length],
    ["cookies", t("api.resp.tab.cookies"), cookies.length]
  );
  if (summary.timeline.length) tabs.push(["performance", t("apiPerf.tab")]);
  tabs.push(["timeline", t("api.resp.tab.timeline"), summary.timeline.length > 1 ? summary.timeline.length : undefined]);
  const openPerf = summary.timeline.length ? () => setTab("performance") : undefined;
  if (tests.length || scriptErrors.length) tabs.push(["tests", t("api.resp.tab.tests"), tests.length]);
  if (asserts.length) tabs.push(["assertions", t("api.resp.tab.assertions"), asserts.length]);
  if (logs.length) tabs.push(["console", t("api.resp.tab.console"), logs.length]);
  const failedTests = counts.failed;
  const hasTests = counts.total > 0 || scriptErrors.length > 0;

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
        <Pill className="api-pill-time" title={t("api.resp.timeHint")} onClick={openPerf}>
          {formatMs(summary.totalMs)}
        </Pill>
        <Pill className="api-pill-size" title={t("api.resp.sizeHint", { body: formatBytes(summary.bodySize), wire: formatBytes(summary.wireSize) })} onClick={openPerf}>
          {formatBytes(summary.bodySize)}
          {summary.wireSize !== summary.bodySize && summary.wireSize > 0 && <span className="api-muted"> / {formatBytes(summary.wireSize)}</span>}
        </Pill>
        {summary.httpVersion && <span className="api-badge">{summary.httpVersion}</span>}
        {charset && text && !/^utf-?8$/i.test(charset) && (
          <span
            className="api-badge api-charset"
            title={result.charset?.source ? t("api.view.charset.hint", { name: charset, source: t(`api.view.charset.source.${result.charset.source}`) }) : charset}
          >
            {t("api.view.charset.label", { name: charset })}
          </span>
        )}
        {summary.aborted && (
          <span className="api-badge" title={t("api.resp.abortedHint")}>
            {t("api.resp.aborted")}
          </span>
        )}
        {hasTests && (
          <span
            className={`api-badge api-badge-click ${failedTests || scriptErrors.length ? "api-badge-danger" : "api-badge-ok"}`}
            onClick={() => setTab(tests.length || scriptErrors.length || !asserts.length ? "tests" : "assertions")}
          >
            {scriptErrors.length && !counts.total
              ? t("api.resp.scriptFailed")
              : failedTests
                ? t("api.resp.testsFailed", { count: failedTests, total: counts.total })
                : t("api.resp.testsPassed", { count: counts.total })}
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
      {sse && events && (sse.pending || sse.gaveUp > 0) && (
        <div className="api-warn-strip api-sse-strip">
          <RotateCw size={13} />
          {sse.pending ? (
            <>
              <Countdown at={sse.pending.at} render={(seconds) => t("api.view.sse.reconnectIn", { seconds, attempt: sse.pending!.attempt })} />
              <button type="button" className="btn-ghost btn-xs" onClick={sse.reconnectNow}>
                {t("api.view.sse.reconnectNow")}
              </button>
              <button type="button" className="btn-ghost btn-xs" onClick={sse.cancel}>
                {t("api.view.sse.cancelReconnect")}
              </button>
            </>
          ) : (
            <span>{t("api.view.sse.gaveUp", { count: sse.gaveUp })}</span>
          )}
        </div>
      )}
      {(summary.status !== undefined || summary.timeline.length > 0 || Boolean(events?.events.length)) && (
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
            {tab === "events" && sse && (
              <>
                <span className="api-spacer" />
                {reconnectToggle}
              </>
            )}
          </div>
          <div className={`api-resp-body ${tab === "events" ? "api-resp-log" : ""}`}>
            {tab === "events" && eventLog && <MessageLog log={eventLog} emptyHint={t("api.sse.none")} exportName="events" receiveOnly />}
            {tab === "body" && (
              <>
                {(partial || result.spilled) && (
                  <div className="api-warn-strip">
                    <AlertTriangle size={13} />
                    <span>{t("api.resp.partial", { shown: formatBytes(bytes?.length ?? 0), total: formatBytes(summary.bodySize) })}</span>
                    {result.responseId && (
                      <button type="button" className="btn-ghost btn-xs" onClick={() => void saveAs()}>
                        {t("api.resp.saveAs")}
                      </button>
                    )}
                  </div>
                )}
                {loadError && <div className="api-error-card">{loadError}</div>}
                {!bytes && !loadError && result.responseId && body === undefined && <Loader2 size={14} className="spin" />}
                {!bytes && !result.responseId && body === undefined && summary.bodySize === 0 && <div className="api-empty-hint">{t("api.resp.noBody")}</div>}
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
            {tab === "headers" && <HeadersView headers={summary.headers} />}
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
            {tab === "performance" && <PerfView summary={summary} requestId={requestId} />}
            {tab === "timeline" && <TimelineView timeline={summary.timeline} />}
            {tab === "tests" && <ScriptTests tests={tests} errors={scriptErrors} />}
            {tab === "assertions" && (
              <div className="api-tests">
                <TestSummary total={asserts.length} failed={asserts.filter((x) => !x.passed).length} />
                {asserts.map((r, i) => (
                  <TestRow key={`a${i}`} name={r.name} passed={r.passed} error={r.error} mono />
                ))}
              </div>
            )}
            {tab === "console" && <ScriptConsole logs={logs} phases={LOG_PHASES} phaseLabel={(p) => t(`api.script.${p}`, { defaultValue: p })} />}
          </div>
        </>
      )}
    </div>
  );
};

/** Time or size in the response bar; a button to the Performance tab when there is one. */
const Pill: React.FC<{ className: string; title: string; onClick?: () => void; children: React.ReactNode }> = ({ className, title, onClick, children }) => {
  const { t } = useTranslation();
  return onClick ? (
    <button type="button" className={`api-pill ${className}`} title={`${title}\n${t("apiPerf.openHint")}`} onClick={onClick}>
      {children}
    </button>
  ) : (
    <span className={`api-pill ${className}`} title={title}>
      {children}
    </span>
  );
};

/** Script test results: the script errors, a pass / fail summary, then one row a test (`tag`: where it ran). */
export const ScriptTests: React.FC<{ tests: (ApiTestResult & { tag?: string })[]; errors: string[] }> = ({ tests, errors }) => (
  <div className="api-tests">
    {errors.map((e, i) => (
      <div key={`e${i}`} className="api-error-card api-script-error">
        <XCircle size={14} />
        <pre>{e}</pre>
      </div>
    ))}
    {tests.length > 0 && <TestSummary total={tests.length} failed={tests.filter((x) => !x.passed).length} />}
    {tests.map((r, i) => (
      <TestRow key={`t${i}`} name={r.name} passed={r.passed} error={r.error} tag={r.tag} />
    ))}
  </div>
);

/** `console.*` output of scripts, filtered by phase (`phases`: the order of the filter buttons). */
export const ScriptConsole: React.FC<{ logs: ApiLogEntry[]; phases: readonly string[]; phaseLabel: (phase: string) => string }> = ({ logs, phases, phaseLabel }) => {
  const { t } = useTranslation();
  const [phase, setPhase] = useState("");
  const shown = useMemo(() => filterLogs(logs, phase), [logs, phase]);
  return (
    <div className="api-console">
      <div className="api-seg api-console-phases">
        <button type="button" className={`btn-ghost btn-xs ${phase === "" ? "active" : ""}`} onClick={() => setPhase("")}>
          {t("api.console.all")} <span className="api-count">{logs.length}</span>
        </button>
        {phases
          .filter((p) => logs.some((l) => l.phase === p))
          .map((p) => (
            <button key={p} type="button" className={`btn-ghost btn-xs ${phase === p ? "active" : ""}`} onClick={() => setPhase(p)}>
              {phaseLabel(p)} <span className="api-count">{logs.filter((l) => l.phase === p).length}</span>
            </button>
          ))}
        <span className="api-spacer" />
        <button type="button" className="btn-ghost btn-xs" title={t("api.console.copy")} onClick={() => void backend.writeClipboard(shown.map((l) => `[${l.level}] ${l.text}`).join("\n"))}>
          <Copy size={12} />
        </button>
      </div>
      {shown.map((l, i) => (
        <div key={i} className={`api-log api-log-${l.level}`}>
          <span className={`api-log-level api-log-level-${l.level}`}>{l.level}</span>
          {!phase && <span className="api-log-phase">{phaseLabel(l.phase)}</span>}
          <pre>{l.text}</pre>
        </div>
      ))}
    </div>
  );
};

const TestSummary: React.FC<{ total: number; failed: number }> = ({ total, failed }) => {
  const { t } = useTranslation();
  return (
    <div className={`api-test-summary ${failed ? "fail" : "pass"}`}>
      {failed ? t("api.resp.summaryFailed", { passed: total - failed, failed, total }) : t("api.resp.summaryPassed", { count: total })}
    </div>
  );
};

const TestRow: React.FC<{ name: string; passed: boolean; error?: string; mono?: boolean; tag?: string }> = ({ name, passed, error, mono, tag }) => (
  <div className={`api-test ${passed ? "pass" : "fail"}`}>
    {passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
    {tag && <span className="api-log-phase">{tag}</span>}
    <span className={mono ? "mono" : ""}>{name}</span>
    {error && <span className="api-test-error">{error}</span>}
  </div>
);

/**
 * Body text as it arrives: only what is new is appended (a text node per update, not the whole
 * text again), and the view follows the end unless the user scrolled up.
 */
const LiveText: React.FC<{ text: string }> = ({ text }) => {
  const box = useRef<HTMLDivElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const shown = useRef(0);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = pre.current;
    if (!el) return;
    if (text.length < shown.current) {
      el.textContent = "";
      shown.current = 0;
    }
    if (text.length > shown.current) {
      el.appendChild(document.createTextNode(text.slice(shown.current)));
      shown.current = text.length;
    }
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <div
      ref={box}
      className="api-live-text"
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      <pre ref={pre} className="api-raw" />
    </div>
  );
};

/** Seconds left until `at`, ticking. */
const Countdown: React.FC<{ at: number; render: (seconds: number) => string }> = ({ at, render }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(h);
  }, [at]);
  return <span>{render(Math.max(0, Math.ceil((at - now) / 1000)))}</span>;
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
