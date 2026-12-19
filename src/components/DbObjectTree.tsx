import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Database, Eye, FileCode2, FolderTree, Loader2, RefreshCw, Search, Table2, Boxes } from "lucide-react";
import { db } from "../services/db";
import type { DbInfo, TableRef, TreeNode } from "../types/db";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { collectionRef } from "../utils/mongoShell";
import { DbObjectInfo, type InfoTarget } from "./DbObjectInfo";

interface Props {
  paneId: string;
  info: DbInfo;
  /** A table / view / collection was opened. */
  onOpen: (t: TableRef, view?: "data" | "structure") => void;
  /** New query tab on a database (and schema). */
  onNewQuery: (database: string, schema: string, sql?: string) => void;
  /** A database or schema was selected: show its objects in the workspace. */
  onSelectGroup?: (database: string, schema: string) => void;
  /** More actions for a table (export, import). */
  tableMenu?: (t: TableRef) => MenuItem[];
  onError: (msg: string) => void;
  /** Bumped to reload everything. */
  refreshKey?: number;
  /** Bumped to reload what is open (the schema changed). */
  reloadKey?: number;
}

interface NodeState {
  children?: TreeNode[];
  loading?: boolean;
  open?: boolean;
  error?: string;
}

const key = (path: string[]) => path.join("\u0000");

/** Databases → (schemas →) tables / views / collections, loaded as they are opened. */
export const DbObjectTree: React.FC<Props> = ({ paneId, info, onOpen, onNewQuery, onSelectGroup, tableMenu, onError, refreshKey = 0, reloadKey = 0 }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [nodes, setNodes] = useState<Record<string, NodeState>>({});
  const [filter, setFilter] = useState("");
  /** The node shown in the information panel. */
  const [selected, setSelected] = useState<InfoTarget | null>(null);
  const leafDepth = info.schemas ? 2 : 1;

  const load = useCallback(
    async (path: string[]) => {
      const k = key(path);
      setNodes((n) => ({ ...n, [k]: { ...n[k], loading: true, open: true, error: undefined } }));
      try {
        const children = await db.tree(paneId, path);
        setNodes((n) => ({ ...n, [k]: { children, open: true } }));
        return children;
      } catch (e) {
        setNodes((n) => ({ ...n, [k]: { open: true, error: String(e) } }));
        return [];
      }
    },
    [paneId]
  );

  // Databases, with the session's own one opened.
  useEffect(() => {
    setNodes({});
    void load([]).then(async (dbs) => {
      const first = dbs.find((d) => d.name === info.database) ?? (dbs.length === 1 ? dbs[0] : undefined);
      if (!first || first.leaf) return;
      const kids = await load([first.name]);
      if (info.schemas) {
        const schema = kids.find((s) => s.name === "public" || s.name === "dbo") ?? (kids.length === 1 ? kids[0] : undefined);
        if (schema) void load([first.name, schema.name]);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, refreshKey]);

  /** Reload every open node, keeping it open. */
  const nodesRef = React.useRef(nodes);
  nodesRef.current = nodes;
  const reloadOpen = useCallback(() => {
    const open = Object.entries(nodesRef.current).filter(([, s]) => s.open).map(([k]) => (k ? k.split("\u0000") : []));
    for (const p of open.sort((a, b) => a.length - b.length)) void load(p);
  }, [load]);
  useEffect(() => {
    if (reloadKey) reloadOpen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  const toggle = (path: string[]) => {
    const k = key(path);
    const s = nodes[k];
    if (s?.open) setNodes((n) => ({ ...n, [k]: { ...s, open: false } }));
    else if (s?.children) setNodes((n) => ({ ...n, [k]: { ...s, open: true } }));
    else void load(path);
  };

  const refOf = (path: string[], node: TreeNode): TableRef => ({
    database: path[0] ?? "",
    schema: info.schemas ? path[1] ?? "" : "",
    name: node.name,
    kind: node.kind,
  });

  const menuFor = (e: React.MouseEvent, path: string[], node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [];
    const isObject = node.kind === "table" || node.kind === "view" || node.kind === "collection";
    if (isObject) {
      const ref = refOf(path, node);
      items.push({ label: t("db.tree.openData"), onClick: () => onOpen(ref, "data") });
      if (info.engine === "mongodb") {
        items.push({ label: t("db.tree.openIndexes"), onClick: () => onOpen(ref, "structure") });
        items.push({ label: t("db.tree.shellQuery"), onClick: () => onNewQuery(ref.database, "", `${collectionRef(node.name)}.find({})`) });
      } else {
        items.push({ label: t("db.tree.openStructure"), onClick: () => onOpen(ref, "structure") });
        items.push({ label: t("db.tree.selectQuery"), onClick: () => onNewQuery(ref.database, ref.schema, `SELECT * FROM ${node.name}`) });
      }
      items.push({ label: t("db.tree.copyName"), onClick: () => void navigator.clipboard?.writeText(node.name) });
      const more = tableMenu?.(ref) ?? [];
      if (more.length) items.push({ type: "separator" }, ...more);
    } else {
      const full = [...path, node.name];
      if (info.engine !== "redis") {
        items.push({ label: t("db.tree.newQuery"), onClick: () => onNewQuery(full[0], info.schemas ? full[1] ?? "" : "") });
      }
      items.push({ label: t("db.tree.refresh"), onClick: () => void load(full) });
      items.push({ label: t("db.tree.copyName"), onClick: () => void navigator.clipboard?.writeText(node.name) });
    }
    openMenu(e, items);
  };

  const q = filter.trim().toLowerCase();
  const icon = (n: TreeNode) => {
    switch (n.kind) {
      case "database":
        return <Database size={13} />;
      case "schema":
        return <FolderTree size={13} />;
      case "view":
        return <Eye size={13} />;
      case "collection":
        return <Boxes size={13} />;
      default:
        return <Table2 size={13} />;
    }
  };

  const renderLevel = (path: string[], depth: number): React.ReactNode => {
    const s = nodes[key(path)];
    if (!s) return null;
    if (s.loading && !s.children) {
      return (
        <div className="db-tree-row db-tree-muted" style={{ paddingLeft: 8 + depth * 14 }}>
          <Loader2 size={12} className="spin" /> {t("db.loading")}
        </div>
      );
    }
    if (s.error) {
      return (
        <div className="db-tree-row db-tree-error" style={{ paddingLeft: 8 + depth * 14 }} title={s.error} onClick={() => onError(s.error!)}>
          {s.error}
        </div>
      );
    }
    const children = s.children ?? [];
    const leafLevel = depth >= leafDepth || (info.engine === "mongodb" && depth >= 1);
    const shown = leafLevel && q ? children.filter((c) => c.name.toLowerCase().includes(q)) : children;
    if (!shown.length) {
      return (
        <div className="db-tree-row db-tree-muted" style={{ paddingLeft: 22 + depth * 14 }}>
          {q && children.length ? t("db.tree.noMatch") : t("db.tree.empty")}
        </div>
      );
    }
    return shown.map((n) => {
      const full = [...path, n.name];
      const st = nodes[key(full)];
      const object = n.leaf;
      return (
        <React.Fragment key={n.name}>
          <div
            className={`db-tree-row db-tree-${n.kind} ${selected && key(selected.path) === key(full) ? "selected" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => {
              setSelected({ path: full, kind: n.kind, name: n.name });
              if (n.kind === "database" || n.kind === "schema") onSelectGroup?.(full[0], n.kind === "schema" ? n.name : "");
              if (!object) toggle(full);
            }}
            onDoubleClick={() => object && onOpen(refOf(path, n), "data")}
            onContextMenu={(e) => {
              setSelected({ path: full, kind: n.kind, name: n.name });
              menuFor(e, path, n);
            }}
            title={n.detail ? `${n.name} — ${n.detail}` : n.name}
          >
            <span className="db-tree-caret">{object ? null : st?.open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
            <span className="db-tree-icon">{icon(n)}</span>
            <span className="db-tree-name">{n.name}</span>
            {n.detail && info.engine === "redis" && <span className="db-tree-detail">{n.detail}</span>}
          </div>
          {!object && st?.open && renderLevel(full, depth + 1)}
        </React.Fragment>
      );
    });
  };

  return (
    <div className="db-tree">
      <div className="db-tree-tools">
        <div className="db-tree-search">
          <Search size={12} />
          <input className="text-input" placeholder={t("db.tree.filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <button type="button" className="btn-ghost btn-xs" title={t("db.newQuery")} onClick={() => onNewQuery(info.database, "")}>
          <FileCode2 size={13} />
        </button>
        <button
          type="button"
          className="btn-ghost btn-xs"
          title={t("db.tree.refresh")}
          onClick={reloadOpen}
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="db-tree-body">{renderLevel([], 0)}</div>
      {info.engine !== "redis" && <DbObjectInfo paneId={paneId} target={selected} reloadKey={reloadKey} />}
    </div>
  );
};
