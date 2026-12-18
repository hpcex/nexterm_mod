// The collection tree of an API pane: folders and requests in Bruno's order, coloured methods,
// tags and error marks; search; context menus (new / rename / duplicate / save as / delete /
// settings / copy path / show in Explorer); drag and drop to reorder and move (`api_move`). New
// requests open as unsaved tabs and appear here once saved; new folders are made at once.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ChevronDown, ChevronRight, FilePlus2, Folder, FolderOpen, FolderPlus, RefreshCw, Search } from "lucide-react";
import { apiBackend, type ApiCreateKind } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiTreeNode } from "../../types/api";
import { methodClass } from "../../utils/apiSession";
import { dropPositionAt, dropTarget, filterTree, findNode, folderChain, isRequestKind, type DropPosition } from "../../utils/apiTree";
import { useContextMenu, type MenuItem } from "../ContextMenu";
import { useApiPane } from "./context";
import { hasCommand } from "./commandAdapter";
import { isEditableKind } from "../../utils/apiUx";
import { RequestProxyMark } from "./RequestProxySettings";
import { requestProxyOf } from "../../utils/apiProxy";

export interface ApiTreeProps {
  /** Path of the request shown in the editor (highlighted). */
  activePath: string | null;
  /** A file or folder moved / was renamed: tabs follow it. */
  onPathChanged: (from: string, to: string) => void;
  /** Deleted: tabs under it close. */
  onDeleted: (path: string) => void;
}

const KIND_LABEL: Record<string, string> = { graphql: "GQL", grpc: "gRPC", websocket: "WS" };

/** The short method label of a tree row. */
function methodLabel(n: ApiTreeNode): string {
  if (n.kind === "http") return (n.method ?? "GET").toUpperCase();
  if (n.kind === "grpc") return "gRPC";
  return KIND_LABEL[n.kind] ?? "";
}

export const ApiTree: React.FC<ApiTreeProps> = ({ activePath, onPathChanged, onDeleted }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const openMenu = useContextMenu();
  const tree = pane.snapshot.tree;
  const ro = pane.readOnly;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ path: string; over?: string; pos?: DropPosition } | null>(null);
  const body = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => filterTree(tree, query), [tree, query]);
  const searching = Boolean(query.trim());

  // The opened request's folders open too.
  useEffect(() => {
    if (!activePath) return;
    const chain = folderChain(activePath);
    if (chain.every((f) => expanded.has(f))) return;
    setExpanded((s) => new Set([...s, ...chain]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath]);

  const toggle = (path: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  const run = async <T,>(f: () => Promise<T>): Promise<T | undefined> => {
    try {
      const r = await f();
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
      return r;
    } catch (e) {
      pane.toast(String(e));
      return undefined;
    }
  };

  const create = async (parent: string, kind: ApiCreateKind) => {
    if (kind !== "folder") {
      // A request reaches the collection when it is saved (its folder is the save dialog's default).
      if (parent) setExpanded((s) => new Set([...s, parent, ...folderChain(`${parent}/x`)]));
      pane.newRequest(kind, parent);
      return;
    }
    const path = await run(() => apiBackend.create(pane.root, parent, t("api.tree.newFolderName"), kind));
    if (!path) return;
    if (parent) setExpanded((s) => new Set([...s, parent, ...folderChain(path)]));
    setSelected(path);
    setRenaming(path);
  };

  const rename = async (node: ApiTreeNode, name: string) => {
    setRenaming(null);
    if (!name.trim() || name.trim() === node.name) return;
    const to = await run(() => apiBackend.rename(pane.root, node.path, name.trim()));
    if (to && to !== node.path) {
      onPathChanged(node.path, to);
      setExpanded((s) => new Set([...s].map((p) => (p === node.path || p.startsWith(`${node.path}/`) ? to + p.slice(node.path.length) : p))));
    }
  };

  const remove = async (node: ApiTreeNode) => {
    const folder = node.kind === "folder";
    const a = await pane.ask({
      title: t("api.tree.deleteTitle"),
      message: t(folder ? "api.tree.deleteFolder" : "api.tree.deleteRequest", { name: node.name }),
      okLabel: t("api.tree.delete"),
      danger: true,
    });
    if (!a.ok) return;
    const done = await run(() => apiBackend.remove(pane.root, node.path).then(() => true));
    if (done) onDeleted(node.path);
  };

  const duplicate = async (node: ApiTreeNode) => {
    const path = await run(() => apiBackend.duplicate(pane.root, node.path));
    if (path) {
      setSelected(path);
      pane.openTab({ kind: "request", path, itemKind: node.kind });
    }
  };

  const absolute = (rel: string) => `${pane.root.replace(/[\\/]+$/, "")}${rel ? `\\${rel.replace(/\//g, "\\")}` : ""}`;

  const newItems = (parent: string): MenuItem[] => [
    { label: t("api.tree.newHttp"), onClick: () => void create(parent, "http") },
    { label: t("api.tree.newGraphql"), onClick: () => void create(parent, "graphql") },
    { label: t("api.tree.newGrpc"), onClick: () => void create(parent, "grpc") },
    { label: t("api.tree.newWebsocket"), onClick: () => void create(parent, "websocket") },
    { type: "separator" },
    { label: t("api.tree.newFolder"), onClick: () => void create(parent, "folder") },
  ];

  const menuFor = (e: React.MouseEvent, node: ApiTreeNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [];
    if (!node || node.kind === "folder") {
      const parent = node?.path ?? "";
      if (!ro) items.push(...newItems(parent));
      items.push({ type: "separator" });
      items.push({ label: node ? t("api.tree.runFolder") : t("api.tree.runCollection"), onClick: () => pane.openTab({ kind: "runner", folder: parent }) });
      if (!ro) items.push({ label: node ? t("api.tree.importHere") : t("api.toolbar.import"), onClick: () => pane.showImport(parent) });
      if (!node) items.push({ label: t("api.toolbar.export"), onClick: () => pane.showExport() });
      if (node) {
        items.push({ type: "separator" });
        items.push({ label: t("api.tree.folderSettings"), onClick: () => pane.openTab({ kind: "folder", path: node.path }) });
        if (!ro) {
          items.push({ label: t("api.tree.rename"), onClick: () => setRenaming(node.path) });
          items.push({ label: t("api.tree.delete"), danger: true, onClick: () => void remove(node) });
        }
      } else {
        items.push({ type: "separator" }, { label: t("api.toolbar.collectionSettings"), onClick: () => pane.openTab({ kind: "collection" }) });
      }
    } else {
      if (isRequestKind(node.kind)) items.push({ label: t("api.tree.open"), onClick: () => pane.openTab({ kind: "request", path: node.path, itemKind: node.kind }) });
      const copyLabel = node.kind === "grpc" ? t("apiLinks.command.copyGrpcurl") : node.kind === "websocket" ? t("apiLinks.command.copyWebsocat") : t("api.code.copyCurl");
      if (hasCommand(node.kind)) items.push({ label: copyLabel, onClick: () => pane.copyCommand(node.path, node.kind) });
      if (node.kind === "http" || node.kind === "graphql") items.push({ label: t("api.code.generate"), onClick: () => pane.showCode(node.path) });
      if (hasCommand(node.kind)) {
        items.push({ label: pane.runInTerminalLabel, onClick: () => pane.runInTerminal(node.path, node.kind) });
        items.push({ label: t("apiLinks.forward.saveRule"), disabled: Boolean(pane.forwardRuleBlocked), title: pane.forwardRuleBlocked, onClick: () => pane.saveForwardRule(node.path, node.kind) });
      }
      if (node.kind === "http") items.push({ label: t("api.forward.openInBrowser"), onClick: () => pane.openInBrowser(node.path) });
      if (isEditableKind(node.kind)) {
        const kind = node.kind;
        items.push({ label: t("apiUx.save.saveAs"), onClick: () => void pane.saveRequest({ mode: "saveAs", kind, path: node.path }) });
      }
      if (!ro) {
        items.push({ type: "separator" });
        items.push({ label: t("api.tree.rename"), onClick: () => setRenaming(node.path) });
        if (isRequestKind(node.kind)) items.push({ label: t("api.tree.duplicate"), onClick: () => void duplicate(node) });
        items.push({ label: t("api.tree.delete"), danger: true, onClick: () => void remove(node) });
      }
    }
    items.push({ type: "separator" });
    if (node) items.push({ label: t("api.tree.copyPath"), onClick: () => void backend.writeClipboard(node.path) });
    if (!pane.managed) items.push({ label: t("api.tree.reveal"), onClick: () => void backend.revealPath(absolute(node?.path ?? "")).catch((err) => pane.toast(String(err))) });
    openMenu(e, items);
  };

  const onDrop = async (target: ApiTreeNode, pos: DropPosition) => {
    const from = drag?.path;
    setDrag(null);
    if (!from) return;
    const dragged = findNode(tree, from);
    if (!dragged) return;
    const to = dropTarget(tree, dragged, target, pos);
    if (!to) return;
    const moved = await run(() => apiBackend.move(pane.root, from, to.parent, to.index));
    if (moved && moved !== from) onPathChanged(from, moved);
    if (to.parent) setExpanded((s) => new Set([...s, to.parent]));
  };

  const row = (n: ApiTreeNode, depth: number): React.ReactNode => {
    const folder = n.kind === "folder";
    const open = folder && (searching || expanded.has(n.path));
    const unsupported = !folder && !isRequestKind(n.kind);
    const label = methodLabel(n);
    const over = drag?.over === n.path ? drag.pos : undefined;
    return (
      <React.Fragment key={n.path}>
        <div
          className={`api-tree-row ${n.path === activePath ? "active" : ""} ${n.path === selected ? "selected" : ""} ${unsupported ? "unsupported" : ""} ${over ? `drop-${over}` : ""}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable={!ro && renaming !== n.path}
          title={n.error ? `${n.name}\n${n.error}` : unsupported ? `${n.name}\n${t("api.tree.unsupported")}` : [n.name, n.path, n.tags?.length ? n.tags.map((x) => `#${x}`).join(" ") : ""].filter(Boolean).join("\n")}
          onClick={() => {
            setSelected(n.path);
            if (folder) toggle(n.path);
            else if (isRequestKind(n.kind)) pane.openTab({ kind: "request", path: n.path, itemKind: n.kind });
          }}
          onContextMenu={(e) => {
            setSelected(n.path);
            menuFor(e, n);
          }}
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", n.path);
            setDrag({ path: n.path });
          }}
          onDragOver={(e) => {
            if (!drag || drag.path === n.path) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            const pos = dropPositionAt(e.clientY - r.top, r.height, folder);
            if (drag.over !== n.path || drag.pos !== pos) setDrag({ ...drag, over: n.path, pos });
          }}
          onDragLeave={() => drag?.over === n.path && setDrag({ path: drag.path })}
          onDrop={(e) => {
            e.preventDefault();
            void onDrop(n, drag?.pos ?? "after");
          }}
          onDragEnd={() => setDrag(null)}
        >
          <span className="api-tree-caret">{folder ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
          {folder ? (
            <span className="api-tree-icon">{open ? <FolderOpen size={13} /> : <Folder size={13} />}</span>
          ) : (
            <span className={`api-tree-method api-m-${n.kind === "http" ? methodClass(n.method) : n.kind}`}>{label}</span>
          )}
          {renaming === n.path ? (
            <input
              className="api-tree-rename"
              autoFocus
              defaultValue={n.name}
              onClick={(e) => e.stopPropagation()}
              onFocus={(e) => e.target.select()}
              onBlur={(e) => !e.target.dataset.cancel && void rename(n, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") {
                  (e.target as HTMLInputElement).dataset.cancel = "1";
                  setRenaming(null);
                }
              }}
            />
          ) : (
            <span className="api-tree-name">{n.name}</span>
          )}
          {!folder && <RequestProxyMark proxy={requestProxyOf(pane.settings.requestProxies, n.path)} />}
          {n.tags?.map((tag) => (
            <span key={tag} className="api-tag">
              {tag}
            </span>
          ))}
          {n.error && <AlertCircle size={12} className="api-danger" />}
        </div>
        {open && n.children?.map((c) => row(c, depth + 1))}
      </React.Fragment>
    );
  };

  return (
    <div className="api-tree" onContextMenu={(e) => menuFor(e, null)}>
      <div className="api-tree-tools">
        <div className="api-tree-search">
          <Search size={12} />
          <input className="text-input" placeholder={t("api.tree.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {!ro && (
          <>
            <button type="button" className="btn-ghost btn-xs" title={t("api.tree.newHttp")} onClick={() => void create("", "http")}>
              <FilePlus2 size={13} />
            </button>
            <button type="button" className="btn-ghost btn-xs" title={t("api.tree.newFolder")} onClick={() => void create("", "folder")}>
              <FolderPlus size={13} />
            </button>
          </>
        )}
        <button type="button" className="btn-ghost btn-xs" title={t("api.tree.refresh")} onClick={() => void pane.refresh()}>
          <RefreshCw size={13} />
        </button>
      </div>
      <div
        ref={body}
        className="api-tree-body"
        tabIndex={-1}
        onKeyDown={(e) => {
          // F2 renames, Delete deletes, Enter opens the selected row.
          if (renaming || !selected || (e.target as HTMLElement).tagName === "INPUT") return;
          const node = findNode(tree, selected);
          if (!node) return;
          if (e.key === "F2" && !ro) {
            e.preventDefault();
            setRenaming(node.path);
          } else if (e.key === "Delete" && !ro) {
            e.preventDefault();
            void remove(node);
          } else if (e.key === "Enter" && isRequestKind(node.kind)) {
            e.preventDefault();
            pane.openTab({ kind: "request", path: node.path, itemKind: node.kind });
          }
        }}
        onDragOver={(e) => {
          // Dropping on the empty space below the rows: to the end of the collection root.
          if (drag && e.target === body.current) e.preventDefault();
        }}
        onDrop={(e) => {
          if (e.target !== body.current || !drag) return;
          e.preventDefault();
          void onDrop(tree, "inside");
        }}
      >
        {shown?.children?.map((c) => row(c, 0))}
        {!tree.children?.length && <div className="api-empty-hint">{t("api.tree.empty")}</div>}
        {searching && !shown?.children?.length && tree.children?.length ? <div className="api-empty-hint">{t("api.tree.noMatch")}</div> : null}
      </div>
    </div>
  );
};
