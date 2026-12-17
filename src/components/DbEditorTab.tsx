import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlignLeft, Download, FileInput, FolderOpen, History, Pin, Play, PlayCircle, Save, Square, Trash2, X } from "lucide-react";
import { db } from "../services/db";
import { backend } from "../services/backend";
import type { DbInfo, QueryEvent, ResultSet, StmtInfo, TableRef } from "../types/db";
import type { DbEngine } from "../types/domain";
import { DbSqlEditor, editorCommands, textToRun, type EditorLanguage, type SqlEditorHandle } from "./DbSqlEditor";
import type { EditorView } from "@codemirror/view";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { canExplain, explainSql, type RunMode } from "../utils/dbEditorRun";
import { DbResultGrid } from "./DbResultGrid";
import { DbCellViewer, DbExportDialog } from "./DbDialogs";
import { formatterLanguage, type SchemaTable } from "../utils/dbDialect";
import { clearHistory, filterHistory, loadHistory, pushHistory, saveHistory, type HistoryEntry } from "../utils/dbHistory";
import { confirmAsk } from "../utils/confirm";

const MAX_ROWS = 10_000;

interface StmtResult {
  index: number;
  sql: string;
  sets: ResultSet[];
  error?: string;
  ms: number;
}

/** A result set shown as a tab. Tabs outlive the run that made them: a normal run replaces the
 * unpinned ones, "run in new tab" keeps them all. */
interface ResultTab {
  id: string;
  /** "Result N": numbered per editor tab, restarting when no tabs are left. */
  n: number;
  set: ResultSet;
  sql: string;
  pinned: boolean;
}

const MESSAGES = "messages";

interface Props {
  paneId: string;
  tabId: string;
  sessionId: string;
  info: DbInfo;
  databases: string[];
  initialDatabase: string;
  initialSchema: string;
  initialSql: string;
  visible: boolean;
  onToast: (msg: string) => void;
  /** Text or an open transaction (closing the tab asks). */
  onDirty: (dirty: boolean) => void;
  onSqlChange: (sql: string) => void;
  onTitle: (title: string) => void;
  /** A statement changed the schema (the object tree reloads). */
  onSchemaChange: () => void;
  reloadKey: number;
  onOpenTable: (table: TableRef) => void;
}

function editorLanguage(engine: DbEngine, variant: string): EditorLanguage {
  if (engine === "mysql") return variant === "mariadb" ? "mariadb" : "mysql";
  if (engine === "postgres" || engine === "sqlite" || engine === "sqlserver" || engine === "clickhouse") return engine;
  return "sql";
}

/** A SQL editor with its own connection: statements, results, history, transactions. */
export const DbEditorTab: React.FC<Props> = ({
  paneId, tabId, sessionId, info, databases, initialDatabase, initialSchema, initialSql, visible, onToast, onDirty, onSqlChange, onTitle, onSchemaChange, reloadKey, onOpenTable,
}) => {
  const { t } = useTranslation();
  const engine = info.engine as DbEngine;
  const [sql, setSql] = useState(initialSql);
  const [database, setDatabase] = useState(initialDatabase || info.database);
  const [schema] = useState(initialSchema);
  /** Statements of the latest run (the "messages" tab). */
  const [results, setResults] = useState<StmtResult[]>([]);
  const [tabs, setTabs] = useState<ResultTab[]>([]);
  /** A result tab id or MESSAGES. */
  const [activeResult, setActiveResult] = useState<string>(MESSAGES);
  const tabsRef = useRef<ResultTab[]>([]);
  tabsRef.current = tabs;
  const tabCounter = useRef(0);
  const [running, setRunning] = useState<string | null>(null);
  const [mark, setMark] = useState<{ from: number; to: number; error?: boolean } | null>(null);
  const [inTx, setInTx] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory(sessionId));
  const [showHistory, setShowHistory] = useState(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const activeSchema = schema || (engine === "postgres" ? "public" : engine === "sqlserver" ? "dbo" : "");
  const scope = useMemo(() => ({ paneId, database, schema: activeSchema, engine }), [paneId, database, activeSchema, engine, reloadKey]);
  const [catalog, setCatalog] = useState<{ scope: typeof scope; tables: SchemaTable[] }>();
  const [viewer, setViewer] = useState<{ set: ResultSet; row: number; col: number } | null>(null);
  const [exportSql, setExportSql] = useState<string | null>(null);
  const [split, setSplit] = useState(0.45);
  const [summary, setSummary] = useState("");
  const handle = useRef<SqlEditorHandle>({ view: null });
  const bodyRef = useRef<HTMLDivElement>(null);
  const openMenu = useContextMenu();

  useEffect(() => {
    onDirty(inTx);
  }, [inTx, onDirty]);
  useEffect(() => {
    onSqlChange(sql);
  }, [sql, onSqlChange]);
  useEffect(() => {
    onTitle(database);
  }, [database, onTitle]);

  // Completion: tables and columns of the database (and schema) in use.
  useEffect(() => {
    let alive = true;
    void db
      .completion(scope.paneId, scope.database, scope.schema)
      .then((list) => {
        if (alive) setCatalog({ scope, tables: list.map((x) => ({ ...x, parent: scope.schema || scope.database })) });
      })
      .catch(() => alive && setCatalog(undefined));
    return () => {
      alive = false;
    };
  }, [scope]);
  // Invalidate links immediately, even while the next database is loading.
  const query = useMemo(() => catalog?.scope === scope
    ? { ...scope, tables: catalog.tables, onOpenTable, t }
    : undefined, [scope, catalog, onOpenTable, t]);

  const record = (entry: Omit<HistoryEntry, "at">) => {
    setHistory((h) => {
      const next = pushHistory(h, { ...entry, at: Date.now() });
      saveHistory(sessionId, next);
      return next;
    });
  };

  /** Before a run: keep the pinned tabs (or all of them for "run in new tab"). */
  const startResults = (keepAll: boolean) => {
    const kept = keepAll ? tabsRef.current : tabsRef.current.filter((x) => x.pinned);
    if (!kept.length) tabCounter.current = 0;
    setTabs(kept);
    setResults([]);
    setActiveResult(MESSAGES);
    setSummary("");
  };

  const execute = useCallback(
    async (text: string, offset: number, noMark = false, newTab = false) => {
      if (!text.trim() || running) return;
      let stmts: StmtInfo[] = [];
      try {
        stmts = await db.splitSql(paneId, text);
      } catch (e) {
        onToast(String(e));
        return;
      }
      if (!stmts.length) return;
      const risky = stmts.filter((s) => s.risk);
      if (risky.length) {
        const first = text.slice(risky[0].start, risky[0].end);
        const msg = t(`db.confirm.${risky[0].risk}`, { sql: first.length > 300 ? `${first.slice(0, 300)}…` : first, count: risky.length });
        if (!(await confirmAsk(msg))) return;
      }
      const execId = `${tabId}-${Date.now()}`;
      setRunning(execId);
      startResults(newTab);
      const collected: StmtResult[] = [];
      let shownFirst = false;
      let failed = false;
      const started = Date.now();
      const onEvent = (e: QueryEvent) => {
        if (e.type === "start") {
          if (!noMark) setMark({ from: offset + e.start, to: offset + e.end });
        } else if (e.type === "result" || e.type === "error") {
          const s = stmts[e.index];
          const piece = s ? text.slice(s.start, s.end) : "";
          const r: StmtResult = { index: e.index, sql: piece, sets: e.type === "result" ? e.results : [], error: e.type === "error" ? e.message : undefined, ms: e.ms };
          collected.push(r);
          setResults([...collected]);
          const fresh: ResultTab[] = r.sets
            .filter((set) => set.columns.length > 0)
            .map((set, k) => ({ id: `${execId}-${e.index}-${k}`, n: ++tabCounter.current, set, sql: piece, pinned: false }));
          if (fresh.length) {
            setTabs((cur) => [...cur, ...fresh]);
            // Show the first result with rows.
            if (!shownFirst) {
              shownFirst = true;
              setActiveResult(fresh[0].id);
            }
          }
          if (e.type === "error") {
            failed = true;
            if (s && !noMark) setMark({ from: offset + s.start, to: offset + s.end, error: true });
          } else if (s?.tx === "begin") setInTx(true);
          else if (s?.tx === "commit" || s?.tx === "rollback") setInTx(false);
        } else if (e.type === "done") {
          setSummary(e.cancelled ? t("db.run.cancelled") : t("db.run.done", { count: collected.length, ms: e.ms }));
        }
      };
      try {
        await db.run(paneId, { tabId, execId, sql: text, database, maxRows: MAX_ROWS }, onEvent);
      } catch (e) {
        failed = true;
        collected.push({ index: 0, sql: text, sets: [], error: String(e), ms: Date.now() - started });
        setResults([...collected]);
      } finally {
        setRunning(null);
        if (!failed) setMark(null);
        record({ sql: text, database, ms: Date.now() - started, ok: !failed });
        if (collected.some((r) => !r.error && stmts[r.index]?.kind === "ddl")) onSchemaChange();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [paneId, tabId, database, running]
  );

  const run = async (mode: RunMode, newTab = false) => {
    const view = handle.current.view;
    if (!view) return;
    let ranges: StmtInfo[] = [];
    try {
      ranges = mode === "statement" || mode === "toCursor" ? await db.splitSql(paneId, view.state.doc.toString()) : [];
    } catch {
      /* run everything */
    }
    const { text, offset } = textToRun(view, ranges, mode);
    void execute(text, offset, false, newTab);
  };

  /** EXPLAIN the selection or the statement at the cursor (the plan is a result set; nothing is marked). */
  const explain = async () => {
    const view = handle.current.view;
    if (!view || !canExplain(engine)) return;
    let ranges: StmtInfo[] = [];
    try {
      ranges = await db.splitSql(paneId, view.state.doc.toString());
    } catch {
      /* the selection or everything */
    }
    const { text } = textToRun(view, ranges, "statement");
    const sqlText = explainSql(engine, text);
    if (sqlText) void execute(sqlText, 0, true);
  };

  const cancel = () => running && db.cancel(paneId, running);

  const format = async () => {
    const view = handle.current.view;
    if (!view) return;
    try {
      const { format: fmt } = await import("sql-formatter");
      const sel = view.state.selection.main;
      const whole = sel.empty;
      const src = whole ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
      const out = fmt(src, { language: formatterLanguage(engine, info.variant) as never, keywordCase: "upper", tabWidth: 2 });
      view.dispatch({ changes: whole ? { from: 0, to: view.state.doc.length, insert: out } : { from: sel.from, to: sel.to, insert: out } });
    } catch (e) {
      onToast(t("db.formatFailed", { error: String(e) }));
    }
  };

  const openFile = async () => {
    const path = await backend.pickFile(t("db.file.open"), ["sql", "txt"]);
    if (!path) return;
    try {
      setSql(await db.readText(path));
    } catch (e) {
      onToast(String(e));
    }
  };

  const saveFile = async () => {
    const path = await backend.pickSavePath(t("db.file.save"), "query.sql", [{ name: "SQL", extensions: ["sql"] }]);
    if (path) await backend.writeTextFile(path, sql).then(() => onToast(t("db.file.saved", { path })), (e) => onToast(String(e)));
  };

  const runFile = async () => {
    const path = await backend.pickFile(t("db.file.run"), ["sql", "txt"]);
    if (!path || running) return;
    const execId = `${tabId}-file-${Date.now()}`;
    setRunning(execId);
    startResults(false);
    setSummary(t("db.file.running"));
    try {
      const r = await db.runFile(paneId, { tabId, execId, path, database, stopOnError: true }, (p) => {
        if (p.type === "statement") setSummary(t("db.file.progress", { done: p.index + 1, total: p.total, failed: p.failed }));
      });
      setSummary(t("db.file.done", { total: r.total, failed: r.failed }));
      if (r.errors.length) setResults(r.errors.map(([index, error]) => ({ index, sql: t("db.file.statement", { n: index + 1 }), sets: [], error, ms: 0 })));
    } catch (e) {
      setSummary(String(e));
    } finally {
      setRunning(null);
    }
  };

  const tx = (action: "COMMIT" | "ROLLBACK") => void execute(action, 0);

  const editorMenu = (e: MouseEvent, v: EditorView) => {
    const busy = Boolean(running);
    const hasSel = !v.state.selection.main.empty;
    const items: MenuItem[] = [
      { label: t("db.run.current"), shortcut: "Ctrl+Enter", disabled: busy, onClick: () => void run("statement") },
      { label: t("db.run.newTab"), shortcut: "Alt+Enter", disabled: busy, onClick: () => void run("statement", true) },
      { label: t("db.run.line"), shortcut: "Ctrl+\\", disabled: busy, onClick: () => void run("line") },
      { label: t("db.run.toCursor"), shortcut: "Ctrl+Shift+\\", disabled: busy, onClick: () => void run("toCursor") },
      { label: t("db.run.all"), shortcut: "F5", disabled: busy, onClick: () => void run("all") },
    ];
    if (canExplain(engine)) items.push({ label: t("db.run.explain"), shortcut: "Ctrl+Shift+E", disabled: busy, onClick: () => void explain() });
    items.push(
      { label: t("db.stop"), disabled: !busy, onClick: cancel },
      { type: "separator" },
      { label: t("db.menu.cut"), shortcut: "Ctrl+X", disabled: !hasSel, onClick: () => void editorCommands.cut(v) },
      { label: t("db.menu.copy"), shortcut: "Ctrl+C", disabled: !hasSel, onClick: () => void editorCommands.copy(v) },
      { label: t("db.menu.paste"), shortcut: "Ctrl+V", onClick: () => void editorCommands.paste(v) },
      { label: t("db.menu.selectAll"), shortcut: "Ctrl+A", onClick: () => editorCommands.selectAll(v) },
      { type: "separator" },
      { label: t("db.format"), shortcut: "Shift+Alt+F", onClick: () => void format() },
      { label: t("db.menu.lineComment"), shortcut: "Ctrl+/", onClick: () => editorCommands.toggleComment(v) },
      { label: t("db.menu.blockComment"), shortcut: "Alt+A", onClick: () => editorCommands.toggleBlockComment(v) },
      { label: t("db.menu.upper"), shortcut: "Ctrl+Shift+U", onClick: () => editorCommands.setCase(v, "upper") },
      { label: t("db.menu.lower"), shortcut: "Ctrl+Shift+L", onClick: () => editorCommands.setCase(v, "lower") },
      { label: t("db.menu.find"), shortcut: "Ctrl+F", onClick: () => editorCommands.find(v) },
      { type: "separator" },
      { label: t("db.file.open"), shortcut: "Ctrl+O", onClick: () => void openFile() },
      { label: t("db.file.save"), shortcut: "Ctrl+S", onClick: () => void saveFile() },
    );
    openMenu(e, items);
  };

  // Results: every result set with rows gets a tab; one "messages" tab lists each statement of the latest run.
  const shown = tabs.find((x) => x.id === activeResult) ?? null;

  const closeTabs = (drop: (x: ResultTab) => boolean) => {
    const cur = tabsRef.current;
    const next = cur.filter((x) => !drop(x));
    if (!next.some((x) => x.id === activeResult)) {
      // Activate the neighbour of the closed active tab, else messages.
      const at = cur.findIndex((x) => x.id === activeResult);
      const after = cur.slice(at + 1).find((x) => next.includes(x)) ?? cur.slice(0, Math.max(at, 0)).reverse().find((x) => next.includes(x));
      setActiveResult(after?.id ?? MESSAGES);
    }
    if (!next.length) tabCounter.current = 0;
    setTabs(next);
  };
  const togglePin = (id: string) => setTabs((cur) => cur.map((x) => (x.id === id ? { ...x, pinned: !x.pinned } : x)));

  const tabMenu = (e: React.MouseEvent, tab: ResultTab) => {
    e.preventDefault();
    openMenu(e.nativeEvent, [
      { label: tab.pinned ? t("db.result.unpin") : t("db.result.pin"), onClick: () => togglePin(tab.id) },
      { type: "separator" },
      { label: t("db.result.close"), onClick: () => closeTabs((x) => x.id === tab.id) },
      { label: t("db.result.closeOthers"), disabled: tabs.length < 2, onClick: () => closeTabs((x) => x.id !== tab.id) },
      { label: t("db.result.closeUnpinned"), disabled: !tabs.some((x) => !x.pinned), onClick: () => closeTabs((x) => !x.pinned) },
      { label: t("db.result.closeAll"), onClick: () => closeTabs(() => true) },
    ]);
  };

  // Splitter between editor and results.
  const dragging = useRef(false);
  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragging.current || !bodyRef.current) return;
      const r = bodyRef.current.getBoundingClientRect();
      setSplit(Math.min(0.85, Math.max(0.15, (e.clientY - r.top) / r.height)));
    };
    const up = () => (dragging.current = false);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const historyList = filterHistory(history, historyQuery);

  return (
    <div className="db-editor-tab" style={{ display: visible ? "flex" : "none" }}>
      <div className="db-toolbar">
        <button type="button" className="btn-primary btn-xs" onClick={() => void run("statement")} disabled={Boolean(running)} title={t("db.run.currentTip")}>
          <Play size={13} /> {t("db.run.current")}
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={() => void run("all")} disabled={Boolean(running)} title={t("db.run.allTip")}>
          <PlayCircle size={13} /> {t("db.run.all")}
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={cancel} disabled={!running} title={t("db.stop")}>
          <Square size={13} />
        </button>
        <span className="db-sep" />
        {databases.length > 0 && engine !== "sqlite" && engine !== "postgres" && (
          <select className="text-input db-db-select" value={database} onChange={(e) => setDatabase(e.target.value)} disabled={Boolean(running) || inTx} title={t("db.database")}>
            {!databases.includes(database) && database && <option value={database}>{database}</option>}
            {databases.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        {(engine === "postgres" || engine === "sqlite") && <span className="db-db-label">{database}{schema ? `.${schema}` : ""}</span>}
        <button type="button" className="btn-ghost btn-xs" onClick={() => void format()} title={t("db.format")}>
          <AlignLeft size={13} />
        </button>
        <button type="button" className={`btn-ghost btn-xs ${showHistory ? "active" : ""}`} onClick={() => setShowHistory((v) => !v)} title={t("db.history.title")}>
          <History size={13} />
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={() => void openFile()} title={t("db.file.open")}>
          <FolderOpen size={13} />
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={() => void saveFile()} title={t("db.file.save")}>
          <Save size={13} />
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={() => void runFile()} disabled={Boolean(running)} title={t("db.file.run")}>
          <FileInput size={13} />
        </button>
        {inTx && (
          <>
            <span className="db-sep" />
            <span className="db-tx-badge">{t("db.tx.open")}</span>
            <button type="button" className="btn-secondary btn-xs" onClick={() => tx("COMMIT")} disabled={Boolean(running)}>
              {t("db.tx.commit")}
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={() => tx("ROLLBACK")} disabled={Boolean(running)}>
              {t("db.tx.rollback")}
            </button>
          </>
        )}
        {info.readOnly && <span className="db-ro-badge">{t("db.readOnly")}</span>}
      </div>

      <div className="db-editor-body" ref={bodyRef}>
        <div className="db-editor-main" style={{ height: `${split * 100}%` }}>
          <div className="db-editor-wrap">
            <DbSqlEditor
              value={sql}
              onChange={setSql}
              language={editorLanguage(engine, info.variant)}
              query={query}
              placeholder={t("db.editorPlaceholder")}
              onRun={(mode) => void run(mode)}
              onRunNewTab={() => void run("statement", true)}
              onExplain={canExplain(engine) ? () => void explain() : undefined}
              onFormat={() => void format()}
              onOpenFile={() => void openFile()}
              onSaveFile={() => void saveFile()}
              onContextMenu={editorMenu}
              handle={handle}
              mark={mark}
              autoFocus
            />
          </div>
          {showHistory && (
            <div className="db-history">
              <div className="db-history-head">
                <input className="text-input" placeholder={t("db.history.search")} value={historyQuery} onChange={(e) => setHistoryQuery(e.target.value)} />
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  title={t("db.history.clear")}
                  onClick={() => {
                    clearHistory(sessionId);
                    setHistory([]);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="db-history-list">
                {historyList.length === 0 && <div className="db-tree-muted">{t("db.history.empty")}</div>}
                {historyList.map((h, i) => (
                  <div
                    key={i}
                    className={`db-history-item ${h.ok ? "" : "failed"}`}
                    title={h.sql}
                    onClick={() => setSql(h.sql)}
                    onDoubleClick={() => (setSql(h.sql), void execute(h.sql, 0))}
                  >
                    <div className="db-history-sql">{h.sql.length > 300 ? `${h.sql.slice(0, 300)}…` : h.sql}</div>
                    <div className="db-history-meta">
                      {new Date(h.at).toLocaleString()} {h.database ? `· ${h.database}` : ""} {h.ms !== undefined ? `· ${h.ms} ms` : ""}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="db-hsplit" onMouseDown={() => (dragging.current = true)} />
        <div className="db-results">
          <div className="db-result-tabs">
            {tabs.map((x) => (
              <div
                key={x.id}
                role="tab"
                className={`db-result-tab closable ${x.id === activeResult ? "active" : ""} ${x.pinned ? "pinned" : ""}`}
                onClick={() => setActiveResult(x.id)}
                onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                onAuxClick={(e) => e.button === 1 && closeTabs((y) => y.id === x.id)}
                onContextMenu={(e) => tabMenu(e, x)}
                title={x.sql}
              >
                {x.pinned && (
                  <span
                    className="db-result-pin"
                    title={t("db.result.unpin")}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePin(x.id);
                    }}
                  >
                    <Pin size={11} />
                  </span>
                )}
                {t("db.result.n", { n: x.n })} <em>{x.set.rows.length.toLocaleString()}{x.set.truncated ? "+" : ""}</em>
                <span
                  className="db-result-close"
                  title={t("db.result.close")}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTabs((y) => y.id === x.id);
                  }}
                >
                  <X size={11} />
                </span>
              </div>
            ))}
            <button type="button" className={`db-result-tab ${activeResult === MESSAGES ? "active" : ""}`} onClick={() => setActiveResult(MESSAGES)}>
              {t("db.result.messages")}
              {results.some((r) => r.error) && <em className="db-err-dot">!</em>}
            </button>
            <span className="db-spacer" />
            {running && <span className="db-running">{t("db.run.running")}</span>}
            {!running && summary && <span className="db-summary">{summary}</span>}
            {shown && (
              <button type="button" className="btn-ghost btn-xs" title={t("db.export.title")} onClick={() => setExportSql(shown.sql)}>
                <Download size={13} />
              </button>
            )}
          </div>
          {shown ? (
            <>
              <DbResultGrid key={shown.id} columns={shown.set.columns} rowCount={shown.set.rows.length} rowAt={(i) => shown.set.rows[i]} sqlClipboard onToast={onToast} onOpenCell={(row, col) => setViewer({ set: shown.set, row, col })} />
              {shown.set.truncated && <div className="db-truncated">{t("db.result.truncated", { count: MAX_ROWS })}</div>}
            </>
          ) : (
            <div className="db-messages">
              {results.length === 0 && !running && <div className="db-tree-muted">{t("db.result.none")}</div>}
              {results.map((r, i) => (
                <div key={i} className={`db-message ${r.error ? "error" : ""}`}>
                  <div className="db-message-sql">{r.sql.length > 500 ? `${r.sql.slice(0, 500)}…` : r.sql}</div>
                  <div className="db-message-text">
                    {r.error
                      ? r.error
                      : r.sets
                          .map((s) => (s.columns.length ? t("db.result.rows", { count: s.rows.length }) : t("db.result.affected", { count: s.affected ?? 0 })))
                          .join(", ") || t("db.result.ok")}
                    {` · ${r.ms} ms`}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {viewer && (
        <DbCellViewer
          column={viewer.set.columns[viewer.col].name}
          dbType={viewer.set.columns[viewer.col].dbType}
          kind={viewer.set.columns[viewer.col].kind}
          value={viewer.set.rows[viewer.row][viewer.col]}
          onClose={() => setViewer(null)}
        />
      )}
      {exportSql !== null && (
        <DbExportDialog paneId={paneId} name="query" source={{ kind: "query", sql: exportSql, database }} onClose={() => setExportSql(null)} onDone={onToast} />
      )}
    </div>
  );
};
