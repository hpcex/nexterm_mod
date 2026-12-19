import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, FolderOpen, X } from "lucide-react";
import { backend } from "../services/backend";
import { db } from "../services/db";
import type { Cell, ColKind, CsvPreview, ExportFormat, ExportOptions, ExportSource, TableRef } from "../types/db";
import { cellFullText, formatBytes, isCut, parseEditInput } from "../utils/dbCell";
import { parseRowLimit } from "../utils/dbRows";
import { DbSqlEditor } from "./DbSqlEditor";

const Modal: React.FC<{ title: string; onClose: () => void; wide?: boolean; children: React.ReactNode; footer?: React.ReactNode }> = ({ title, onClose, wide, children, footer }) => (
  <div className="modal-backdrop" onMouseDown={onClose}>
    <div className={`modal-panel ${wide ? "modal-lg" : ""} db-modal`} role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <h3>{title}</h3>
        <button type="button" className="icon-btn" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-footer">{footer}</div>}
    </div>
  </div>
);

function prettyJson(text: string): string | null {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

/** The whole value of a cell; editable when `onSave` is given. */
export const DbCellViewer: React.FC<{
  column: string;
  dbType: string;
  kind: ColKind;
  value: Cell;
  onClose: () => void;
  onSave?: (value: Cell) => void;
}> = ({ column, dbType, kind, value, onClose, onSave }) => {
  const { t } = useTranslation();
  const full = cellFullText(value);
  const json = useMemo(() => (kind === "json" || kind === "text" || kind === "other" ? prettyJson(full) : null), [full, kind]);
  const [text, setText] = useState(json ?? full);
  const cut = isCut(value);
  const editable = Boolean(onSave) && !cut;
  const len = typeof value === "object" && value && !Array.isArray(value) ? (value as { len?: number }).len : undefined;
  return (
    <Modal
      title={`${column}${dbType ? ` · ${dbType}` : ""}`}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="db-modal-note">
            {value === null ? "NULL" : len !== undefined ? formatBytes(len) : `${full.length} ${t("db.cell.chars")}`}
            {cut ? ` · ${t("db.cell.cut")}` : ""}
          </span>
          <button type="button" className="btn-ghost" disabled={cut} onClick={() => void backend.writeClipboard(text)}>
            <Copy size={13} /> {t("db.grid.copy")}
          </button>
          {editable && (
            <>
              <button type="button" className="btn-secondary" onClick={() => (onSave!(null), onClose())}>
                {t("db.grid.setNull")}
              </button>
              <button type="button" className="btn-primary" onClick={() => (onSave!(parseEditInput(json && kind === "json" ? JSON.stringify(JSON.parse(text)) : text, kind)), onClose())}>
                {t("db.cell.apply")}
              </button>
            </>
          )}
        </>
      }
    >
      <div className="db-cell-view">
        <DbSqlEditor value={text} onChange={setText} language={json ? "json" : "sql"} readOnly={!editable} />
      </div>
    </Modal>
  );
};

/** The statements a save will run, to confirm. */
export const DbSqlPreviewDialog: React.FC<{ statements: string[]; busy: boolean; error?: string; hint?: string; onConfirm: () => void; onClose: () => void }> = ({
  statements, busy, error, hint, onConfirm, onClose,
}) => {
  const { t } = useTranslation();
  const text = statements.map((s) => `${s};`).join("\n");
  return (
    <Modal
      title={t("db.edit.previewTitle", { count: statements.length })}
      onClose={onClose}
      wide
      footer={
        <>
          {error && <span className="db-modal-error">{error}</span>}
          <button type="button" className="btn-ghost" onClick={() => void backend.writeClipboard(text)}>
            <Copy size={13} /> {t("db.grid.copy")}
          </button>
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            {t("db.cancel")}
          </button>
          <button type="button" className="btn-primary" onClick={onConfirm} disabled={busy}>
            {busy ? t("db.edit.saving") : t("db.edit.commit")}
          </button>
        </>
      }
    >
      <p className="adv-hint">{hint ?? t("db.edit.previewHint")}</p>
      <pre className="db-sql-preview">{text}</pre>
    </Modal>
  );
};

const FORMATS: { id: ExportFormat; ext: string; name: string }[] = [
  { id: "csv", ext: "csv", name: "CSV" },
  { id: "tsv", ext: "tsv", name: "TSV" },
  { id: "xlsx", ext: "xlsx", name: "Excel" },
  { id: "json", ext: "json", name: "JSON" },
  { id: "sql", ext: "sql", name: "SQL INSERT" },
];

/** Export a table or a query's rows to a file. */
export const DbExportDialog: React.FC<{
  paneId: string;
  /** What is exported: the filtered table, or a statement. */
  source: ExportSource;
  /** The same table without the filter (offered when a filter is applied). */
  unfiltered?: ExportSource;
  /** The filter, shown next to the choice. */
  filterText?: string;
  /** File name without extension, and the table name for INSERT statements. */
  name: string;
  onClose: () => void;
  onDone: (msg: string) => void;
}> = ({ paneId, source, unfiltered, filterText, name, onClose, onDone }) => {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"filtered" | "all">("filtered");
  const [limitRows, setLimitRows] = useState(false);
  const [maxText, setMaxText] = useState("1000");
  const maxRows = limitRows ? parseRowLimit(maxText) : 0;
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [header, setHeader] = useState(true);
  const [bom, setBom] = useState(true);
  const [nullText, setNullText] = useState("");
  const [tableName, setTableName] = useState(name);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState(0);
  const [error, setError] = useState("");
  const execId = useRef(`export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const start = async () => {
    if (maxRows === null) return;
    const f = FORMATS.find((x) => x.id === format)!;
    const safe = name.replace(/[\\/:*?"<>|]+/g, "_") || "export";
    const path = await backend.pickSavePath(t("db.export.title"), `${safe}.${f.ext}`, [{ name: f.name, extensions: [f.ext] }]);
    if (!path) return;
    setBusy(true);
    setError("");
    const options: ExportOptions = { format, bom, header, nullText, tableName, maxRows };
    const from = scope === "all" && unfiltered ? unfiltered : source;
    try {
      const n = await db.exportData(paneId, { execId: execId.current, source: from, path, options }, (p) => p.type === "rows" && setRows(p.done));
      onDone(t("db.export.done", { count: n, path }));
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("db.export.title")}
      onClose={() => (busy ? db.cancel(paneId, execId.current) : onClose())}
      footer={
        <>
          {busy && <span className="db-modal-note">{t("db.export.progress", { count: rows })}</span>}
          {error && <span className="db-modal-error">{error}</span>}
          <button type="button" className="btn-ghost" onClick={() => (busy ? db.cancel(paneId, execId.current) : onClose())}>
            {busy ? t("db.stop") : t("db.cancel")}
          </button>
          <button type="button" className="btn-primary" onClick={() => void start()} disabled={busy || maxRows === null}>
            {t("db.export.choose")}
          </button>
        </>
      }
    >
      <div className="db-form">
        {unfiltered && (
          <div className="field">
            <span>{t("db.export.scope")}</span>
            <label className="checkbox-row">
              <input type="radio" name="db-export-scope" checked={scope === "filtered"} onChange={() => setScope("filtered")} disabled={busy} />
              <span>{t("db.export.filtered")}</span>
            </label>
            {filterText && (
              <code className="db-export-filter" title={filterText}>
                {filterText}
              </code>
            )}
            <label className="checkbox-row">
              <input type="radio" name="db-export-scope" checked={scope === "all"} onChange={() => setScope("all")} disabled={busy} />
              <span>{t("db.export.allData")}</span>
            </label>
          </div>
        )}
        <div className="field">
          <span>{t("db.export.rows")}</span>
          <label className="checkbox-row">
            <input type="radio" name="db-export-rows" checked={!limitRows} onChange={() => setLimitRows(false)} disabled={busy} />
            <span>{t("db.export.allRows")}</span>
          </label>
          <label className="checkbox-row db-export-limit">
            <input type="radio" name="db-export-rows" checked={limitRows} onChange={() => setLimitRows(true)} disabled={busy} />
            <span>{t("db.export.atMost")}</span>
            <input
              className={`text-input ${limitRows && maxRows === null ? "invalid" : ""}`}
              inputMode="numeric"
              value={maxText}
              onFocus={() => setLimitRows(true)}
              onChange={(e) => (setMaxText(e.target.value), setLimitRows(true))}
              disabled={busy}
            />
            <span>{t("db.export.rowsUnit")}</span>
          </label>
          {limitRows && maxRows === null && <span className="db-modal-error">{t("db.export.badLimit")}</span>}
        </div>
        <label className="field">
          <span>{t("db.export.format")}</span>
          <select className="text-input" value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)} disabled={busy}>
            {FORMATS.filter((f) => !(source.kind === "mongo" && f.id === "sql")).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {format !== "sql" && format !== "json" && (
          <label className="checkbox-row">
            <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} disabled={busy} />
            <span>{t("db.export.header")}</span>
          </label>
        )}
        {(format === "csv" || format === "tsv") && (
          <>
            <label className="checkbox-row" title={t("db.export.bomTip")}>
              <input type="checkbox" checked={bom} onChange={(e) => setBom(e.target.checked)} disabled={busy} />
              <span>{t("db.export.bom")}</span>
            </label>
            <label className="field">
              <span>{t("db.export.nullText")}</span>
              <input className="text-input" value={nullText} placeholder={t("db.export.nullEmpty")} onChange={(e) => setNullText(e.target.value)} disabled={busy} />
            </label>
          </>
        )}
        {format === "sql" && (
          <label className="field">
            <span>{t("db.export.tableName")}</span>
            <input className="text-input" value={tableName} onChange={(e) => setTableName(e.target.value)} disabled={busy} />
          </label>
        )}
        <p className="adv-hint">{t(`db.export.${source.kind}Hint`)}</p>
      </div>
    </Modal>
  );
};

/** Import a CSV file into a table. */
export const DbImportDialog: React.FC<{
  paneId: string;
  table: TableRef;
  columns: string[];
  onClose: () => void;
  onDone: (msg: string) => void;
}> = ({ paneId, table, columns, onClose, onDone }) => {
  const { t } = useTranslation();
  const [path, setPath] = useState("");
  const [delimiter, setDelimiter] = useState("");
  const [header, setHeader] = useState(true);
  const [emptyNull, setEmptyNull] = useState(true);
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!path) return;
    let alive = true;
    void db
      .importPreview(path, { delimiter, header })
      .then((p) => {
        if (!alive) return;
        setPreview(p);
        if (!delimiter) setDelimiter(p.delimiter);
        const lower = columns.map((c) => c.toLowerCase());
        setMapping(p.headers.map((h, i) => {
          const j = lower.indexOf(h.trim().toLowerCase());
          return j >= 0 ? columns[j] : header ? null : columns[i] ?? null;
        }));
        setError("");
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, delimiter, header]);

  const pick = async () => {
    const p = await backend.pickFile(t("db.import.title"), ["csv", "tsv", "txt"]);
    if (p) {
      setDelimiter("");
      setPath(p);
    }
  };

  const start = async () => {
    if (!preview) return;
    setBusy(true);
    setError("");
    try {
      const n = await db.importCsv(paneId, table, path, { delimiter, header, mapping, emptyNull }, (p) => p.type === "rows" && setDone(p.done));
      onDone(t("db.import.done", { count: n, table: table.name }));
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("db.import.titleTable", { table: table.name })}
      onClose={busy ? () => undefined : onClose}
      wide
      footer={
        <>
          {busy && <span className="db-modal-note">{t("db.import.progress", { count: done, total: preview?.total ?? 0 })}</span>}
          {error && <span className="db-modal-error">{error}</span>}
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            {t("db.cancel")}
          </button>
          <button type="button" className="btn-primary" onClick={() => void start()} disabled={busy || !preview || !mapping.some(Boolean)}>
            {t("db.import.start", { count: preview?.total ?? 0 })}
          </button>
        </>
      }
    >
      <div className="db-form">
        <div className="field">
          <span>{t("db.import.file")}</span>
          <div className="input-with-btn">
            <input className="text-input" value={path} readOnly placeholder={t("db.import.pick")} onClick={() => void pick()} />
            <button type="button" className="btn-secondary" onClick={() => void pick()}>
              <FolderOpen size={14} />
            </button>
          </div>
        </div>
        <div className="form-grid-3">
          <label className="field">
            <span>{t("db.import.delimiter")}</span>
            <select className="text-input" value={delimiter} onChange={(e) => setDelimiter(e.target.value)}>
              <option value="">{t("db.import.auto")}</option>
              <option value=",">,</option>
              <option value=";">;</option>
              <option value="\t">Tab</option>
              <option value="|">|</option>
            </select>
          </label>
          <label className="checkbox-row">
            <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} />
            <span>{t("db.import.header")}</span>
          </label>
          <label className="checkbox-row">
            <input type="checkbox" checked={emptyNull} onChange={(e) => setEmptyNull(e.target.checked)} />
            <span>{t("db.import.emptyNull")}</span>
          </label>
        </div>
        {preview && (
          <div className="db-import-preview">
            <table className="manager-table">
              <thead>
                <tr>
                  {preview.headers.map((h, i) => (
                    <th key={i}>
                      <div className="db-import-head">{h}</div>
                      <select
                        className="text-input"
                        value={mapping[i] ?? ""}
                        onChange={(e) => setMapping((m) => m.map((x, j) => (j === i ? e.target.value || null : x)))}
                      >
                        <option value="">{t("db.import.skip")}</option>
                        {columns.map((c) => (
                          <option key={c} value={c}>
                            → {c}
                          </option>
                        ))}
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, i) => (
                  <tr key={i}>
                    {preview.headers.map((_, j) => (
                      <td key={j}>{r[j] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="adv-hint">{t("db.import.hint")}</p>
      </div>
    </Modal>
  );
};

export { Modal as DbModal };
