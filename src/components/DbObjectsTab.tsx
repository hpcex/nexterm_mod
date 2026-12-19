import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Boxes, ChevronDown, ChevronUp, Database, Eye, Loader2, RefreshCw, Search, Table2 } from "lucide-react";
import { db } from "../services/db";
import type { TableRef } from "../types/db";
import { infoText } from "./DbObjectInfo";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { filterObjects, objectColumns, objectCounts, sortObjects, NUMERIC_KEYS, type DbObjectRow } from "../utils/dbObjects";
import { collectionRef } from "../utils/mongoShell";

interface Props {
  paneId: string;
  /** The database (and schema, when the tree node is one) being listed. */
  database: string;
  schema: string;
  /** Bumped to reload (the schema changed). */
  reloadKey?: number;
  /** Hidden tabs keep their rows but do not reload. */
  visible: boolean;
  /** Open a table / view / collection. */
  onOpen: (t: TableRef, view?: "data" | "structure") => void;
  /** New query tab on this database (and schema). */
  onNewQuery: (database: string, schema: string, sql?: string) => void;
  /** MongoDB: query text names a collection, not a table. */
  mongo?: boolean;
  /** More actions for a row (export, import). */
  tableMenu?: (t: TableRef) => MenuItem[];
  onError: (msg: string) => void;
}

/** The tab opened by selecting a database or schema in the tree: every object, with its details. */
export const DbObjectsTab: React.FC<Props> = ({ paneId, database, schema, reloadKey = 0, visible, onOpen, onNewQuery, mongo, tableMenu, onError }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [rows, setRows] = useState<DbObjectRow[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ key: string; desc: boolean }>({ key: "name", desc: false });
  const [picked, setPicked] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    setLoading(true);
    setError("");
    db.objectList(paneId, database, schema).then(
      (list) => alive && (setRows(list as DbObjectRow[]), setLoading(false)),
      (e) => alive && (setRows(null), setError(String(e)), setLoading(false), onError(String(e)))
    );
    return () => {
      alive = false;
    };
    // onError is a fresh closure each render; the load only re-runs on its own inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, database, schema, reloadKey, reload, visible]);

  const columns = useMemo(() => objectColumns(rows ?? []), [rows]);
  const shown = useMemo(() => sortObjects(filterObjects(rows ?? [], filter), sort.key, sort.desc), [rows, filter, sort]);
  const counts = useMemo(() => objectCounts(rows ?? []), [rows]);

  const refOf = (r: DbObjectRow): TableRef => ({ database, schema: r.schema ?? schema, name: r.name, kind: r.kind });

  const menuFor = (e: React.MouseEvent, r: DbObjectRow) => {
    e.preventDefault();
    const ref = refOf(r);
    const items: MenuItem[] = [{ label: t("db.tree.openData"), onClick: () => onOpen(ref, "data") }];
    if (mongo) {
      items.push({ label: t("db.tree.openIndexes"), onClick: () => onOpen(ref, "structure") });
      items.push({ label: t("db.tree.shellQuery"), onClick: () => onNewQuery(database, "", `${collectionRef(ref.name)}.find({})`) });
    } else {
      items.push({ label: t("db.tree.openStructure"), onClick: () => onOpen(ref, "structure") });
      items.push({ label: t("db.tree.selectQuery"), onClick: () => onNewQuery(database, ref.schema, `SELECT * FROM ${ref.name}`) });
    }
    items.push({ label: t("db.tree.copyName"), onClick: () => void navigator.clipboard?.writeText(r.name) });
    const more = tableMenu?.(ref) ?? [];
    if (more.length) items.push({ type: "separator" }, ...more);
    openMenu(e, items);
  };

  const status = mongo
    ? t("db.objects.countCollections", { n: counts.collections })
    : counts.views
      ? t("db.objects.countBoth", { tables: counts.tables, views: counts.views })
      : t("db.objects.countTables", { n: counts.tables });

  return (
    <div className="db-objects" style={{ display: visible ? "flex" : "none" }}>
      <div className="db-toolbar">
        <Database size={13} />
        <span className="db-objects-title" title={schema ? `${database}.${schema}` : database}>
          {schema ? `${database}.${schema}` : database}
        </span>
        <div className="db-where">
          <Search size={12} />
          <input className="text-input" placeholder={t("db.tree.filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <button type="button" className="btn-ghost btn-xs" title={t("db.tree.refresh")} onClick={() => setReload((n) => n + 1)} disabled={loading}>
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>
      </div>
      {error ? (
        <div className="db-tab-error">{error}</div>
      ) : rows === null ? (
        <div className="db-tab-loading">
          <Loader2 size={13} className="spin" /> {t("db.loading")}
        </div>
      ) : (
        <>
          <div className="db-objects-scroll">
            <table className="manager-table db-objects-table">
              <thead>
                <tr>
                  <th className="db-objects-num">#</th>
                  {columns.map((k) => (
                    <th key={k} className={NUMERIC_KEYS.has(k) ? "num" : ""} onClick={() => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : false }))}>
                      {t(`db.info.keys.${k}`, { defaultValue: k === "name" ? t("db.objects.name") : k === "schema" ? t("db.info.kinds.schema") : k })}
                      {sort.key === k && (sort.desc ? <ChevronDown size={11} /> : <ChevronUp size={11} />)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 && (
                  <tr>
                    <td className="db-objects-empty" colSpan={columns.length + 1}>
                      {rows.length ? t("db.tree.noMatch") : t("db.tree.empty")}
                    </td>
                  </tr>
                )}
                {shown.map((r, i) => (
                  <tr
                    key={`${r.schema ?? ""}\u0000${r.name}`}
                    className={picked === r.name ? "selected" : ""}
                    onClick={() => setPicked(r.name)}
                    onDoubleClick={() => onOpen(refOf(r), "data")}
                    onContextMenu={(e) => menuFor(e, r)}
                  >
                    <td className="db-objects-num">{i + 1}</td>
                    {columns.map((k) => {
                      const text = infoText(k, r[k]);
                      return k === "name" ? (
                        <td key={k} title={text}>
                          <span className={`db-objects-name db-tree-${r.kind}`}>
                            <span className="db-tree-icon">{r.kind === "view" ? <Eye size={13} /> : r.kind === "collection" ? <Boxes size={13} /> : <Table2 size={13} />}</span>
                            {text}
                          </span>
                        </td>
                      ) : (
                        <td key={k} className={NUMERIC_KEYS.has(k) ? "num" : ""} title={text}>
                          {text}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="db-objects-status">
            {status}
            {filter && shown.length !== rows.length ? ` · ${t("db.objects.shown", { n: shown.length })}` : ""}
          </div>
        </>
      )}
    </div>
  );
};
