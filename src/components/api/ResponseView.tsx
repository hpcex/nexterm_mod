// The response of a request: status, time and size, then Body (pretty / raw / preview / hex),
// Headers, Cookies, Timeline, server-sent events, and the script results (tests, assertions,
// console). While a response arrives its status and headers show first, events are listed live
// and it can be stopped. Bodies are fetched as raw bytes (`api_response_body`); big ones only in
// part, with "save as".
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BookmarkPlus, CheckCircle2, Copy, Download, Loader2, Square, XCircle } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiLogEntry, ApiSendResult, ApiTestResult } from "../../types/api";
import { filterLogs, LOG_PHASES, testCounts, type LiveResponse } from "../../utils/apiLive";
import { bodyKind, charsetOf, decodeText, formatBytes, formatMs, headerValue, hexRows, jsonFilter, responseCookies, sniffImage, statusClass, type BodyKind } from "../../utils/apiResponse";
import { JsonTree } from "../JsonTree";
import { JsonView } from "../JsonView";
import { SseEvents } from "./SseEvents";
import { TimelineView } from "./TimelineView";

/** Bytes fetched for the viewer; bigger bodies show this much and offer "save as". */
const VIEW_LIMIT = 4 * 1024 * 1024;
/** Bytes shown in the hex view. */
const HEX_LIMIT = 64 * 1024;
/** Characters shown in the raw view. */
const RAW_LIMIT = 2 * 1024 * 1024;

type Tab = "events" | "body" | "headers" | "cookies" | "timeline" | "tests" | "assertions" | "console";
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
}

export const ResponseView: React.FC<ResponseViewProps> = ({ result, sending, onCancel, live, error, onSaveExample, body, bodyTruncated }) => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("body");
  const [view, setView] = useState<BodyView>("pretty");
  const [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState("");
  const summary = result?.summary;
  const contentType = headerValue(summary?.headers, "content-type");
  const events = live?.sse ? live : null;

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

  if (sending && live?.status !== undefined) {
    // Status and headers arrived; the body (or an event stream) is still coming.
    return (
      <div className="api-resp">
        <div className="api-resp-bar">
          <span className={`api-status api-status-${statusClass(live.status)}`}>{live.status}</span>
          <span className="api-resp-meta api-muted">
            <Loader2 size={12} className="spin" /> {t("api.resp.receiving")} {live.received > 0 && formatBytes(live.received)}
          </span>
          <span className="api-spacer" />
          <button type="button" className="btn-danger btn-xs" onClick={onCancel} title={t("api.resp.stopHint")}>
            <Square size={11} /> {t("api.resp.stop")}
          </button>
        </div>
        <div className="api-resp-body">
          {live.sse ? (
            <SseEvents events={live.events} dropped={live.dropped} startedAt={live.startedAt} streaming />
          ) : (
            <table className="api-table">
              <tbody>
                {live.headers.map(([k, v], i) => (
                  <tr key={i}>
                    <td className="api-table-key">{k}</td>
                    <td className="api-break">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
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
        <span className="api-keys">Ctrl+Enter · Ctrl+S</span>
      </div>
    );
  }

  const bodyTabs: BodyView[] = ["pretty", "raw", "preview", "hex"];
  const tabs: [Tab, string, number?][] = [];
  if (events?.events.length) tabs.push(["events", t("api.resp.tab.events"), events.events.length + events.dropped]);
  tabs.push(
    ["body", t("api.resp.tab.body")],
    ["headers", t("api.resp.tab.headers"), summary.headers.length],
    ["cookies", t("api.resp.tab.cookies"), cookies.length],
    ["timeline", t("api.resp.tab.timeline"), summary.timeline.length > 1 ? summary.timeline.length : undefined]
  );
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
        <span className="api-resp-meta" title={t("api.resp.timeHint")}>
          {formatMs(summary.totalMs)}
        </span>
        <span className="api-resp-meta" title={t("api.resp.sizeHint", { body: formatBytes(summary.bodySize), wire: formatBytes(summary.wireSize) })}>
          {formatBytes(summary.bodySize)}
          {summary.wireSize !== summary.bodySize && summary.wireSize > 0 && <span className="api-muted"> / {formatBytes(summary.wireSize)}</span>}
        </span>
        {summary.httpVersion && <span className="api-badge">{summary.httpVersion}</span>}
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
            {tab === "events" && events && <SseEvents events={events.events} dropped={events.dropped} startedAt={events.startedAt} streaming={false} />}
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

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
