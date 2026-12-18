import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Columns3, Download, FileCode2, ListFilter, MessageSquareText, Play, Plus, RefreshCw, Save, Table2, Undo2, Upload } from "lucide-react";
import { db } from "../services/db";
import type { Cell, DbInfo, HeaderColumnInfo, ResultSet, TableInfo, TableRef } from "../types/db";
import type { DbEngine } from "../types/domain";
import { addInsert, editCount, emptyEdits, removeInsert, setCell, setCells, setInsertCell, shownCell, toRowEdits, toggleDelete, type PendingEdits } from "../utils/dbEdits";
import {
  activeRules,
  defaultValueType,
  invalidRules,
  newFilterRule,
  rulesSql,
  sortOrder,
  sqlSuggestion,
  formatOrderBy,
  newSortRule,
  parseOrderBy,
  opArity,
  quickFilterOps,
  setSortDir,
  type FilterOp,
  type FilterNode,
  type FilterRule,
  type SortRule,
  type Suggestion,
  type ValueType,
} from "../utils/dbFilter";
import { DbFilterPanel } from "./DbFilterPanel";
import { LARGE_FETCH_ROWS, MAX_FETCH_ROWS, loadDisplayPage, loadFetchSize, pageCount, pageSlice, saveDisplayPage, saveFetchSize } from "../utils/dbRows";
import { DbLoading, DbPager } from "./DbPager";
import { JsonTree } from "./JsonTree";
import { DbHistoryInput } from "./DbHistoryInput";
import { confirmAsk } from "../utils/confirm";
import { quoteAlways } from "../utils/dbDialect";
import { DbResultGrid } from "./DbResultGrid";
import { columnIndexes, loadHeaderNotes, saveHeaderNotes, type GridBatch } from "../utils/dbGrid";
import { DbCellViewer, DbExportDialog, DbImportDialog, DbModal, DbSqlPreviewDialog } from "./DbDialogs";
import type { MenuItem } from "./ContextMenu";

const ROWID = "__rowid__";

interface Props {
  paneId: string;
  info: DbInfo;
  table: TableRef;
  initialView: "data" | "structure";
  visible: boolean;
  onToast: (msg: string) => void;
  /** Unsaved edits (closing the tab asks). */
  onDirty: (dirty: boolean) => void;
  onQuery: (sql: string) => void;
  /** Where the grid's column layout is remembered (the session; the table is added here). */
  layoutBase?: string;
}

/** A table's rows (paged, filtered, sorted, editable) and its structure. */
export const DbTableTab: React.FC<Props> = ({ paneId, info, table, initialView, visible, onToast, onDirty, onQuery, layoutBase }) => {
  const { t } = useTranslation();
  const engine = info.engine as DbEngine;
  const [view, setView] = useState(initialView);
  const [meta, setMeta] = useState<TableInfo | null>(null);
  const [metaError, setMetaError] = useState("");
  const [page, setPage] = useState<ResultSet | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);
  /** Rows one query fetches (0: all); `offset` is where the fetched rows start. */
  const [limit, setLimit] = useState(loadFetchSize);
  /** The fetched rows are shown `pageSize` at a time. */
  const [pageSize, setPageSize] = useState(loadDisplayPage);
  const [pageIdx, setPageIdx] = useState(0);
  /** A whole row shown in a popup (index in the fetched rows). */
  const [rowView, setRowView] = useState<number | null>(null);
  const [whereText, setWhereText] = useState("");
  const [where, setWhere] = useState("");
  /** The ORDER BY box (follows the sort applied from the header or the editor). */
  const [orderText, setOrderText] = useState("");
  // The filter & sort editor: drafts, and what the page is loaded with.
  const [panelOpen, setPanelOpen] = useState(false);
  const [rules, setRules] = useState<FilterNode[]>([]);
  const [sorts, setSorts] = useState<SortRule[]>([]);
  const [applied, setApplied] = useState<{ rules: FilterNode[]; sorts: SortRule[] }>({ rules: [], sorts: [] });
  const [count, setCount] = useState<number | null>(null);
  const [edits, setEdits] = useState<PendingEdits>(emptyEdits);
  const [preview, setPreview] = useState<{ statements: string[]; busy: boolean; error?: string } | null>(null);
  const [viewer, setViewer] = useState<{ row: number; col: number } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  /** The row just added: the grid scrolls to it. */
  const [reveal, setReveal] = useState<{ row: number; key: number } | null>(null);
  /** Headers show column comments (remembered for every table on this computer). */
  const [showNotes, setShowNotesState] = useState(loadHeaderNotes);
  const setShowNotes = (on: boolean) => {
    setShowNotesState(on);
    saveHeaderNotes(on);
  };

  const pending = editCount(edits);
  useEffect(() => {
    onDirty(pending > 0);
  }, [pending, onDirty]);

  useEffect(() => {
    let alive = true;
    void db
      .tableInfo(paneId, table)
      .then((m) => alive && setMeta(m))
      .catch((e) => alive && setMetaError(String(e)));
    return () => {
      alive = false;
    };
  }, [paneId, table]);

  const editable = Boolean(meta && info.editable && meta.rowKey.length && !meta.readOnlyReason);
  const filterSql = useMemo(() => rulesSql(engine, applied.rules, where), [engine, applied.rules, where]);
  const order = useMemo(() => sortOrder(applied.sorts), [applied.sorts]);
  const applyPanel = (next = { rules, sorts }) => {
    setApplied({ rules: next.rules, sorts: next.sorts });
    setOffset(0);
  };

  /** The query running now (its id cancels it); a newer one makes older results stale. */
  const running = useRef<{ id: string; cancelled: boolean } | null>(null);
  const load = useCallback(async () => {
    if (!meta) return;
    const run = { id: `browse-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, cancelled: false };
    if (running.current) db.cancel(paneId, running.current.id);
    running.current = run;
    setLoading(true);
    setError("");
    try {
      const res = await db.browse(paneId, { table, filter: filterSql, order, offset, limit, rowid: meta.rowid }, meta.rowKey.filter((k) => k !== ROWID), run.id);
      if (running.current !== run) return;
      setPage(res);
      setEdits(emptyEdits());
    } catch (e) {
      if (running.current !== run) return;
      // A cancelled query keeps the rows shown before it.
      if (run.cancelled) onToast(t("db.run.cancelled"));
      else setError(String(e));
    } finally {
      if (running.current === run) {
        running.current = null;
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, table, meta, filterSql, order, offset, limit]);
  const cancelLoad = () => {
    const run = running.current;
    if (!run) return;
    run.cancelled = true;
    db.cancel(paneId, run.id);
  };

  useEffect(() => {
    if (meta && view === "data") void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta, filterSql, order, offset, limit, reloadKey]);

  useEffect(() => {
    setCount(null);
  }, [filterSql]);

  useEffect(() => {
    setOrderText(formatOrderBy(order));
  }, [order]);

  // Another query starts at its first page; a reload (after saving) stays where it was.
  useEffect(() => {
    setPageIdx(0);
  }, [filterSql, order, offset, limit]);

  const columns = page?.columns ?? [];
  const colIndex = useMemo(() => new Map(columns.map((c, i) => [c.name, i])), [columns]);
  /** The table's declared types, comments and indexes, for the grid's headers. */
  const columnInfo = useMemo(() => {
    if (!meta) return undefined;
    const m = new Map<string, HeaderColumnInfo>();
    for (const c of meta.columns) m.set(c.name, { type: c.dbType, comment: c.comment || undefined, indexes: columnIndexes(c.name, meta.indexes) });
    return m;
  }, [meta]);
  const hasComments = Boolean(meta?.columns.some((c) => c.comment?.trim()));
  const loaded = page?.rows.length ?? 0;
  const rowCount = loaded + edits.inserts.length;

  const rowAt = useCallback(
    (r: number): Cell[] => {
      if (r >= loaded) {
        const ins = edits.inserts[r - loaded] ?? {};
        return columns.map((c) => (c.name in ins ? ins[c.name] : null));
      }
      const row = page!.rows[r];
      // The common read-only path can reuse the backend row directly. Mapping every
      // cell during a scroll is needlessly expensive when there are no pending edits.
      if (!edits.updates.has(r)) return row;
      return columns.map((c, i) => shownCell(edits, r, c.name, row[i]));
    },
    [page, columns, edits, loaded]
  );

  const slice = pageSlice(pageIdx, pageSize, rowCount);
  const abs = (r: number) => slice.start + r;

  const keyOf = (r: number): Record<string, Cell> => {
    const row = page!.rows[r];
    return Object.fromEntries((meta?.rowKey ?? []).map((k) => [k, row[colIndex.get(k) ?? -1] ?? null]));
  };

  const onEdit = (r: number, c: number, value: Cell) => {
    const col = columns[c];
    if (!col || col.name === ROWID || edits.deletes.has(r)) return;
    if (r >= loaded) setEdits((e) => setInsertCell(e, r - loaded, col.name, value));
    else setEdits((e) => setCell(e, r, col.name, value, page!.rows[r][c]));
  };

  const onEditBatch = useCallback((batch: GridBatch) => {
    if (page) setEdits((e) => setCells(e, page, slice.start, batch));
  }, [page, slice.start]);

  const save = async () => {
    const list = toRowEdits(edits, keyOf);
    if (!list.length) return;
    try {
      const statements = await db.editPreview(paneId, table, list);
      setPreview({ statements, busy: false });
    } catch (e) {
      onToast(String(e));
    }
  };

  const commit = async () => {
    if (!preview) return;
    setPreview({ ...preview, busy: true, error: undefined });
    try {
      const n = await db.editApply(paneId, table, toRowEdits(edits, keyOf));
      setPreview(null);
      onToast(t("db.edit.saved", { count: n }));
      setReloadKey((k) => k + 1);
    } catch (e) {
      setPreview({ ...preview, busy: false, error: String(e) });
    }
  };

  /** The header menu sorts at once (and shows in the editor). */
  const sortBy = (name: string, dir: "asc" | "desc" | null, add: boolean) => {
    if (name === ROWID) return;
    const next = setSortDir(applied.sorts, name, dir, add);
    setSorts(next);
    applyPanel({ rules: applied.rules, sorts: next });
  };

  /** "Filter by this value" from a cell: added to the editor and applied. */
  const addFilter = (column: string, op: FilterOp, value: string) => {
    const kind = columns.find((c) => c.name === column)?.kind;
    const rule: FilterRule = { ...newFilterRule(column, defaultValueType(kind, column, false)), op, values: value === "" ? [] : [value] };
    const next = [...applied.rules, rule];
    setRules(next);
    applyPanel({ rules: next, sorts: applied.sorts });
  };

  const suggest = useCallback(
    async (column: string, search: string, type: ValueType): Promise<Suggestion[]> => {
      const cells = await db.distinct(paneId, table, column, search);
      return cells.map((c) => sqlSuggestion(c, type)).filter((x): x is Suggestion => x !== null);
    },
    [paneId, table]
  );

  const cellMenu = (r: number, c: number, rows: number[]): MenuItem[] => {
    const col = columns[c];
    if (!col) return [];
    const v = rowAt(r)[c];
    // Binary and cut values cannot be compared: only NULL checks.
    const comparable = v === null || typeof v !== "object";
    const text = comparable && v !== null ? String(v) : "";
    const short = text.length > 40 ? `${text.slice(0, 40)}…` : text;
    const ops = quickFilterOps(comparable ? v : null, col.kind !== "number" && col.kind !== "bool" && col.kind !== "time");
    const items: MenuItem[] = [
      {
        label: t("db.filter.by"),
        children: ops.map((op) => ({
          label: opArity(op) === 0 ? `${col.name} ${t(`db.filter.ops.${op}`)}` : `${col.name} ${t(`db.filter.ops.${op}`)} ${short}`,
          onClick: () => addFilter(col.name, op, opArity(op) === 0 ? "" : text),
        })),
      },
      { label: t("db.grid.sortAscBy", { column: col.name }), onClick: () => sortBy(col.name, "asc", false) },
      { label: t("db.grid.sortDescBy", { column: col.name }), onClick: () => sortBy(col.name, "desc", false) },
    ];
    if (editable) {
      const dataRows = rows.filter((x) => x < loaded);
      items.push({ label: t("db.edit.deleteRows", { count: dataRows.length || 1 }), danger: true, onClick: () => setEdits((e) => toggleDelete(e, dataRows.length ? dataRows : [r])) });
      if (r >= loaded) items.push({ label: t("db.edit.removeNew"), onClick: () => setEdits((e) => removeInsert(e, r - loaded)) });
    }
    return items;
  };

  /** Runs the WHERE and ORDER BY boxes (the editor's sort follows the ORDER BY typed). */
  const runTyped = (w: string, o: string) => {
    const pairs = parseOrderBy(o);
    if (pairs === null) {
      onToast(t("db.table.badOrder"));
      return;
    }
    setWhereText(w);
    setWhere(w);
    const same = JSON.stringify(pairs) === JSON.stringify(order);
    const nextSorts = same ? applied.sorts : pairs.map(([c, desc]) => newSortRule(c, desc));
    if (!same) setSorts(nextSorts);
    setApplied({ rules: applied.rules, sorts: nextSorts });
    setOffset(0);
    setReloadKey((k) => k + 1);
  };

  /** The rows shown as a SELECT for the SQL editor (with the filter and sort applied). */
  const selectSql = () => {
    const cols = order.map(([c, d]) => `${quoteAlways(engine, c)}${d ? " DESC" : ""}`).join(", ");
    return [`SELECT * FROM ${quoteAlways(engine, table.name)}`, filterSql && `WHERE ${filterSql}`, cols && `ORDER BY ${cols}`].filter(Boolean).join("\n");
  };

  if (metaError) return <div className="db-tab-error">{metaError}</div>;
  if (!meta) return <div className="db-tab-loading">{t("db.loading")}</div>;

  const readOnlyNote = meta.readOnlyReason ? t(`db.edit.readOnly.${meta.readOnlyReason}`) : "";
  const hidden = meta.rowid ? new Set([ROWID]) : undefined;
  const viewerCol = viewer ? columns[viewer.col] : null;

  /** Rows per query; 0 fetches every row (asks first when there are many). */
  const chooseFetch = async (n: number) => {
    if (n === 0) {
      const total = await db.count(paneId, table, filterSql).catch(() => null);
      if (total !== null) setCount(total);
      const ask = total === null ? t("db.table.allUnknown", { max: MAX_FETCH_ROWS.toLocaleString() }) : t("db.table.allConfirm", { count: total, rows: total.toLocaleString(), max: MAX_FETCH_ROWS.toLocaleString() });
      if ((total === null || total > LARGE_FETCH_ROWS) && !(await confirmAsk(ask))) return;
    }
    saveFetchSize(n);
    setLimit(n);
    setOffset(0);
  };

  return (
    <div className="db-table-tab" style={{ display: visible ? "flex" : "none" }}>
      <div className="db-toolbar">
        <div className="db-seg">
          <button type="button" className={`btn-ghost btn-xs ${view === "data" ? "active" : ""}`} onClick={() => setView("data")}>
            <Table2 size={13} /> {t("db.table.data")}
          </button>
          <button type="button" className={`btn-ghost btn-xs ${view === "structure" ? "active" : ""}`} onClick={() => setView("structure")}>
            <Columns3 size={13} /> {t("db.table.structure")}
          </button>
        </div>
        {view === "data" && (
          <button type="button" className="btn-ghost btn-xs" title={t("db.refresh")} onClick={() => setReloadKey((k) => k + 1)} disabled={loading}>
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
        )}
        {view === "data" && editable && (
          <>
            <span className="db-sep" />
            <button
              type="button"
              className="btn-ghost btn-xs"
              title={t("db.edit.addRow")}
              onClick={() => {
                const last = pageCount(rowCount + 1, pageSize) - 1;
                setEdits((e) => addInsert(e));
                setPageIdx(last);
                setReveal({ row: rowCount - last * pageSize, key: Date.now() });
              }}
            >
              <Plus size={13} /> {t("db.edit.addShort")}
            </button>
            <button type="button" className="btn-ghost btn-xs" title={t("db.edit.discard")} disabled={!pending} onClick={() => setEdits(emptyEdits())}>
              <Undo2 size={13} />
            </button>
            <button type="button" className={`btn-xs ${pending ? "btn-primary" : "btn-ghost"}`} disabled={!pending} onClick={() => void save()}>
              <Save size={13} /> {pending ? t("db.edit.save", { count: pending }) : t("db.edit.saveNone")}
            </button>
          </>
        )}
        <span className="db-spacer" />
        {view === "data" && hasComments && (
          <button
            type="button"
            className={`btn-ghost btn-xs ${showNotes ? "active" : ""}`}
            title={showNotes ? t("db.grid.hideCommentsTip") : t("db.grid.showCommentsTip")}
            aria-pressed={showNotes}
            onClick={() => setShowNotes(!showNotes)}
          >
            <MessageSquareText size={13} /> {t("db.grid.comments")}
          </button>
        )}
        {view === "data" && info.editable && (
          <button type="button" className="btn-ghost btn-xs" title={t("db.import.title")} onClick={() => setImporting(true)} disabled={meta.kind === "view"}>
            <Upload size={13} /> {t("db.import.short")}
          </button>
        )}
        {view === "data" && (
          <button type="button" className="btn-ghost btn-xs" title={t("db.export.tip")} onClick={() => setExporting(true)}>
            <Download size={13} /> {t("db.export.short")}
          </button>
        )}
        <button type="button" className="btn-ghost btn-xs" title={t("db.toQueryTip")} onClick={() => onQuery(selectSql())}>
          <FileCode2 size={13} /> {t("db.toQuery")}
        </button>
      </div>
      {view === "data" && (
        <div className="db-querybar">
          <button type="button" className={`btn-ghost btn-xs db-fp-toggle ${panelOpen ? "active" : ""}`} onClick={() => setPanelOpen((v) => !v)} title={t("db.filter.toggleTip")}>
            <ListFilter size={13} /> {t("db.filter.toggle")}
            {activeRules(applied.rules).length + order.length > 0 && <em className="db-fp-count">{activeRules(applied.rules).length + order.length}</em>}
          </button>
          <div className="db-qfield db-qfield-main">
            <span className="db-qkw">WHERE</span>
            <DbHistoryInput
              historyKey="sqlWhere"
              value={whereText}
              placeholder={t("db.filter.placeholder")}
              onChange={setWhereText}
              onSubmit={(v) => runTyped(v, orderText)}
              onBlur={() => whereText !== where && (setWhere(whereText), setOffset(0))}
            />
          </div>
          <div className="db-qfield">
            <span className="db-qkw">ORDER BY</span>
            <DbHistoryInput historyKey="sqlOrder" value={orderText} placeholder={t("db.table.orderPlaceholder")} onChange={setOrderText} onSubmit={(v) => runTyped(whereText, v)} />
          </div>
          <button type="button" className="btn-primary btn-xs" onClick={() => runTyped(whereText, orderText)} disabled={loading} title={t("db.filter.runTip")}>
            <Play size={12} /> {t("db.mongo.run")}
          </button>
        </div>
      )}

      {view === "data" && panelOpen && (
        <DbFilterPanel
          columns={(columns.length ? columns.map((c) => ({ name: c.name, kind: c.kind, type: c.dbType })) : meta.columns.map((c) => ({ name: c.name, type: c.dbType }))).filter((c) => c.name !== ROWID)}
          mongo={false}
          rules={rules}
          sorts={sorts}
          onRules={setRules}
          onSorts={setSorts}
          onApply={() => applyPanel()}
          onClear={() => {
            setRules([]);
            setSorts([]);
            applyPanel({ rules: [], sorts: [] });
          }}
          suggest={suggest}
          invalid={invalidRules(engine, rules)}
          preview={[filterSql && `WHERE ${filterSql}`, order.length ? `ORDER BY ${order.map(([c, d]) => `${c}${d ? " DESC" : ""}`).join(", ")}` : ""].filter(Boolean).join("  ")}
          dirty={JSON.stringify({ rules, sorts }) !== JSON.stringify(applied)}
        />
      )}

      {view === "data" ? (
        <>
          {error ? (
            <div className="db-tab-error">{error}</div>
          ) : (
            <div className="db-grid-wrap">
              <DbResultGrid
                columns={columns}
                rowCount={slice.count}
                rowAt={(r) => rowAt(abs(r))}
                rowBase={offset + slice.start}
                resetKey={`${offset}:${slice.start}:${pageSize}`}
                hidden={hidden}
                reveal={reveal}
                layoutKey={layoutBase ? `${layoutBase}|${table.database}|${table.schema}|${table.name}` : undefined}
                searchSource={{
                  rowCount,
                  rowAt,
                  base: slice.start,
                  show: (r) => {
                    const p = pageSize > 0 ? Math.floor(r / pageSize) : 0;
                    if (p !== slice.page) setPageIdx(p);
                    return r - p * pageSize;
                  },
                }}
                keyColumns={meta.rowKey}
                columnInfo={columnInfo}
                showNotes={showNotes}
                onShowNotes={hasComments ? setShowNotes : undefined}
                sort={order}
                onSortSet={sortBy}
                onEdit={editable && !loading ? (r, c, v) => onEdit(abs(r), c, v) : undefined}
                onEditBatch={editable && !loading && visible && !preview ? onEditBatch : undefined}
                sqlClipboard
                onToast={onToast}
                onOpenCell={(row, col) => setViewer({ row: abs(row), col })}
                onOpenRow={(r) => setRowView(abs(r))}
                extraMenu={(r, c, rows) => cellMenu(abs(r), c, rows.map(abs))}
                rowState={(rr) => {
                  const r = abs(rr);
                  return r >= loaded
                    ? { inserted: true }
                    : { deleted: edits.deletes.has(r), changed: edits.updates.has(r) ? new Set(edits.updates.get(r)!.keys()) : undefined };
                }}
                emptyText={loading ? t("db.loading") : t("db.grid.noRows")}
              />
              <DbLoading loading={loading} onCancel={cancelLoad} />
            </div>
          )}
          <div className="db-statusbar">
            <span>{readOnlyNote || (editable ? t("db.edit.editHint") : "")}</span>
            <span className="db-spacer" />
            <DbPager
              total={rowCount}
              fetchOffset={offset}
              fetchLimit={limit}
              maxFetch={MAX_FETCH_ROWS}
              onFetchLimit={(n) => void chooseFetch(n)}
              hasMore={limit > 0 && loaded >= limit}
              cut={limit === 0 && Boolean(page?.truncated)}
              onBatch={setOffset}
              page={slice.page}
              pageSize={pageSize}
              onPage={setPageIdx}
              onPageSize={(n) => {
                saveDisplayPage(n);
                setPageSize(n);
                setPageIdx(Math.floor(slice.start / n));
              }}
              count={count}
              onCount={() => void db.count(paneId, table, filterSql).then(setCount, (e) => onToast(String(e)))}
              loading={loading}
            />
          </div>
        </>
      ) : (
        <DbStructure meta={meta} />
      )}

      {viewer && viewerCol && (
        <DbCellViewer
          column={viewerCol.name}
          dbType={viewerCol.dbType}
          kind={viewerCol.kind}
          value={rowAt(viewer.row)[viewer.col]}
          onClose={() => setViewer(null)}
          onSave={editable && viewerCol.name !== ROWID && !edits.deletes.has(viewer.row) ? (v) => onEdit(viewer.row, viewer.col, v) : undefined}
        />
      )}
      {rowView !== null && rowView < rowCount && (
        <DbModal title={t("db.grid.rowTitle", { n: offset + rowView + 1 })} onClose={() => setRowView(null)} wide>
          <div className="db-row-json">
            <JsonTree value={Object.fromEntries(columns.filter((c) => c.name !== ROWID).map((c) => [c.name, rowAt(rowView)[colIndex.get(c.name)!]]))} openDepth={3} />
          </div>
        </DbModal>
      )}
      {preview && <DbSqlPreviewDialog statements={preview.statements} busy={preview.busy} error={preview.error} onConfirm={() => void commit()} onClose={() => setPreview(null)} />}
      {exporting && (
        <DbExportDialog
          paneId={paneId}
          name={table.name}
          source={{ kind: "table", request: { table, filter: filterSql, order, offset: 0, limit: 0, rowid: false }, key: meta.rowKey.filter((k) => k !== ROWID) }}
          unfiltered={filterSql.trim() ? { kind: "table", request: { table, filter: "", order, offset: 0, limit: 0, rowid: false }, key: meta.rowKey.filter((k) => k !== ROWID) } : undefined}
          filterText={filterSql ? `WHERE ${filterSql}` : ""}
          onClose={() => setExporting(false)}
          onDone={onToast}
        />
      )}
      {importing && (
        <DbImportDialog
          paneId={paneId}
          table={table}
          columns={meta.columns.map((c) => c.name)}
          onClose={() => setImporting(false)}
          onDone={(m) => (onToast(m), setReloadKey((k) => k + 1))}
        />
      )}
    </div>
  );
};

const DbStructure: React.FC<{ meta: TableInfo }> = ({ meta }) => {
  const { t } = useTranslation();
  return (
    <div className="db-structure">
      <h4>{t("db.table.columns")}</h4>
      <table className="manager-table db-structure-table">
        <thead>
          <tr>
            <th>{t("db.table.colName")}</th>
            <th>{t("db.table.colType")}</th>
            <th>{t("db.table.colNull")}</th>
            <th>{t("db.table.colDefault")}</th>
            <th>{t("db.table.colKey")}</th>
            <th>{t("db.table.colComment")}</th>
          </tr>
        </thead>
        <tbody>
          {meta.columns.map((c) => (
            <tr key={c.name}>
              <td className="db-mono">{c.name}</td>
              <td className="db-mono">{c.dbType}</td>
              <td>{c.nullable ? "✓" : ""}</td>
              <td className="db-mono">{c.default ?? ""}</td>
              <td>{[c.key ? "PK" : "", c.auto ? "AUTO" : ""].filter(Boolean).join(" ")}</td>
              <td>{c.comment ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {meta.indexes.length > 0 && (
        <>
          <h4>{t("db.table.indexes")}</h4>
          <table className="manager-table db-structure-table">
            <thead>
              <tr>
                <th>{t("db.table.colName")}</th>
                <th>{t("db.table.indexColumns")}</th>
                <th>{t("db.table.unique")}</th>
              </tr>
            </thead>
            <tbody>
              {meta.indexes.map((i) => (
                <tr key={i.name}>
                  <td className="db-mono">{i.name}</td>
                  <td className="db-mono">{i.columns.join(", ")}</td>
                  <td>{i.primary ? "PRIMARY" : i.unique ? "UNIQUE" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {meta.ddl && (
        <>
          <h4>DDL</h4>
          <pre className="db-sql-preview">{meta.ddl}</pre>
        </>
      )}
    </div>
  );
};
