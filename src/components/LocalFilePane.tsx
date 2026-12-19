import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SyncLocalDirectory } from "./SftpSync";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Copy,
  Eye,
  EyeOff,
  ChevronRight,
  Download,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  Home,
  Loader2,
  Monitor,
  Music,
  PanelLeft,
  RefreshCw,
  Upload,
  Video,
} from "lucide-react";
import { backend } from "../services/backend";
import { fmtSize, isDirLike, sortEntries, type RemoteEntry } from "../utils/sftpPaths";
import { FileEntries, FileSearch, FileViewSwitch, fileViewMenu, useFileCursor, type FileSort, type FileView } from "./FileEntries";
import { useContextMenu } from "./ContextMenu";

/** Drag payload of local rows: dropped on the remote list, they upload. */
export const LOCAL_DRAG = "application/x-nexterm-local-rows";
/** Drag payload of remote rows: dropped on the local list, they download. */
export const REMOTE_DRAG = "application/x-nexterm-remote-rows";

export interface LocalDragItem {
  name: string;
  path: string;
  isDir: boolean;
}

const LAST_DIR_KEY = "nexterm.explorer.localDir";
const LOCAL_VIEW_KEY = "nexterm.explorer.localView";

interface LocalView extends FileView {
  navOpen: boolean;
  showHidden: boolean;
}

function loadLocalView(): LocalView {
  const defaults: LocalView = { mode: "details", iconSize: "medium", navOpen: true, showHidden: false };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(LOCAL_VIEW_KEY) ?? "null") };
  } catch {
    return defaults;
  }
}

/** The folder above `path` ("" = the drive list / root). */
export function localParent(path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  if (i < 0) return "";
  const parent = p.slice(0, i);
  if (!parent) return "/";
  // Windows: "C:" → "C:\" (drive root)
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

// ---- local folder tree -------------------------------------------------------

type TreeChildren = Map<string, RemoteEntry[] | null | string>;

interface TreeNodeProps {
  path: string;
  name: string;
  depth: number;
  cwd: string;
  expanded: Set<string>;
  children: TreeChildren;
  showHidden: boolean;
  onToggle: (p: string) => void;
  onOpen: (p: string) => void;
  icon?: React.ReactNode;
}

const LocalTreeNode: React.FC<TreeNodeProps> = ({ path, name, depth, cwd, expanded, children, showHidden, onToggle, onOpen, icon }) => {
  const { t } = useTranslation();
  const open = expanded.has(path);
  const kids = children.get(path);
  const list = Array.isArray(kids) ? sortEntries(kids.filter((e) => showHidden || !e.name.startsWith(".")), "name", false) : [];
  const leaf = Array.isArray(kids) && list.length === 0;
  return (
    <>
      <div
        className={`fx-tree-row ${cwd === path ? "current" : ""}`}
        style={{ paddingLeft: 4 + depth * 14 }}
        title={path || t("explorer.drives")}
        onClick={() => onOpen(path)}
        onDoubleClick={() => onToggle(path)}
      >
        <button
          type="button"
          className={`fx-tree-twisty ${open ? "open" : ""} ${leaf ? "leaf" : ""}`}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(path);
          }}
        >
          {kids === null && open ? <Loader2 size={11} className="spin" /> : <ChevronRight size={12} />}
        </button>
        {icon ?? (open && !leaf ? <FolderOpen size={14} className="fx-tree-ico" /> : <Folder size={14} className="fx-tree-ico" />)}
        <span className="fx-tree-name">{name}</span>
      </div>
      {open && typeof kids === "string" && (
        <div className="fx-tree-error" style={{ paddingLeft: 22 + (depth + 1) * 14 }} title={kids}>
          {t("explorer.treeError")}
        </div>
      )}
      {open && list.map((k) => (
        <LocalTreeNode
          key={k.path}
          path={k.path}
          name={k.name}
          depth={depth + 1}
          cwd={cwd}
          expanded={expanded}
          children={children}
          showHidden={showHidden}
          onToggle={onToggle}
          onOpen={onOpen}
        />
      ))}
    </>
  );
};

// ---- known dir icons ---------------------------------------------------------

const KNOWN_ICON: Record<string, React.ReactNode> = {
  desktop: <Monitor size={14} className="fx-tree-ico" />,
  documents: <FileText size={14} className="fx-tree-ico" />,
  downloads: <Download size={14} className="fx-tree-ico" />,
  pictures: <FileImage size={14} className="fx-tree-ico" />,
  music: <Music size={14} className="fx-tree-ico" />,
  videos: <Video size={14} className="fx-tree-ico" />,
  home: <Home size={14} className="fx-tree-ico home" />,
};

// ---- main component ----------------------------------------------------------

interface Props {
  fallbackDir: string;
  connected: boolean;
  downloadedDirs: string[];
  onUpload: (paths: string[]) => void;
  onDownloadDrop: (items: LocalDragItem[], dir: string) => void;
  onError: (e: unknown) => void;
}

export const LocalFilePane: React.FC<Props> = ({ fallbackDir, connected, downloadedDirs, onUpload, onDownloadDrop, onError }) => {
  const { t } = useTranslation();

  const openMenu = useContextMenu();
  const [view, setPrefs] = useState(loadLocalView);
  const setView = (patch: Partial<LocalView>) => setPrefs((v) => ({ ...v, ...patch }));
  useEffect(() => {
    try { localStorage.setItem(LOCAL_VIEW_KEY, JSON.stringify(view)); } catch { /* storage unavailable */ }
  }, [view]);

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const nav = useRef<{ back: string[]; forward: string[] }>({ back: [], forward: [] });
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<FileSort>({ key: "name", desc: false });
  const [loading, setLoading] = useState(false);
  // Current directory and its listing
  const [cwd, setCwd] = useState<string | null>(null);
  const cwdRef = useRef<string | null>(null);
  const [entries, setEntries] = useState<RemoteEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [address, setAddress] = useState("");
  const [dropOver, setDropOver] = useState(false);
  const anchor = useRef<string | null>(null);
  const token = useRef(0);
  const refreshTimer = useRef<number>();
  const navigating = useRef(false);

  // Nav pane
  const [knownDirs, setKnownDirs] = useState<{ key: string; path: string }[]>([]);
  // Tree state: maps folder path → its direct subfolder entries (null=loading, string=error)
  const [treeChildren, setTreeChildren] = useState<TreeChildren>(new Map());
  const [treeExpanded, setTreeExpanded] = useState<Set<string>>(new Set());
  const treeChildrenRef = useRef(treeChildren);
  treeChildrenRef.current = treeChildren;
  const treePending = useRef(new Set<string>());

  const syncDir = React.useContext(SyncLocalDirectory);
  useEffect(() => {
    if (!syncDir) return;
    syncDir.current = cwd ?? "";
    return () => { syncDir.current = ""; };
  }, [cwd, syncDir]);

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Update history only after a successful listing. An empty path is a valid history entry (drives).
  const load = useCallback(async (path: string, action: "open" | "initial" | "refresh" | "back" | "forward" = "open") => {
    window.clearTimeout(refreshTimer.current);
    const mine = ++token.current;
    navigating.current = action !== "refresh";
    setLoading(true);
    try {
      const r = await backend.localListDir(path);
      if (mine !== token.current) return;
      const previous = cwdRef.current;
      if (previous !== null && previous !== r.path) {
        const { back, forward } = nav.current;
        if (action === "back") {
          back.pop();
          forward.push(previous);
        } else if (action === "forward") {
          forward.pop();
          back.push(previous);
        } else {
          nav.current = { back: [...back.slice(-99), previous], forward: [] };
        }
        setFilter("");
        listRef.current?.scrollTo(0, 0);
      }
      cwdRef.current = r.path;
      setCwd(r.path);
      if (document.activeElement !== inputRef.current) setAddress(r.path);
      if (action !== "refresh") {
        setSelected(new Set());
        anchor.current = null;
      }
      setEntries(r.entries);
      try { localStorage.setItem(LAST_DIR_KEY, r.path); } catch { /* storage unavailable */ }
      setTreeChildren((m) => new Map(m).set(r.path, r.entries.filter(isDirLike)));
    } catch (e) {
      if (mine !== token.current) return;
      if (action === "initial" && path) void load("");
      else onErrorRef.current(e);
    } finally {
      if (mine === token.current) {
        navigating.current = false;
        setLoading(false);
      }
    }
  }, []);

  // Coalesce batch downloads and never interrupt a navigation in progress.
  useEffect(() => {
    const dir = cwdRef.current;
    if (navigating.current || !dir || !downloadedDirs.some((d) => d.toLowerCase() === dir.toLowerCase())) return;
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => void load(dir, "refresh"), 150);
  }, [downloadedDirs, load]);

  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);

  // Fetch subfolders for the tree
  const treeFetch = useCallback((path: string) => {
    if (treePending.current.has(path) || treeChildrenRef.current.has(path)) return;
    treePending.current.add(path);
    setTreeChildren((m) => new Map(m).set(path, null));
    backend.localListDir(path)
      .then((r) => setTreeChildren((m) => new Map(m).set(path, r.entries.filter(isDirLike))))
      .catch((e) => setTreeChildren((m) => new Map(m).set(path, String(e))))
      .finally(() => treePending.current.delete(path));
  }, []);

  const treeToggle = (path: string) => {
    const open = treeExpanded.has(path);
    setTreeExpanded((s) => {
      const next = new Set(s);
      if (open) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!open) treeFetch(path);
  };

  // Auto-expand tree down to cwd
  useEffect(() => {
    if (!cwd) return;
    // Build the chain of ancestor paths
    const chain: string[] = [];
    let p = localParent(cwd);
    while (p && p !== chain[chain.length - 1]) {
      chain.push(p);
      if (p === "" || p === "/" || /^[A-Za-z]:\\$/.test(p)) break;
      p = localParent(p);
    }
    setTreeExpanded((s) => chain.every((x) => s.has(x)) ? s : new Set([...s, ...chain]));
    for (const path of chain) treeFetch(path);
  }, [cwd, treeFetch]);

  // Seed the tree root on first render
  useEffect(() => {
    treeFetch("");
    backend.localKnownDirs().then(setKnownDirs).catch(() => setKnownDirs([]));
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_DIR_KEY); } catch { /* ok */ }
    void load(last ?? fallbackDir, "initial");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- selection helpers
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const rows = entries.filter((e) => (view.showHidden || !e.name.startsWith(".")) && (!q || e.name.toLowerCase().includes(q)));
    return sortEntries(rows, sort.key, sort.desc);
  }, [filter, entries, view.showHidden, sort]);
  const chosen = visible.filter((e) => selected.has(e.path));
  const selBytes = chosen.reduce((n, e) => n + (isDirLike(e) ? 0 : e.size), 0);

  const click = (e: React.MouseEvent, entry: RemoteEntry) => {
    const from = anchor.current ? visible.findIndex((x) => x.path === anchor.current) : -1;
    if (e.shiftKey && from >= 0) {
      const to = visible.findIndex((x) => x.path === entry.path);
      setSelected(new Set(visible.slice(Math.min(from, to), Math.max(from, to) + 1).map((x) => x.path)));
      return;
    }
    anchor.current = entry.path;
    if (e.ctrlKey || e.metaKey) {
      setSelected((s) => { const n = new Set(s); if (!n.delete(entry.path)) n.add(entry.path); return n; });
    } else {
      setSelected(new Set([entry.path]));
    }
  };

  const openEntry = (entry: RemoteEntry) => {
    if (entry.kind === "dir") void load(entry.path);
    else void backend.openLocalPath(entry.path).catch((e) => onErrorRef.current(e));
  };

  // ---- drag
  const dragStart = (ev: React.DragEvent, entry: RemoteEntry) => {
    const rows = selected.has(entry.path) ? chosen : [entry];
    const items: LocalDragItem[] = rows.map((r) => ({ name: r.name, path: r.path, isDir: r.kind === "dir" }));
    ev.dataTransfer.setData(LOCAL_DRAG, JSON.stringify(items));
    ev.dataTransfer.effectAllowed = "copy";
  };

  const canDrop = (ev: React.DragEvent) => connected && Boolean(cwd) && ev.dataTransfer.types.includes(REMOTE_DRAG);

  const goHistory = (direction: "back" | "forward") => {
    const stack = nav.current[direction];
    if (stack.length) void load(stack[stack.length - 1], direction);
  };
  const goUp = () => cwd && void load(localParent(cwd));
  const refresh = () => cwd !== null && void load(cwd, "refresh");
  const focusList = () => rootRef.current?.focus();
  const copyPaths = () => void backend.writeClipboard(chosen.map((x) => x.path).join("\n")).catch(onError);
  const upload = () => onUpload(chosen.map((x) => x.path));
  const cursorKey = useFileCursor(listRef, anchor, view, visible, setSelected);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input") || (e.key === "Enter" && (e.target as HTMLElement).closest("button"))) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (ctrl && key === "f") rootRef.current?.querySelector<HTMLInputElement>(".fx-search input")?.focus();
    else if (ctrl && key === "l") inputRef.current?.focus();
    else if (e.key === "F5" || (ctrl && key === "r")) refresh();
    else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) goUp();
    else if (e.altKey && e.key === "ArrowLeft") goHistory("back");
    else if (e.altKey && e.key === "ArrowRight") goHistory("forward");
    else if (e.key === "Enter" && chosen.length === 1) openEntry(chosen[0]);
    else if (!cursorKey(e)) return;
    e.preventDefault();
  };

  // ---- drives for the tree root
  const isWin = typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
  const driveEntries = Array.isArray(treeChildren.get("")) ? (treeChildren.get("") as RemoteEntry[]) : [];

  return (
    <div className="fx fx-local" ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="fx-toolbar">
        <div className="fx-nav-btns">
          <button type="button" className="fx-btn" title={`${t("sftp.back")} (Alt+←)`} disabled={!nav.current.back.length} onClick={() => goHistory("back")}>
            <ArrowLeft size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("explorer.forward")} (Alt+→)`} disabled={!nav.current.forward.length} onClick={() => goHistory("forward")}>
            <ArrowRight size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("sftp.up")} (Alt+↑)`} disabled={!cwd} onClick={goUp}>
            <ArrowUp size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("sftp.refresh")} (F5)`} onClick={refresh}>
            <RefreshCw size={15} className={loading ? "spin" : ""} />
          </button>
        </div>
        <label className="fx-address">
          <Monitor size={15} className="fx-local-icon" />
          <span className="fx-local-label">{t("explorer.local")}</span>
          <input
            ref={inputRef}
            className="fx-address-input"
            aria-label={t("explorer.local")}
            title={cwd || t("explorer.drives")}
            value={address}
            spellCheck={false}
            placeholder={t("explorer.drives")}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void load(address.trim());
              if (e.key === "Enter" || e.key === "Escape") focusList();
            }}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => setAddress(cwd ?? "")}
          />
        </label>
        <FileSearch value={filter} onChange={setFilter} focusList={focusList} />
      </div>
      <div className={`fx-progress ${loading ? "on" : ""}`} />

      <div className="fx-commands">
        <button type="button" className="fx-cmd" title={t("explorer.uploadSelected")} disabled={!connected || !cwd || !chosen.length} onClick={upload}>
          <Upload size={15} /> {t("explorer.uploadShort")}
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon" title={t("sftp.copyPath")} disabled={!chosen.length} onClick={copyPaths}>
          <Copy size={15} />
        </button>
        <span className="fx-spacer" />
        <button type="button" className={`fx-cmd fx-cmd-icon ${view.showHidden ? "active" : ""}`} title={t("sftp.showHidden")} aria-pressed={view.showHidden} onClick={() => setView({ showHidden: !view.showHidden })}>
          {view.showHidden ? <Eye size={15} /> : <EyeOff size={15} />}
        </button>
        <FileViewSwitch view={view} onChange={setView} />
        <button type="button" className={`fx-cmd fx-cmd-icon ${view.navOpen ? "active" : ""}`} aria-label={t("explorer.navPane")} title={t("explorer.navPane")} aria-pressed={view.navOpen} onClick={() => setView({ navOpen: !view.navOpen })}>
          <PanelLeft size={15} />
        </button>
      </div>

      <div className="fx-main">
        {view.navOpen && (
          <nav className="fx-navpane">
            {/* Known dirs */}
            {knownDirs.length > 0 && (
              <div className="fx-nav-group">
                <div className="fx-nav-title static">{t("explorer.quickAccess")}</div>
                {knownDirs.map((kd) => (
                  <button
                    key={kd.key}
                    type="button"
                    className={`fx-nav-item ${cwd === kd.path ? "current" : ""}`}
                    title={kd.path}
                    onClick={() => void load(kd.path)}
                  >
                    {KNOWN_ICON[kd.key] ?? <Folder size={14} className="fx-tree-ico" />}
                    <span>{t(`explorer.knownDir.${kd.key}`, { defaultValue: kd.key })}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Drive tree */}
            <button type="button" className="fx-nav-title" onClick={() => void load("")}>
              <HardDrive size={12} />
              {t("explorer.drives")}
            </button>
            <div className="fx-tree">
              {isWin ? (
                <>
                  {driveEntries.map((drive) => (
                    <LocalTreeNode
                      key={drive.path}
                      path={drive.path}
                      name={drive.name}
                      depth={0}
                      cwd={cwd ?? ""}
                      expanded={treeExpanded}
                      children={treeChildren}
                      showHidden={view.showHidden}
                      onToggle={treeToggle}
                      onOpen={(p) => void load(p)}
                      icon={<HardDrive size={14} className="fx-tree-ico root" />}
                    />
                  ))}
                  {treeChildren.get("") === null && (
                    <div className="fx-tree-row" style={{ paddingLeft: 18 }}>
                      <Loader2 size={11} className="spin" />
                    </div>
                  )}
                </>
              ) : (
                <LocalTreeNode
                  path="/"
                  name="/"
                  depth={0}
                  cwd={cwd ?? ""}
                  expanded={treeExpanded}
                  children={treeChildren}
                  showHidden={view.showHidden}
                  onToggle={treeToggle}
                  onOpen={(p) => void load(p)}
                  icon={<HardDrive size={14} className="fx-tree-ico root" />}
                />
              )}
            </div>
          </nav>
        )}
        <div
          ref={listRef}
          className={`fx-content fx-view-${view.mode} ${dropOver ? "drop" : ""}`}
          onDragOver={(e) => {
            if (!canDrop(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setDropOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropOver(false);
          }}
          onDrop={(e) => {
            setDropOver(false);
            if (!canDrop(e)) return;
            e.preventDefault();
            const raw = e.dataTransfer.getData(REMOTE_DRAG);
            if (raw && cwd) onDownloadDrop(JSON.parse(raw) as LocalDragItem[], cwd);
          }}
          onMouseDown={(e) => {
            focusList();
            if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("fx-grid")) setSelected(new Set());
          }}
          onContextMenu={(e) => openMenu(e, [
            ...fileViewMenu(t, view, setView, sort, setSort),
            { label: t("sftp.refresh"), shortcut: "F5", icon: <RefreshCw size={13} />, onClick: refresh },
          ])}
        >
          <FileEntries
            view={view}
            entries={visible}
            selected={selected}
            sort={sort}
            setSort={setSort}
            entryProps={(entry) => ({
              draggable: Boolean(cwd),
              onDragStart: (e) => dragStart(e, entry),
              onClick: (e) => click(e, entry),
              onDoubleClick: () => openEntry(entry),
            })}
          >
            {cwd !== null && !loading && !visible.length && (
              <div className="fx-empty">{filter ? t("sftp.noMatch") : t("explorer.emptyFolder")}</div>
            )}
          </FileEntries>
        </div>
      </div>

      <div className="fx-status">
        <span>{t("sftp.count", { count: visible.length })}</span>
        {chosen.length > 0 && <span>{t("sftp.selectedCount", { count: chosen.length })}</span>}
        {selBytes > 0 && <span>{fmtSize(selBytes)}</span>}
      </div>
    </div>
  );
};
