// The collection runner tab: runs the requests of a folder (or the collection) in order, for some
// iterations or one per row of a CSV / JSON data file, with a delay and optionally stopping at the
// first failure, filtered by tags. WebSocket / gRPC / subscription / SSE requests end after the
// stream limits. A request fails when it could not be sent, an assertion or test failed or a
// script threw. Results arrive per request; the last run can be saved as a JUnit / HTML / JSON
// report.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight, CheckCircle2, ChevronDown, ChevronRight, CircleSlash, FileText, FolderOpen, Loader2, Play, Square, X, XCircle } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiRunnerItem, ApiRunnerResult } from "../../types/api";
import { filterRunnerItems, folderPaths, parseTags, runnableRequests, runnerItemHasDetail, runnerStats, runnerStatusText } from "../../utils/apiPaneOps";
import { formatMs, statusClass } from "../../utils/apiResponse";
import { methodClass, needsProtectedConfirm } from "../../utils/apiSession";
import { findNode } from "../../utils/apiTree";
import { useApiPane } from "./context";

const OPTS_KEY = "nexterm.api.runner";
const MAX_ROWS = 3000;

interface RunnerOptions {
  iterations: number;
  delayMs: number;
  bail: boolean;
  include: string;
  exclude: string;
  /** Stream requests end after this many messages (0: the kind's default) ... */
  streamMax: number;
  /** ... or this many seconds. */
  streamSec: number;
}

function readOptions(): RunnerOptions {
  const d: RunnerOptions = { iterations: 1, delayMs: 0, bail: false, include: "", exclude: "", streamMax: 0, streamSec: 10 };
  try {
    return { ...d, ...(JSON.parse(localStorage.getItem(OPTS_KEY) ?? "{}") as Partial<RunnerOptions>) };
  } catch {
    return d;
  }
}

export const RunnerTab: React.FC<{ visible: boolean; folder?: string }> = ({ visible, folder: initialFolder }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [folder, setFolder] = useState(initialFolder ?? "");
  const [environment, setEnvironment] = useState(pane.environment);
  const [opts, setOpts] = useState<RunnerOptions>(readOptions);
  const [dataFile, setDataFile] = useState("");
  const [running, setRunning] = useState<string | null>(null);
  const [items, setItems] = useState<ApiRunnerItem[]>([]);
  const [result, setResult] = useState<ApiRunnerResult | null>(null);
  const [error, setError] = useState("");
  const [only, setOnly] = useState<"all" | "failed">("all");
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const runningRef = useRef<string | null>(null);
  // Results of a long run arrive fast: collected here and shown once per frame.
  const pending = useRef<ApiRunnerItem[]>([]);
  const frame = useRef(0);
  const flush = () => {
    frame.current = 0;
    const add = pending.current;
    pending.current = [];
    if (!add.length) return;
    setItems((list) => list.concat(add));
    const el = listRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 40) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight));
  };

  // The tab follows "Run folder" from the tree.
  useEffect(() => {
    if (initialFolder !== undefined) setFolder(initialFolder);
  }, [initialFolder]);
  useEffect(() => {
    try {
      localStorage.setItem(OPTS_KEY, JSON.stringify(opts));
    } catch {
      /* a convenience */
    }
  }, [opts]);
  // A run still going when the tab closes is stopped.
  useEffect(
    () => () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      if (runningRef.current) void apiBackend.cancel(pane.paneId, runningRef.current).catch(() => undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const folders = useMemo(() => folderPaths(pane.snapshot.tree), [pane.snapshot.tree]);
  const include = useMemo(() => parseTags(opts.include), [opts.include]);
  const exclude = useMemo(() => parseTags(opts.exclude), [opts.exclude]);
  const planned = useMemo(() => runnableRequests(pane.snapshot.tree, folder, include, exclude), [pane.snapshot.tree, folder, include, exclude]);
  const hasStreams = planned.some((n) => n.kind === "grpc" || n.kind === "websocket");
  const stats = useMemo(() => runnerStats(items), [items]);
  const shown = useMemo(() => filterRunnerItems(items, only), [items, only]);
  const indexOf = useMemo(() => new Map(items.map((it, i) => [it, i])), [items]);
  // A long run lists its newest rows; the report has all of them.
  const rows = shown.length > MAX_ROWS ? shown.slice(shown.length - MAX_ROWS) : shown;
  const expected = dataFile ? 0 : planned.length * Math.max(1, opts.iterations);
  const set = (patch: Partial<RunnerOptions>) => setOpts((o) => ({ ...o, ...patch }));

  const start = async () => {
    if (running || !planned.length) return;
    // gRPC and WebSocket requests can change data too.
    const unsafe = planned.some((n) => needsProtectedConfirm(n.kind === "grpc" || n.kind === "websocket" ? "POST" : n.method ?? "POST", environment, pane.settings.protectedEnvironments));
    if (unsafe) {
      const a = await pane.ask({
        title: t("api.protected.title"),
        message: t("api.runner.protected", { env: environment }),
        okLabel: t("api.runner.start"),
        danger: true,
      });
      if (!a.ok) return;
    }
    const runId = `run-${Date.now().toString(36)}`;
    runningRef.current = runId;
    setRunning(runId);
    setItems([]);
    pending.current = [];
    setResult(null);
    setError("");
    setOpen(new Set());
    try {
      const r = await apiBackend.runnerStart(
        pane.paneId,
        {
          root: pane.root,
          folder,
          environment: environment || undefined,
          iterations: Math.max(1, opts.iterations),
          dataFile: dataFile || undefined,
          delayMs: Math.max(0, opts.delayMs),
          bail: opts.bail,
          includeTags: include,
          excludeTags: exclude,
          streamMaxMessages: opts.streamMax > 0 ? opts.streamMax : undefined,
          streamMaxMs: Math.round(Math.max(0.1, opts.streamSec || 10) * 1000),
          runId,
        },
        (item) => {
          pending.current.push(item);
          if (!frame.current) frame.current = requestAnimationFrame(flush);
        }
      );
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      pending.current = [];
      setResult(r);
      setItems(r.items);
    } catch (e) {
      flush();
      setError(String(e));
    } finally {
      runningRef.current = null;
      setRunning(null);
    }
  };

  const stop = () => running && void apiBackend.cancel(pane.paneId, running).catch(() => undefined);

  const pickData = async () => {
    const p = await backend.pickFile(t("api.runner.dataFile"), ["csv", "json"]);
    if (p) setDataFile(p);
  };

  const report = async (format: "junit" | "html" | "json") => {
    const ext = format === "junit" ? "xml" : format;
    const path = await backend.pickSavePath(t("api.runner.report"), `report.${ext}`, [{ name: format.toUpperCase(), extensions: [ext] }]);
    if (!path) return;
    try {
      await apiBackend.runnerReport(pane.paneId, format, path);
      pane.toast(t("api.runner.reportSaved"));
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const toggle = (i: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });

  const multiIteration = items.some((i) => i.iteration > 1);
  const done = stats.requests;

  return (
    <div className="api-runner" style={{ display: visible ? "flex" : "none" }}>
      <div className="api-runner-form">
        <div className="api-form-row">
          <span className="api-form-label">{t("api.runner.scope")}</span>
          <select className="text-input" value={folder} disabled={Boolean(running)} onChange={(e) => setFolder(e.target.value)}>
            <option value="">{t("api.runner.wholeCollection", { name: pane.snapshot.name })}</option>
            {folders.map((f) => (
              <option key={f.path} value={f.path}>
                {"  ".repeat(f.depth + 1)}
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <div className="api-form-row">
          <span className="api-form-label">{t("api.toolbar.environment")}</span>
          <select className="text-input" value={environment} disabled={Boolean(running)} onChange={(e) => setEnvironment(e.target.value)}>
            <option value="">{t("api.toolbar.noEnvironment")}</option>
            {pane.snapshot.environments.map((e) => (
              <option key={e.path} value={e.name}>
                {e.name}
              </option>
            ))}
          </select>
        </div>
        <div className="api-form-row">
          <span className="api-form-label">{t("api.runner.iterations")}</span>
          <input className="text-input api-num" type="number" min={1} max={10000} disabled={Boolean(running) || Boolean(dataFile)} value={opts.iterations} onChange={(e) => set({ iterations: Math.max(1, Math.min(10000, Number(e.target.value) || 1)) })} />
          <span className="api-form-label api-runner-inline">{t("api.runner.delay")}</span>
          <input className="text-input api-num" type="number" min={0} disabled={Boolean(running)} value={opts.delayMs} onChange={(e) => set({ delayMs: Math.max(0, Number(e.target.value) || 0) })} />
          <span className="api-muted">ms</span>
        </div>
        <div className="api-form-row">
          <span className="api-form-label">{t("api.runner.dataFile")}</span>
          <input className="text-input" readOnly value={dataFile} placeholder={t("api.runner.dataHint")} title={dataFile} />
          <button type="button" className="btn-ghost btn-xs" disabled={Boolean(running)} onClick={() => void pickData()}>
            <FolderOpen size={12} />
          </button>
          {dataFile && (
            <button type="button" className="btn-ghost btn-xs" disabled={Boolean(running)} onClick={() => setDataFile("")}>
              <X size={12} />
            </button>
          )}
        </div>
        <div className="api-form-row">
          <span className="api-form-label">{t("api.runner.includeTags")}</span>
          <input className="text-input" placeholder="smoke, users" disabled={Boolean(running)} value={opts.include} onChange={(e) => set({ include: e.target.value })} />
        </div>
        <div className="api-form-row">
          <span className="api-form-label">{t("api.runner.excludeTags")}</span>
          <input className="text-input" placeholder="slow" disabled={Boolean(running)} value={opts.exclude} onChange={(e) => set({ exclude: e.target.value })} />
        </div>
        <div className="api-form-row" title={t("api.runner.streamHint")}>
          <span className="api-form-label">{t("api.runner.streams")}</span>
          <span className="api-muted api-runner-inline">{t("api.runner.streamMax")}</span>
          <input
            className="text-input api-num"
            type="number"
            min={0}
            max={1000}
            placeholder={t("api.runner.streamMaxPlaceholder")}
            disabled={Boolean(running)}
            value={opts.streamMax || ""}
            onChange={(e) => set({ streamMax: Math.max(0, Math.min(1000, Math.floor(Number(e.target.value) || 0))) })}
          />
          <span className="api-muted">{t("api.runner.streamMaxUnit")}</span>
          <input
            className="text-input api-num"
            type="number"
            min={0.1}
            max={600}
            step={0.5}
            disabled={Boolean(running)}
            value={opts.streamSec}
            onChange={(e) => set({ streamSec: Math.max(0.1, Math.min(600, Number(e.target.value) || 10)) })}
          />
          <span className="api-muted">{t("api.runner.streamMs")}</span>
        </div>
        {hasStreams && <div className="api-hint">{t("api.runner.streamHint")}</div>}
        <div className="api-form-row">
          <span className="api-form-label" />
          <label className="checkbox-row">
            <input type="checkbox" checked={opts.bail} disabled={Boolean(running)} onChange={(e) => set({ bail: e.target.checked })} />
            <span>{t("api.runner.bail")}</span>
          </label>
        </div>
        <div className="api-runner-actions">
          {running ? (
            <button type="button" className="btn-danger btn-sm" onClick={stop}>
              <Square size={12} /> {t("api.runner.stop")}
            </button>
          ) : (
            <button type="button" className="btn-primary btn-sm" disabled={!planned.length} onClick={() => void start()}>
              <Play size={12} /> {t("api.runner.start")}
            </button>
          )}
          <span className="api-muted">{dataFile ? t("api.runner.plannedData", { count: planned.length }) : t("api.runner.planned", { count: planned.length, total: expected })}</span>
        </div>
        {!pane.trusted && <div className="api-hint">{t("api.runner.untrusted")}</div>}
      </div>
      <div className="api-runner-results">
        <div className="api-resp-bar">
          {running && <Loader2 size={13} className="spin" />}
          {(done > 0 || result) && (
            <>
              <span className="api-badge api-badge-ok">{t("api.runner.passed", { count: stats.passed })}</span>
              {stats.failed > 0 && <span className="api-badge api-badge-danger">{t("api.runner.failed", { count: stats.failed })}</span>}
              {stats.skipped > 0 && <span className="api-badge">{t("api.runner.skippedCount", { count: stats.skipped })}</span>}
              <span className="api-resp-meta">
                {expected ? `${done}/${expected}` : done} · {formatMs(result?.totalMs ?? stats.totalMs)}
                {done > 0 && ` · ${t("api.runner.avg", { ms: formatMs(stats.avgMs) })}`}
              </span>
              {stats.assertions > 0 && <span className={stats.assertionsFailed ? "api-danger" : "api-muted"}>{t("api.runner.assertions", { passed: stats.assertions - stats.assertionsFailed, total: stats.assertions })}</span>}
              {stats.tests > 0 && <span className={stats.testsFailed ? "api-danger" : "api-muted"}>{t("api.runner.tests", { passed: stats.tests - stats.testsFailed, total: stats.tests })}</span>}
              {result?.stopped && <span className="api-badge">{t("api.runner.stopped")}</span>}
            </>
          )}
          <span className="api-spacer" />
          <div className="api-seg">
            <button type="button" className={`btn-ghost btn-xs ${only === "all" ? "active" : ""}`} onClick={() => setOnly("all")}>
              {t("api.runner.all")}
            </button>
            <button type="button" className={`btn-ghost btn-xs ${only === "failed" ? "active" : ""}`} onClick={() => setOnly("failed")}>
              {t("api.runner.onlyFailed")}
            </button>
          </div>
          {result && (
            <span className="api-runner-report">
              <FileText size={12} />
              {(["junit", "html", "json"] as const).map((f) => (
                <button key={f} type="button" className="btn-ghost btn-xs" title={t("api.runner.report")} onClick={() => void report(f)}>
                  {f === "junit" ? "JUnit" : f.toUpperCase()}
                </button>
              ))}
            </span>
          )}
        </div>
        {error && (
          <div className="api-error-card">
            <XCircle size={14} />
            <pre>{error}</pre>
          </div>
        )}
        <div ref={listRef} className="api-runner-list">
          {!items.length && !running && !error && <div className="api-empty-hint">{t("api.runner.empty")}</div>}
          {shown.length > rows.length && <div className="api-muted api-sse-more">{t("api.runner.older", { count: shown.length - rows.length })}</div>}
          {rows.map((it) => {
            const idx = indexOf.get(it) ?? 0;
            const isOpen = open.has(idx);
            const checks = [...(it.assertions ?? []), ...it.tests];
            const failedChecks = checks.filter((x) => !x.passed).length;
            const node = findNode(pane.snapshot.tree, it.path);
            const status = runnerStatusText(it);
            const detail = runnerItemHasDetail(it);
            const method = it.kind === "grpc" ? "grpc" : it.kind === "websocket" ? "websocket" : methodClass(it.method);
            return (
              <div key={idx} className={`api-runner-item ${it.skipped ? "skip" : it.passed ? "pass" : "fail"}`}>
                <div className="api-runner-row" onClick={() => toggle(idx)}>
                  {detail ? isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <span className="api-runner-caret" />}
                  {it.skipped ? <CircleSlash size={13} className="api-muted" /> : it.passed ? <CheckCircle2 size={13} className="api-ok" /> : <XCircle size={13} className="api-danger" />}
                  {multiIteration && <span className="api-muted api-runner-iter">#{it.iteration}</span>}
                  <span className={`api-tree-method api-m-${method}`}>{(it.method || it.kind || "").toUpperCase()}</span>
                  <span
                    className="api-runner-name"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (node) pane.openTab({ kind: "request", path: node.path, itemKind: node.kind });
                    }}
                    title={`${it.path}\n${it.url}`}
                  >
                    {it.name}
                  </span>
                  <span className="api-muted api-runner-url" title={it.url}>{it.url}</span>
                  <span className="api-spacer" />
                  {it.messages !== undefined && (
                    <span className="api-muted" title={it.ended ? t(`api.runner.ended.${it.ended}`, { defaultValue: it.ended }) : undefined}>
                      <ArrowLeftRight size={11} /> {it.messages}
                    </span>
                  )}
                  {checks.length > 0 && (
                    <span className={`api-badge ${failedChecks ? "api-badge-danger" : "api-badge-ok"}`}>
                      {checks.length - failedChecks}/{checks.length}
                    </span>
                  )}
                  {(it.scriptErrors?.length ?? 0) > 0 && <span className="api-badge api-badge-danger">JS</span>}
                  {status !== undefined ? (
                    <span className={`api-status api-status-${it.kind === "grpc" ? (it.status === 0 ? "ok" : "server") : statusClass(it.status)}`}>{status}</span>
                  ) : it.skipped ? (
                    <span className="api-status api-status-none">—</span>
                  ) : (
                    <span className="api-status api-status-none">ERR</span>
                  )}
                  <span className="api-resp-meta api-runner-ms">{formatMs(it.ms)}</span>
                </div>
                {isOpen && (
                  <div className="api-runner-detail">
                    {it.skipped && <div className="api-muted">{t("api.runner.skipped")}</div>}
                    {it.error && <pre className="api-test-error">{it.error}</pre>}
                    {(it.assertions ?? []).map((x, i) => (
                      <div key={`a${i}`} className={`api-test ${x.passed ? "pass" : "fail"}`}>
                        {x.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                        <span className="api-muted">{t("api.runner.assert")}</span>
                        <span>{x.name}</span>
                        {x.error && <span className="api-test-error">{x.error}</span>}
                      </div>
                    ))}
                    {it.tests.map((x, i) => (
                      <div key={`t${i}`} className={`api-test ${x.passed ? "pass" : "fail"}`}>
                        {x.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                        <span>{x.name}</span>
                        {x.error && <span className="api-test-error">{x.error}</span>}
                      </div>
                    ))}
                    {(it.scriptErrors ?? []).map((e, i) => (
                      <div key={`s${i}`} className="api-test fail">
                        <XCircle size={12} />
                        <span className="api-muted">{t("api.runner.scriptError")}</span>
                        <span className="api-test-error">{e}</span>
                      </div>
                    ))}
                    {it.messages !== undefined && (
                      <div className="api-muted">
                        {t("api.runner.messages", { count: it.messages })}
                        {it.sent !== undefined && ` · ${t("api.runner.sentMessages", { count: it.sent })}`}
                        {it.ended && ` · ${t(`api.runner.ended.${it.ended}`, { defaultValue: it.ended })}`}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
