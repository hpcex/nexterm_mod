import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { downloadDir as systemDownloadDir } from "@tauri-apps/api/path";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  FilePlus,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Columns2,
  PanelRight,
  Link2,
  Loader2,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Settings2,
  Square,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { backend, type SftpEditInfo, type TransferInfo, type TransferRequest } from "../services/backend";
import type { SftpBookmark, SftpSettings } from "../types/domain";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import type { ConfirmAnswer, ConfirmRequest } from "./ConfirmDialog";
import type { PreviewRequest } from "./FilePreview";
import { PermissionEditor, ROW_DRAG, TransferRow, collectDrop, isFileDrag, joinLocal, localName, type DropItem } from "./SftpPanel";
import { browserCaps } from "../utils/filesSession";
import { LOCAL_DRAG, LocalFilePane, REMOTE_DRAG, localParent, type LocalDragItem } from "./LocalFilePane";
import { FileEntries, FileSearch, FileViewSwitch, entryType, fileViewMenu, useFileCursor, type ColKey, type FileSort, type FileView } from "./FileEntries";
import {
  baseName,
  crumbs,
  fmtSize,
  fmtTime,
  isDirLike,
  joinRemote,
  modeOctal,
  parentOf,
  parseOctal,
  previewKind,
  resolveTyped,
  sortEntries,
  validName,
  type RemoteEntry,
} from "../utils/sftpPaths";
import { addBookmark, bookmarksFor, expandHome, findBookmark, parseRecent, pushRecent, removeBookmark, tildePath, type RecentMap } from "../utils/sftpBookmarks";
import { FolderTree } from "./FolderTree";
import { DetailsPane } from "./DetailsPane";
import { SftpSyncButton, SyncLocalDirectory } from "./SftpSync";
import "../styles/explorer.css";

/** Recent folders of every server (shared with the SSH file panel, this machine only). */
const RECENT_KEY = "nexterm.sftp.recent";
/** View options of the explorer (this machine only). */
const VIEW_KEY = "nexterm.explorer.view";

interface ViewPrefs extends FileView {
  navOpen: boolean;
  queueOpen: boolean;
  /** Width of the navigation pane (px). */
  navWidth: number;
  /** The details pane on the right (facts and a preview of the selection). */
  detailsOpen: boolean;
  dualDetailsOpen?: boolean;
  detailsWidth: number;
  /** Collapsed sections of the navigation pane. */
  navFolded: { bookmarks?: boolean; recent?: boolean };
  /** Column widths of the details view (px). */
  cols: Record<ColKey, number>;
}
const DEFAULT_COLS: Record<ColKey, number> = { name: 320, mtime: 150, kind: 110, size: 90, perm: 100, owner: 110 };
const DEFAULT_VIEW: ViewPrefs = { mode: "details", iconSize: "medium", navOpen: true, queueOpen: true, navWidth: 240, detailsOpen: true, detailsWidth: 300, navFolded: {}, cols: DEFAULT_COLS };

function loadView(): ViewPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null") as Partial<ViewPrefs> | null;
    return v ? { ...DEFAULT_VIEW, ...v, cols: { ...DEFAULT_COLS, ...(v.cols ?? {}) } } : DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

type Prompt =
  | { kind: "mkdir" | "touch"; value: string }
  | { kind: "move"; entries: RemoteEntry[]; value: string }
  | { kind: "symlink"; value: string; target: string };

export interface FileExplorerProps {
  /** The file pane's connection (`FileManager` instance id). */
  paneId: string;
  title: string;
  connected: boolean;
  /** Bookmarks / recent folders key (`filesHostKey`). */
  hostKey: string;
  /** Folder to open first ("" = the login folder). */
  start: string;
  settings: SftpSettings;
  onSettings: (patch: Partial<SftpSettings>) => void;
  ask: (req: ConfirmRequest) => Promise<ConfirmAnswer>;
  onToast: (text: string) => void;
  onPreview: (req: PreviewRequest) => void;
  /** Bumped when the pane reconnects: list again. */
  reloadKey: number;
  /** Extra buttons at the right end of the toolbar (open SSH terminal). */
  toolbarExtra?: React.ReactNode;
  /** This session can show this computer's folders beside the server's (SFTP / SCP). */
  dualPane?: boolean;
}

/**
 * The file manager pane (SFTP / SCP / FTP / WebDAV / S3): an Explorer-like window with
 * back / forward / up, an editable address bar, a folders side bar (bookmarks, recent),
 * details or icons view, and the transfer queue at the bottom. Uses the same `sftp_*`
 * commands and transfer queue as the SSH side panel (`SftpPanel`).
 */
export const FileExplorer: React.FC<FileExplorerProps> = (props) => {
  // The two browsers are siblings. Keep the local selection scoped to this
  // explorer even when several panes are open in the same window.
  const localDir = useRef("");
  return (
    <SyncLocalDirectory.Provider value={localDir}>
      <ExplorerContent {...props} />
    </SyncLocalDirectory.Provider>
  );
};

const ExplorerContent: React.FC<FileExplorerProps> = ({
  paneId,
  title,
  connected,
  hostKey,
  start,
  settings,
  onSettings,
  ask,
  onToast,
  onPreview,
  reloadKey,
  toolbarExtra,
  dualPane,
}) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();

  const [cwd, setCwd] = useState("");
  const [home, setHome] = useState("");
  const [entries, setEntries] = useState<RemoteEntry[]>([]);
  const [mode, setMode] = useState("sftp");
  const caps = browserCaps(mode);
  /** The folder being opened (shown while the server answers), null when idle. */
  const [loading, setLoading] = useState<string | null>(null);
  /** Only the latest listing counts: a slow answer to an earlier click is dropped. */
  const loadSeq = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [sort, setSort] = useState<FileSort>({ key: "name", desc: false });
  const [filter, setFilter] = useState("");
  const [address, setAddress] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [props, setProps] = useState<{ entries: RemoteEntry[]; mode: string } | null>(null);
  const [dropOver, setDropOver] = useState<string | null>(null);
  const [localWidth, setLocalWidth] = useState(() => {
    try {
      const n = Number(localStorage.getItem("nexterm.explorer.localWidth"));
      return Number.isFinite(n) && n >= 240 ? n : null;
    } catch {
      return null;
    }
  });
  const [dualOpen, setDualOpen] = useState(() => {
    try {
      return localStorage.getItem("nexterm.explorer.dualPane") === "1";
    } catch {
      return false;
    }
  });
  const toggleDual = () => {
    setDualOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem("nexterm.explorer.dualPane", next ? "1" : "0");
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  };
  const [downloadedDirs, setDownloadedDirs] = useState<string[]>([]);
  const [staging, setStaging] = useState<{ done: number; total: number } | null>(null);
  const [transfers, setTransfers] = useState<TransferInfo[]>([]);
  const [edits, setEdits] = useState<SftpEditInfo[]>([]);
  const [queueTab, setQueueTab] = useState<"transfers" | "edits">("transfers");
  const [applyAll, setApplyAll] = useState(false);
  const [view, setViewState] = useState<ViewPrefs>(loadView);
  const setView = (patch: Partial<ViewPrefs>) =>
    setViewState((v) => {
      const next = { ...v, ...patch };
      try {
        localStorage.setItem(VIEW_KEY, JSON.stringify(next));
      } catch {
        /* private mode: keep it for this session */
      }
      return next;
    });
  const split = Boolean(dualPane && dualOpen);
  const detailsOpen = split ? Boolean(view.dualDetailsOpen) : view.detailsOpen;
  const toggleDetails = () => setView(split ? { dualDetailsOpen: !detailsOpen } : { detailsOpen: !detailsOpen });
  const [recentMap, setRecentMap] = useState<RecentMap>(() => parseRecent(localStorage.getItem(RECENT_KEY)));
  // Back / forward like a browser: `back` ends with the folder before this one.
  const nav = useRef<{ back: string[]; forward: string[] }>({ back: [], forward: [] });
  /** Bumped when the folder tree should list again (refresh, new / moved / deleted folders). */
  const [treeVersion, setTreeVersion] = useState(0);
  const [, bumpNav] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const homeRef = useRef(home);
  homeRef.current = home;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const updateRecent = useCallback(
    (f: (m: RecentMap) => RecentMap) =>
      setRecentMap((m) => {
        const next = f(m);
        if (next !== m) localStorage.setItem(RECENT_KEY, JSON.stringify(next));
        return next;
      }),
    []
  );

  /** List `path`. `history`: "push" (a new folder), "none" (refresh, back / forward handle it). */
  const load = useCallback(
    async (path: string, opts: { keepSelection?: boolean; history?: "push" | "none"; home?: string; select?: string[] } = {}): Promise<boolean> => {
      const seq = ++loadSeq.current;
      setLoading(path);
      try {
        const listing = await backend.sftpList(paneId, path);
        if (seq !== loadSeq.current) return false;
        if ((opts.history ?? "push") === "push" && cwdRef.current && cwdRef.current !== listing.path) {
          nav.current = { back: [...nav.current.back.slice(-99), cwdRef.current], forward: [] };
        }
        setCwd(listing.path);
        setEntries(listing.entries);
        setMode(listing.mode);
        setError(null);
        if (opts.select) setSelected(new Set(opts.select));
        else if (!opts.keepSelection) setSelected(new Set());
        if (hostKey) updateRecent((m) => pushRecent(m, hostKey, listing.path, opts.home ?? homeRef.current));
        bumpNav((n) => n + 1);
        return true;
      } catch (e) {
        if (seq !== loadSeq.current) return false;
        setError(String(e));
        return false;
      } finally {
        if (seq === loadSeq.current) setLoading(null);
      }
    },
    [paneId, hostKey, updateRecent]
  );

  useEffect(() => {
    setEntries([]);
    setCwd("");
    setError(null);
    nav.current = { back: [], forward: [] };
    if (!connected) return;
    let gone = false;
    void (async () => {
      try {
        const h = await backend.sftpHome(paneId);
        if (gone) return;
        setHome(h);
        const first = start.trim() || h;
        if (!(await load(first, { history: "none", home: h })) && first !== h && !gone) await load(h, { history: "none", home: h });
      } catch (e) {
        if (!gone) setError(String(e));
      }
    })();
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, connected, reloadKey]);

  // Transfer queue and local edits (shared by all windows and panes).
  useEffect(() => {
    void backend.transferList().then(setTransfers);
    void backend.sftpEditList().then(setEdits);
    const un1 = backend.onTransferUpdate((info) =>
      setTransfers((list) => {
        const i = list.findIndex((x) => x.id === info.id);
        if (i < 0) return [...list, info];
        const next = [...list];
        next[i] = info;
        return next;
      })
    );
    const un2 = backend.onTransferRemoved((ids) => setTransfers((list) => list.filter((x) => !ids.includes(x.id))));
    const un3 = backend.onSftpEdit((info) =>
      setEdits((list) => (info.state === "stopped" ? list.filter((x) => x.id !== info.id) : list.some((x) => x.id === info.id) ? list.map((x) => (x.id === info.id ? info : x)) : [...list, info]))
    );
    return () => {
      void un1.then((f) => f());
      void un2.then((f) => f());
      void un3.then((f) => f());
    };
  }, []);

  // Refresh the destination pane once per batch of completed transfers.
  const doneSeen = useRef(new Set<string>());
  useEffect(() => {
    let again = false;
    const dirs = new Set<string>();
    for (const x of transfers) {
      if (x.state !== "done" || doneSeen.current.has(x.id)) continue;
      doneSeen.current.add(x.id);
      if (x.direction === "download" && x.localPath) dirs.add(localParent(x.localPath));
      if (x.direction === "upload" && x.instanceId === paneId && parentOf(x.remotePath) === cwdRef.current) again = true;
    }
    if (dirs.size) setDownloadedDirs([...dirs]);
    if (again) void load(cwdRef.current, { keepSelection: true, history: "none" });
  }, [transfers, paneId, load]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = entries.filter((e) => (settings.showHidden || !e.name.startsWith(".")) && (!q || e.name.toLowerCase().includes(q)));
    return sortEntries(list, sort.key, sort.desc);
  }, [entries, filter, settings.showHidden, sort]);
  const selectedEntries = visible.filter((e) => selected.has(e.path));

  const refresh = () => {
    setTreeVersion((v) => v + 1);
    void load(cwd, { keepSelection: true, history: "none" });
  };
  const fail = (e: unknown) => onToast(String(e));
  const focusList = () => rootRef.current?.focus();

  const goBack = () => {
    const prev = nav.current.back.pop();
    if (!prev) return;
    nav.current.forward.push(cwdRef.current);
    void load(prev, { history: "none" });
  };
  const goForward = () => {
    const next = nav.current.forward.pop();
    if (!next) return;
    nav.current.back.push(cwdRef.current);
    void load(next, { history: "none" });
  };
  const goUp = () => cwd !== "/" && void load(parentOf(cwd), { select: [cwd] });

  // ------------------------------------------------------------------- transfers

  const options = (cleanup?: string): TransferRequest["options"] => ({
    conflict: settingsRef.current.conflict,
    preserveTimes: settingsRef.current.preserveTimes,
    protocol: settingsRef.current.protocol,
    cleanup: cleanup ?? null,
  });

  const showQueue = (tab: "transfers" | "edits") => {
    setQueueTab(tab);
    if (!view.queueOpen) setView({ queueOpen: true });
  };

  const uploadPaths = async (paths: string[], dir = cwd) => {
    if (!paths.length) return;
    await backend.transferEnqueue(
      paths.map((p) => ({
        instanceId: paneId,
        direction: "upload",
        localPath: p,
        remotePath: joinRemote(dir, p.split(/[\\/]/).filter(Boolean).pop() ?? p),
        options: options(),
      }))
    );
    showQueue("transfers");
  };

  const downloadDir = async (pick: boolean): Promise<string | null> => {
    const fallback = settingsRef.current.downloadDir || (await systemDownloadDir().catch(() => ""));
    if (!pick && fallback) return fallback;
    const dir = await backend.pickDirectory(t("sftp.downloadTo"), fallback);
    if (dir && dir !== settingsRef.current.downloadDir) onSettings({ downloadDir: dir });
    return dir;
  };

  const download = async (list: RemoteEntry[], pick = false) => {
    if (!list.length) return;
    const dir = await downloadDir(pick);
    if (!dir) return;
    await backend.transferEnqueue(
      list.map((e) => ({
        instanceId: paneId,
        direction: "download",
        localPath: joinLocal(dir, localName(e.name)),
        remotePath: e.path,
        isDir: isDirLike(e),
        options: options(),
      }))
    );
    showQueue("transfers");
  };

  /** Rows dragged from the local pane (or its Upload button) go to the folder shown here. */
  const uploadFromLocal = (paths: string[], dir = cwd) => {
    if (!connected) return onToast(t("sftp.notConnected"));
    void uploadPaths(paths, dir).catch(fail);
  };

  /** Rows dragged from the server's list onto the local pane. */
  const downloadInto = (items: LocalDragItem[], dir: string) => {
    void backend
      .transferEnqueue(
        items.map((e) => ({
          instanceId: paneId,
          direction: "download" as const,
          localPath: joinLocal(dir, localName(e.name)),
          remotePath: e.path,
          isDir: e.isDir,
          options: options(),
        }))
      )
      .then(() => showQueue("transfers"))
      .catch(fail);
  };

  const uploadFiles = async () => uploadPaths(await backend.pickFiles(t("sftp.uploadFiles")));
  const uploadFolders = async () => uploadPaths(await backend.pickDirectories(t("sftp.uploadFolders")));

  /** Files dropped from Explorer: copied to a staging folder (the webview has no paths), then queued. */
  const uploadDropped = async (dt: DataTransfer, dir: string) => {
    let items: DropItem[];
    try {
      items = await collectDrop(dt);
    } catch (e) {
      return fail(e);
    }
    if (!items.length) return;
    const total = items.reduce((n, x) => n + x.bytes, 0);
    let done = 0;
    setStaging({ done, total });
    try {
      const requests: TransferRequest[] = [];
      for (const item of items) {
        const token = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
        let base = "";
        for (const f of item.files) {
          base = await backend.sftpStage(token, f.rel, f.file, (n) => {
            done += n;
            setStaging({ done, total });
          });
        }
        requests.push({ instanceId: paneId, direction: "upload", localPath: joinLocal(base, item.name), remotePath: joinRemote(dir, item.name), options: options(base) });
      }
      await backend.transferEnqueue(requests);
      showQueue("transfers");
    } catch (e) {
      fail(e);
    } finally {
      setStaging(null);
    }
  };

  // ------------------------------------------------------------------- actions

  const open = (e: RemoteEntry) => {
    if (isDirLike(e)) return void load(e.path);
    if (previewKind(e.name)) onPreview({ instanceId: paneId, sessionLabel: title, path: e.path, name: e.name, size: e.size });
    else void download([e]);
  };

  const editLocal = async (e: { path: string }) => {
    try {
      await backend.sftpEditStart(paneId, e.path, settingsRef.current.editor);
      showQueue("edits");
    } catch (err) {
      fail(err);
    }
  };

  const remove = async (list: RemoteEntry[]) => {
    if (!list.length) return;
    const dirs = list.filter((e) => e.kind === "dir").length;
    const a = await ask({
      title: t("sftp.deleteTitle"),
      message: list.length === 1 ? t("sftp.deleteOne", { name: list[0].name }) : t("sftp.deleteMany", { count: list.length }),
      detail: dirs ? t("sftp.deleteDirsNote") : undefined,
      okLabel: t("sftp.delete"),
      danger: true,
    });
    if (!a.ok) return;
    try {
      await backend.sftpRemove(paneId, list.map((e) => e.path));
      if (dirs) setTreeVersion((v) => v + 1);
    } catch (e) {
      fail(e);
    }
    refresh();
  };

  /** S3 moves copy every object: confirm folders first. */
  const confirmCopyMove = async (paths: string[]) => {
    if (!caps.renameCopies || !paths.some((p) => entries.some((e) => e.path === p && isDirLike(e)))) return true;
    const a = await ask({ title: t("sftp.moveTo"), message: t("files.s3MoveNote"), okLabel: t("confirm.ok") });
    return a.ok;
  };

  const moveInto = async (paths: string[], dir: string) => {
    if (!(await confirmCopyMove(paths))) return;
    setTreeVersion((v) => v + 1);
    for (const p of paths) {
      if (p === dir || dir.startsWith(`${p}/`) || parentOf(p) === dir) continue;
      try {
        await backend.sftpRename(paneId, p, joinRemote(dir, baseName(p)));
      } catch (e) {
        fail(e);
        break;
      }
    }
    refresh();
  };

  /** Rename in place (F2 / slow second click), like Explorer. */
  const startRename = (e: RemoteEntry) => setRenaming({ path: e.path, value: e.name });
  const commitRename = async () => {
    const r = renaming;
    if (!r) return;
    const entry = entries.find((x) => x.path === r.path);
    const name = r.value.trim();
    setRenaming(null);
    focusList();
    if (!entry || name === entry.name) return;
    if (!validName(name)) return onToast(t("sftp.badName"));
    try {
      if (!(await confirmCopyMove([entry.path]))) return;
      const to = joinRemote(cwd, name);
      await backend.sftpRename(paneId, entry.path, to);
      if (isDirLike(entry)) setTreeVersion((v) => v + 1);
      await load(cwd, { history: "none", select: [to] });
    } catch (e) {
      fail(e);
    }
  };

  const submitPrompt = async () => {
    if (!prompt) return;
    const p = prompt;
    try {
      if (p.kind === "mkdir" || p.kind === "touch") {
        if (!validName(p.value)) return onToast(t("sftp.badName"));
        const path = joinRemote(cwd, p.value.trim());
        await (p.kind === "mkdir" ? backend.sftpMkdir(paneId, path) : backend.sftpTouch(paneId, path));
        setPrompt(null);
        if (p.kind === "mkdir") setTreeVersion((v) => v + 1);
        await load(cwd, { history: "none", select: [path] });
      } else if (p.kind === "move") {
        const dir = resolveTyped(p.value, cwd, home);
        setPrompt(null);
        await moveInto(p.entries.map((e) => e.path), dir);
      } else if (p.kind === "symlink") {
        if (!validName(p.value) || !p.target.trim()) return onToast(t("sftp.badName"));
        await backend.sftpSymlink(paneId, joinRemote(cwd, p.value.trim()), p.target.trim());
        setPrompt(null);
        refresh();
      }
    } catch (e) {
      fail(e);
    }
    focusList();
  };

  const openProps = (list: RemoteEntry[]) => list.length && setProps({ entries: list, mode: list[0].mode != null ? modeOctal(list[0].mode) : "" });
  const saveProps = async () => {
    if (!props) return;
    const m = parseOctal(props.mode);
    if (m == null) return onToast(t("sftp.badMode"));
    try {
      await backend.sftpChmod(paneId, props.entries.map((e) => e.path), m);
      setProps(null);
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  const copyText = (text: string) => void backend.writeClipboard(text).then(() => onToast(t("sftp.copied")));

  // ------------------------------------------------------------------- bookmarks

  const shownBookmarks = useMemo(() => bookmarksFor(settings.bookmarks, hostKey).all, [settings.bookmarks, hostKey]);
  const recent = recentMap[hostKey] ?? [];
  const bookmarkOf = (abs: string) => findBookmark(settingsRef.current.bookmarks, hostKey, abs, home);
  const saveBookmarks = (next: SftpBookmark[]) => onSettings({ bookmarks: next });
  const addBm = (abs: string, host: string) => {
    const cur = settingsRef.current.bookmarks;
    const next = addBookmark(cur, { abs, home, host, hostKey });
    if (next === cur) return;
    settingsRef.current = { ...settingsRef.current, bookmarks: next };
    saveBookmarks(next);
    onToast(t("sftp.bm.added", { path: tildePath(abs, home) }));
  };
  const toggleBookmark = (abs = cwd) => {
    if (!abs || !hostKey) return;
    const b = bookmarkOf(abs);
    if (b) {
      saveBookmarks(removeBookmark(settingsRef.current.bookmarks, b.id));
      onToast(t("sftp.bm.removed", { path: tildePath(abs, home) }));
    } else addBm(abs, hostKey);
  };
  const cwdBookmarked = Boolean(cwd && hostKey && findBookmark(settings.bookmarks, hostKey, cwd, home));

  // ------------------------------------------------------------------- selection / keys

  const clickEntry = (e: React.MouseEvent, entry: RemoteEntry) => {
    const path = entry.path;
    if (e.shiftKey && visible.some((x) => x.path === anchor.current)) {
      const a = visible.findIndex((x) => x.path === anchor.current);
      const b = visible.findIndex((x) => x.path === path);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const range = visible.slice(lo, hi + 1).map((x) => x.path);
      setSelected(new Set(e.ctrlKey ? [...selected, ...range] : range));
      return;
    }
    // A second click on the only selected item renames it (like Explorer).
    if (!e.ctrlKey && !e.metaKey && selected.size === 1 && selected.has(path) && e.detail === 1) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => {
        controller.abort();
        startRename(entry);
      }, 500);
      const cancel = () => {
        window.clearTimeout(timer);
        controller.abort();
      };
      for (const event of ["dragstart", "dblclick", "mousedown"]) {
        window.addEventListener(event, cancel, { signal: controller.signal, capture: true });
      }
      return;
    }
    anchor.current = path;
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      setSelected(next);
    } else setSelected(new Set([path]));
  };

  const cursorKey = useFileCursor(listRef, anchor, view, visible, setSelected);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input") || (e.key === "Enter" && (e.target as HTMLElement).closest("button"))) return;
    const one = selectedEntries.length === 1 ? selectedEntries[0] : null;
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key === "Enter" && one) open(one);
    else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) goUp();
    else if (e.altKey && e.key === "ArrowLeft") goBack();
    else if (e.altKey && e.key === "ArrowRight") goForward();
    else if (e.altKey && e.key.toLowerCase() === "p") toggleDetails();
    else if (e.key === "Delete") void remove(selectedEntries);
    else if (e.key === "F2" && one) startRename(one);
    else if (e.key === "F5" || (ctrl && e.key.toLowerCase() === "r")) refresh();
    else if (ctrl && e.key.toLowerCase() === "d") toggleBookmark();
    else if (ctrl && e.key.toLowerCase() === "l") setAddress(cwd);
    else if (ctrl && e.shiftKey && e.key.toLowerCase() === "n") setPrompt({ kind: "mkdir", value: "" });
    else if (ctrl && e.key.toLowerCase() === "f") rootRef.current?.querySelector<HTMLInputElement>(".fx-search input")?.focus();
    else if (!cursorKey(e)) return;
    e.preventDefault();
  };

  // ------------------------------------------------------------------- menus

  const bookmarkMenuItem = (abs: string): MenuItem | null => {
    if (!hostKey || !abs) return null;
    if (bookmarkOf(abs)) return { label: t("sftp.bm.unbookmark"), icon: <Star size={13} fill="currentColor" />, onClick: () => toggleBookmark(abs) };
    return {
      label: t("sftp.bm.add"),
      icon: <Star size={13} />,
      children: [
        { label: t("sftp.bm.addOwn"), onClick: () => addBm(abs, hostKey) },
        { label: t("sftp.bm.addGlobal"), onClick: () => addBm(abs, "") },
      ],
    };
  };

  const entryMenu = (ev: React.MouseEvent, entry: RemoteEntry | null) => {
    ev.preventDefault();
    ev.stopPropagation();
    let list = selectedEntries;
    if (entry && !selected.has(entry.path)) {
      setSelected(new Set([entry.path]));
      anchor.current = entry.path;
      list = [entry];
    }
    if (!entry) list = [];
    const one = list.length === 1 ? list[0] : null;
    const items: (MenuItem | false | null)[] = [];
    if (one) {
      items.push(
        { label: isDirLike(one) ? t("sftp.open") : t("sftp.preview.open"), icon: isDirLike(one) ? <FolderOpen size={13} /> : <Eye size={13} />, onClick: () => open(one) },
        !isDirLike(one) && caps.editLocal && { label: t("sftp.editLocal"), icon: <PencilLine size={13} />, onClick: () => void editLocal(one) },
        isDirLike(one) && bookmarkMenuItem(one.path),
        { type: "separator" }
      );
    }
    if (list.length) {
      items.push(
        { label: t("sftp.download"), icon: <Download size={13} />, onClick: () => void download(list) },
        { label: t("sftp.downloadTo"), icon: <FolderInput size={13} />, onClick: () => void download(list, true) },
        { type: "separator" },
        one && { label: t("sftp.rename"), shortcut: "F2", onClick: () => startRename(one) },
        { label: t("sftp.moveTo"), onClick: () => setPrompt({ kind: "move", entries: list, value: cwd }) },
        { label: t("sftp.copyPath"), icon: <Copy size={13} />, onClick: () => copyText(list.map((e) => e.path).join("\n")) },
        { label: t("sftp.delete"), icon: <Trash2 size={13} />, danger: true, shortcut: "Del", onClick: () => void remove(list) },
        { type: "separator" },
        { label: t("sftp.properties"), onClick: () => openProps(list) }
      );
    } else {
      items.push(
        ...fileViewMenu(t, view, setView, sort, setSort),
        { label: t("sftp.refresh"), shortcut: "F5", icon: <RefreshCw size={13} />, onClick: refresh },
        { type: "separator" },
        { label: t("sftp.newFolder"), icon: <FolderPlus size={13} />, shortcut: "Ctrl+Shift+N", onClick: () => setPrompt({ kind: "mkdir", value: "" }) },
        { label: t("sftp.newFile"), icon: <FilePlus size={13} />, onClick: () => setPrompt({ kind: "touch", value: "" }) },
        caps.symlink && { label: t("sftp.newSymlink"), icon: <Link2 size={13} />, onClick: () => setPrompt({ kind: "symlink", value: "", target: "" }) },
        { type: "separator" },
        { label: t("sftp.uploadFiles"), icon: <Upload size={13} />, onClick: () => void uploadFiles() },
        { label: t("sftp.uploadFolders"), icon: <FolderUp size={13} />, onClick: () => void uploadFolders() },
        { type: "separator" },
        bookmarkMenuItem(cwd),
        { label: t("sftp.copyPath"), icon: <Copy size={13} />, onClick: () => copyText(cwd) }
      );
    }
    openMenu(ev, items.filter((x): x is MenuItem => Boolean(x)));
  };

  const optionsMenu = (ev: React.MouseEvent) => {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const conflict = (v: SftpSettings["conflict"]) => ({ label: t(`sftp.conflict.${v}`), checked: settings.conflict === v, onClick: () => onSettings({ conflict: v }) });
    openMenu({ clientX: r.right - 220, clientY: r.bottom + 4 }, [
      { label: t("sftp.showHidden"), checked: settings.showHidden, onClick: () => onSettings({ showHidden: !settings.showHidden }) },
      { label: t("explorer.navPane"), checked: view.navOpen, onClick: () => setView({ navOpen: !view.navOpen }) },
      { label: t("explorer.queuePane"), checked: view.queueOpen, onClick: () => setView({ queueOpen: !view.queueOpen }) },
      { label: t("explorer.detailsPane"), checked: detailsOpen, onClick: toggleDetails },
      { type: "separator" },
      { label: t("sftp.preserveTimes"), checked: settings.preserveTimes, onClick: () => onSettings({ preserveTimes: !settings.preserveTimes }) },
      { label: t("sftp.conflictTitle"), children: [conflict("ask"), conflict("overwrite"), conflict("newer"), conflict("rename"), conflict("skip")] },
      {
        label: t("sftp.concurrency"),
        children: [1, 2, 3, 4, 6, 8].map((n) => ({ label: String(n), checked: settings.concurrency === n, onClick: () => onSettings({ concurrency: n }) })),
      },
    ]);
  };

  // ------------------------------------------------------------------- drag and drop

  const dropProps = (dir: string) => ({
    onDragEnter: (e: React.DragEvent) => {
      if (!isFileDrag(e) && !e.dataTransfer.types.includes(ROW_DRAG) && !e.dataTransfer.types.includes(LOCAL_DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      setDropOver(dir);
    },
    onDragOver: (e: React.DragEvent) => {
      const local = e.dataTransfer.types.includes(LOCAL_DRAG);
      const files = isFileDrag(e) || local;
      if (!files && !e.dataTransfer.types.includes(ROW_DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = files ? "copy" : "move";
      if (dropOver !== dir) setDropOver(dir);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropOver(null);
      if (!connected) return onToast(t("sftp.notConnected"));
      const localRows = e.dataTransfer.getData(LOCAL_DRAG);
      if (localRows) return uploadFromLocal((JSON.parse(localRows) as LocalDragItem[]).map((x) => x.path), dir);
      const rows = e.dataTransfer.getData(ROW_DRAG);
      if (rows) return void moveInto(JSON.parse(rows) as string[], dir);
      if (isFileDrag(e)) void uploadDropped(e.dataTransfer, dir);
    },
  });

  // ------------------------------------------------------------------- render

  const active = transfers.filter((x) => !["done", "error", "cancelled"].includes(x.state)).length;
  const finished = transfers.length - active;
  const shownTransfers = [...transfers].reverse();
  const totalSpeed = transfers.reduce((n, x) => n + (x.state === "running" ? x.speed : 0), 0);
  const selBytes = selectedEntries.filter((x) => !isDirLike(x)).reduce((n, x) => n + x.size, 0);
  const cols = view.cols;
  const unix = caps.unixMeta;

  const dragStart = (ev: React.DragEvent, e: RemoteEntry) => {
    const paths = selected.has(e.path) ? selectedEntries.map((x) => x.path) : [e.path];
    ev.dataTransfer.setData(ROW_DRAG, JSON.stringify(paths));
    const items: LocalDragItem[] = (selected.has(e.path) ? selectedEntries : [e]).map((x) => ({ name: x.name, path: x.path, isDir: isDirLike(x) }));
    ev.dataTransfer.setData(REMOTE_DRAG, JSON.stringify(items));
    ev.dataTransfer.effectAllowed = "copyMove";
  };

  /** Drag a column's right edge to resize it. */
  const resizeCol = (key: ColKey) => (ev: React.MouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    const x0 = ev.clientX;
    const w0 = ev.currentTarget.parentElement?.getBoundingClientRect().width ?? cols[key];
    const move = (e: MouseEvent) => setViewState((v) => ({ ...v, cols: { ...v.cols, [key]: Math.max(60, w0 + e.clientX - x0) } }));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setViewState((v) => {
        try {
          localStorage.setItem(VIEW_KEY, JSON.stringify(v));
        } catch {
          /* ignore */
        }
        return v;
      });
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  /** Drag a side pane's edge: the navigation pane grows to the right, the details pane to the left. */
  const resizePane = (which: "navWidth" | "detailsWidth") => (ev: React.MouseEvent) => {
    ev.preventDefault();
    const x0 = ev.clientX;
    const edge = ev.currentTarget;
    const pane = which === "navWidth" ? edge.previousElementSibling : edge.nextElementSibling;
    const w0 = pane?.getBoundingClientRect().width ?? view[which];
    const sign = which === "navWidth" ? 1 : -1;
    const [min, max] = which === "navWidth" ? [150, 520] : [220, 720];
    const move = (e: MouseEvent) => setViewState((v) => ({ ...v, [which]: Math.max(min, Math.min(max, w0 + sign * (e.clientX - x0))) }));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setViewState((v) => {
        try {
          localStorage.setItem(VIEW_KEY, JSON.stringify(v));
        } catch {
          /* ignore */
        }
        return v;
      });
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const folderMenu = (e: React.MouseEvent, abs: string) => {
    e.preventDefault();
    e.stopPropagation();
    const items: (MenuItem | null)[] = [
      { label: t("sftp.open"), icon: <FolderOpen size={13} />, onClick: () => void load(abs) },
      { label: t("sftp.copyPath"), icon: <Copy size={13} />, onClick: () => copyText(abs) },
      bookmarkMenuItem(abs),
    ];
    openMenu(e, items.filter((x): x is MenuItem => Boolean(x)));
  };
  const foldSection = (key: "bookmarks" | "recent") => setView({ navFolded: { ...view.navFolded, [key]: !view.navFolded[key] } });
  const currentListing = useMemo(() => (cwd ? { path: cwd, entries } : null), [cwd, entries]);

  const renameInput = (e: RemoteEntry) =>
    renaming?.path === e.path ? (
      <input
        className="fx-rename"
        autoFocus
        value={renaming.value}
        onMouseDown={(ev) => ev.stopPropagation()}
        onDoubleClick={(ev) => ev.stopPropagation()}
        onFocus={(ev) => {
          const dot = isDirLike(e) ? -1 : renaming.value.lastIndexOf(".");
          ev.target.setSelectionRange(0, dot > 0 ? dot : renaming.value.length);
        }}
        onChange={(ev) => setRenaming({ ...renaming, value: ev.target.value })}
        onBlur={() => void commitRename()}
        onKeyDown={(ev) => {
          ev.stopPropagation();
          if (ev.key === "Enter") void commitRename();
          else if (ev.key === "Escape") {
            setRenaming(null);
            focusList();
          }
        }}
      />
    ) : null;

  const empty = !error && !loading && visible.length === 0;
  // A short listing does not flash the overlay; a slow one shows it after 150 ms.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) return setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), 150);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const explorer = (
    <div className="fx fx-remote" ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="fx-toolbar">
        <div className="fx-nav-btns">
          <button type="button" className="fx-btn" title={`${t("sftp.back")} (Alt+←)`} disabled={!nav.current.back.length} onClick={goBack}>
            <ArrowLeft size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("explorer.forward")} (Alt+→)`} disabled={!nav.current.forward.length} onClick={goForward}>
            <ArrowRight size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("sftp.up")} (Alt+↑)`} disabled={!cwd || cwd === "/"} onClick={goUp}>
            <ArrowUp size={16} />
          </button>
          <button type="button" className="fx-btn" title={`${t("sftp.refresh")} (F5)`} onClick={refresh} disabled={!connected}>
            <RefreshCw size={15} className={loading ? "spin" : ""} />
          </button>
        </div>

        <div className={`fx-address ${address !== null ? "editing" : ""}`} onClick={() => address === null && setAddress(cwd)} title={t("sftp.editPath")}>
          <span className="fx-address-icon">
            <Folder size={14} />
          </span>
          {address !== null ? (
            <input
              className="fx-address-input mono"
              autoFocus
              spellCheck={false}
              value={address}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setAddress(e.target.value)}
              onBlur={() => setAddress(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void load(resolveTyped(address, cwd, home));
                  setAddress(null);
                  focusList();
                } else if (e.key === "Escape") {
                  setAddress(null);
                  focusList();
                }
              }}
            />
          ) : (
            <div className="fx-crumbs">
              {crumbs(loading?.startsWith("/") ? loading : cwd).map((c, i) => (
                <React.Fragment key={c.path}>
                  {i > 0 && <ChevronRight size={12} className="fx-crumb-sep" />}
                  <button
                    type="button"
                    className={`fx-crumb ${dropOver === c.path ? "drop" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void load(c.path);
                    }}
                    {...dropProps(c.path)}
                  >
                    {i === 0 ? title : c.name}
                  </button>
                </React.Fragment>
              ))}
            </div>
          )}
          {hostKey && cwd && address === null && (
            <button
              type="button"
              className={`fx-star ${cwdBookmarked ? "on" : ""}`}
              title={cwdBookmarked ? t("sftp.bm.unbookmarkKey") : t("sftp.bm.bookmarkKey")}
              onClick={(e) => {
                e.stopPropagation();
                toggleBookmark();
              }}
            >
              <Star size={14} fill={cwdBookmarked ? "currentColor" : "none"} />
            </button>
          )}
        </div>

        <FileSearch value={filter} onChange={setFilter} focusList={focusList} />
      </div>

      <div className={`fx-progress ${loading ? "on" : ""}`} />

      <div className="fx-commands">
        <button type="button" className="fx-cmd fx-labeled" title={t("sftp.newFolder")} onClick={() => setPrompt({ kind: "mkdir", value: "" })} disabled={!connected}>
          <FolderPlus size={15} /> <span>{t("sftp.newFolder")}</span>
        </button>
        <button type="button" className="fx-cmd fx-transfer fx-labeled" title={t("explorer.upload")} onClick={() => void uploadFiles()} disabled={!connected}>
          <Upload size={15} /> <span>{t("explorer.upload")}</span>
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon fx-secondary" title={t("sftp.uploadFolders")} onClick={() => void uploadFolders()} disabled={!connected}>
          <FolderUp size={15} />
        </button>
        <span className="fx-cmd-sep" />
        <button type="button" className="fx-cmd fx-transfer fx-labeled" title={t("sftp.download")} disabled={!selectedEntries.length} onClick={() => void download(selectedEntries)}>
          <Download size={15} /> <span>{t("sftp.download")}</span>
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon fx-file-action" title={t("sftp.rename")} disabled={selectedEntries.length !== 1} onClick={() => selectedEntries[0] && startRename(selectedEntries[0])}>
          <PencilLine size={15} />
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon fx-file-action" title={t("sftp.copyPath")} disabled={!selectedEntries.length} onClick={() => copyText(selectedEntries.map((e) => e.path).join("\n"))}>
          <Copy size={15} />
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon fx-file-action danger" title={t("sftp.delete")} disabled={!selectedEntries.length} onClick={() => void remove(selectedEntries)}>
          <Trash2 size={15} />
        </button>
        <span className="fx-spacer" />
        <button type="button" className={`fx-cmd fx-cmd-icon fx-secondary ${settings.showHidden ? "active" : ""}`} title={t("sftp.showHidden")} onClick={() => onSettings({ showHidden: !settings.showHidden })}>
          {settings.showHidden ? <Eye size={15} /> : <EyeOff size={15} />}
        </button>
        <FileViewSwitch view={view} onChange={setView} />
        {dualPane && (
          <button
            type="button"
            className={`fx-cmd fx-cmd-icon ${dualOpen ? "active" : ""}`}
            aria-pressed={dualOpen}
            aria-label={t("explorer.dualPane")}
            title={t("explorer.dualPane")}
            onClick={toggleDual}
          >
            <Columns2 size={15} />
          </button>
        )}
        <button
          type="button"
          className={`fx-cmd fx-cmd-icon ${detailsOpen ? "active" : ""}`}
          aria-pressed={detailsOpen}
          title={`${t("explorer.detailsPane")} (Alt+P)`}
          onClick={toggleDetails}
        >
          <PanelRight size={15} />
        </button>
        <button type="button" className="fx-cmd fx-cmd-icon" title={t("sftp.options")} onClick={optionsMenu}>
          <Settings2 size={15} />
        </button>
        {connected && (
          <SftpSyncButton
            key={`${paneId}:${reloadKey}`}
            paneId={paneId}
            title={title}
            cwd={cwd}
            protocol={mode}
            localDir={settings.downloadDir}
            transfers={transfers}
            onQueued={() => showQueue("transfers")}
          />
        )}
        {toolbarExtra}
      </div>

      <div className="fx-main">
        {view.navOpen && (
          <nav className="fx-navpane" style={{ width: split && view.navWidth === DEFAULT_VIEW.navWidth ? undefined : view.navWidth }}>
            <button type="button" className="fx-nav-title" onClick={() => foldSection("bookmarks")}>
              <ChevronRight size={11} className={view.navFolded.bookmarks ? "" : "open"} />
              {t("explorer.bookmarks")}
            </button>
            {!view.navFolded.bookmarks && (
              <div className="fx-nav-group">
                {shownBookmarks.length === 0 && <div className="fx-nav-empty">{t("explorer.noBookmarks")}</div>}
                {shownBookmarks.map((b) => {
                  const abs = expandHome(b.path, home);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`fx-nav-item ${cwd === abs ? "current" : ""} ${dropOver === abs ? "drop" : ""}`}
                      title={abs}
                      onClick={() => void load(abs)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        openMenu(e, [
                          { label: t("sftp.open"), icon: <FolderOpen size={13} />, onClick: () => void load(abs) },
                          { label: t("sftp.copyPath"), icon: <Copy size={13} />, onClick: () => copyText(abs) },
                          { label: t("sftp.bm.remove"), icon: <Trash2 size={13} />, onClick: () => saveBookmarks(removeBookmark(settingsRef.current.bookmarks, b.id)) },
                        ]);
                      }}
                      {...dropProps(abs)}
                    >
                      <Star size={13} className={`fx-nav-ico star ${b.host ? "" : "global"}`} fill="currentColor" />
                      <span>{b.label || baseName(abs) || abs}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {recent.length > 0 && (
              <>
                <button type="button" className="fx-nav-title" onClick={() => foldSection("recent")}>
                  <ChevronRight size={11} className={view.navFolded.recent ? "" : "open"} />
                  {t("sftp.bm.recentTitle")}
                </button>
                {!view.navFolded.recent && (
                  <div className="fx-nav-group">
                    {recent.slice(0, 8).map((dir) => (
                      <button key={dir} type="button" className={`fx-nav-item ${cwd === dir ? "current" : ""}`} title={dir} onClick={() => void load(dir)}>
                        <Clock size={13} className="fx-nav-ico recent" />
                        <span>{tildePath(dir, home)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
            <div className="fx-nav-title static">{t("explorer.folders")}</div>
            <FolderTree
              paneId={paneId}
              rootLabel={title}
              cwd={cwd}
              home={home}
              showHidden={settings.showHidden}
              current={currentListing}
              version={treeVersion}
              onOpen={(p) => void load(p)}
              dropProps={dropProps}
              dropOver={dropOver}
              onContextMenu={folderMenu}
            />
          </nav>
        )}
        {view.navOpen && <div className="fx-splitter" onMouseDown={resizePane("navWidth")} onDoubleClick={() => setView({ navWidth: DEFAULT_VIEW.navWidth })} />}

        <div
          ref={listRef}
          className={`fx-content fx-view-${view.mode} ${dropOver === cwd ? "drop" : ""} ${slow && loading ? "busy" : ""}`}
          onContextMenu={(e) => entryMenu(e, null)}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("fx-grid")) setSelected(new Set());
            focusList();
          }}
          {...dropProps(cwd)}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropOver(null);
          }}
        >
          <FileEntries
            entries={visible}
            view={view}
            sort={sort}
            setSort={setSort}
            selected={selected}
            columns={{ widths: cols, unix, split, fitName: split && cols.name === DEFAULT_COLS.name, resize: resizeCol }}
            dropOver={dropOver}
            rename={renameInput}
            entryProps={(e) => ({
              onMouseDown: (ev) => {
                if (ev.button !== 0) return;
                // Defer collapsing a multi-selection until click, so a drag keeps every selected item.
                if (selected.size > 1 && selected.has(e.path) && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) return;
                clickEntry(ev, e);
              },
              onClick: (ev) => {
                if (selected.size > 1 && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
                  anchor.current = e.path;
                  setSelected(new Set([e.path]));
                }
              },
              onDoubleClick: () => open(e),
              onContextMenu: (ev) => entryMenu(ev, e),
              draggable: !renaming,
              onDragStart: (ev) => dragStart(ev, e),
              ...(isDirLike(e) ? dropProps(e.path) : {}),
            })}
          >
            {slow && loading && (
              <div className="fx-loading" role="status">
                <Loader2 size={18} className="spin" />
                <span>{t("explorer.opening", { path: loading })}</span>
              </div>
            )}
            {error && <div className="fx-error">{error}</div>}
            {empty && <div className="fx-empty">{filter ? t("sftp.noMatch") : t("explorer.emptyFolder")}</div>}
          </FileEntries>
        </div>
        {detailsOpen && (
          <>
            <div className="fx-splitter right" onMouseDown={resizePane("detailsWidth")} onDoubleClick={() => setView({ detailsWidth: DEFAULT_VIEW.detailsWidth })} />
            <div className="fx-details-wrap" style={{ width: view.detailsWidth }}>
              <DetailsPane
                paneId={paneId}
                entries={selectedEntries}
                folder={cwd ? { path: cwd, count: visible.length } : null}
                unixMeta={unix}
                canEdit={caps.editLocal}
                onOpen={open}
                onDownload={(list) => void download(list)}
                onEdit={(e) => void editLocal(e)}
              />
            </div>
          </>
        )}
      </div>

      <div className="fx-status">
        <span>{t("sftp.count", { count: visible.length })}</span>
        {selectedEntries.length > 0 && <span>{t("sftp.selectedCount", { count: selectedEntries.length })}</span>}
        {selBytes > 0 && <span>{fmtSize(selBytes)}</span>}
        {staging && (
          <span className="fx-status-staging">
            {t("sftp.preparing")} {fmtSize(staging.done)} / {fmtSize(staging.total)}
          </span>
        )}
        <span className="fx-spacer" />
        {!view.queueOpen && (
          <button type="button" className="fx-status-btn" onClick={() => setView({ queueOpen: true })}>
            {t("sftp.transfers")}
            {active > 0 && <span className="sftp-badge">{active}</span>}
          </button>
        )}
        {!split && <span className="fx-status-hint">{t("sftp.dropHint")}</span>}
        <span className="sftp-proto" title={mode === "scp" ? t("sftp.scpModeHint") : undefined}>
          {mode === "webdav" ? "WebDAV" : mode.toUpperCase()}
        </span>
      </div>
    </div>
  );

  const startResize = (ev: React.MouseEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const splitter = ev.currentTarget;
    const width = splitter.parentElement!.clientWidth - splitter.offsetWidth;
    const start = splitter.previousElementSibling!.getBoundingClientRect().width;
    const x0 = ev.clientX;
    const min = Math.min(260, width / 2);
    let w = start;
    const move = (m: MouseEvent) => {
      w = Math.max(min, Math.min(start + m.clientX - x0, width - min));
      setLocalWidth(w);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      try {
        localStorage.setItem("nexterm.explorer.localWidth", String(Math.round(w)));
      } catch {
        /* storage unavailable */
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const resetSplit = () => {
    setLocalWidth(null);
    try {
      localStorage.removeItem("nexterm.explorer.localWidth");
    } catch {
      /* storage unavailable */
    }
  };

  return (
    <div className="fx-workspace">
      <div className="fx-browsers">
        {split && (
          <>
            <div className="fx-dual-local" style={{ width: localWidth ?? "calc(50% - 2px)" }}>
              <LocalFilePane
                fallbackDir={settings.downloadDir || ""}
                connected={connected}
                onUpload={uploadFromLocal}
                onDownloadDrop={downloadInto}
                downloadedDirs={downloadedDirs}
                onError={fail}
              />
            </div>
            <div className="fx-dual-split" title={t("explorer.resetSplit")} onMouseDown={startResize} onDoubleClick={resetSplit} />
          </>
        )}
        {explorer}
      </div>
      {view.queueOpen && (
        <div className="fx-queue">
          <div className="fx-queue-head">
            <button type="button" className={`fx-queue-tab ${queueTab === "transfers" ? "active" : ""}`} onClick={() => setQueueTab("transfers")}>
              {t("sftp.transfers")}
              {active > 0 && <span className="sftp-badge">{active}</span>}
            </button>
            <button type="button" className={`fx-queue-tab ${queueTab === "edits" ? "active" : ""}`} onClick={() => setQueueTab("edits")}>
              {t("sftp.edits")}
              {edits.length > 0 && <span className="sftp-badge">{edits.length}</span>}
            </button>
            {totalSpeed > 0 && <span className="muted fx-queue-speed">{fmtSize(totalSpeed)}/s</span>}
            <span className="fx-spacer" />
            {queueTab === "transfers" && finished > 0 && (
              <button type="button" className="icon-btn-xs" title={t("sftp.clearFinished")} onClick={() => void backend.transferRemove()}>
                <Trash2 size={12} />
              </button>
            )}
            <button type="button" className="icon-btn-xs" title={t("explorer.hideQueue")} onClick={() => setView({ queueOpen: false })}>
              <X size={12} />
            </button>
          </div>
          <div className="fx-queue-list">
            {queueTab === "transfers" ? (
              <>
                {shownTransfers.length === 0 && <div className="fx-empty small">{t("sftp.noTransfers")}</div>}
                {shownTransfers.map((x) => (
                  <TransferRow
                    key={x.id}
                    info={x}
                    applyAll={applyAll}
                    onApplyAll={setApplyAll}
                    onAction={(a) => void backend.transferAction(a, x.id)}
                    onAnswer={(a) => void backend.transferAnswer(x.id, a, applyAll)}
                    onRemove={() => void backend.transferRemove([x.id])}
                    onReveal={() => x.localPath && void backend.revealPath(x.localPath).catch(fail)}
                    onOpen={() => x.localPath && void backend.openLocalPath(x.localPath).then((shown) => shown && onToast(t("sftp.revealedRunnable"))).catch(fail)}
                  />
                ))}
              </>
            ) : (
              <>
                {edits.length === 0 && <div className="fx-empty small">{t("sftp.noEdits")}</div>}
                {edits.map((x) => (
                  <div key={x.id} className={`sftp-xfer ${x.state}`}>
                    <div className="sftp-xfer-line">
                      <PencilLine size={12} />
                      <span className="sftp-xfer-name" title={x.remotePath}>
                        {baseName(x.remotePath)}
                      </span>
                      <span className="sftp-xfer-state">{t(`sftp.editState.${x.state}`)}</span>
                      {x.state === "error" && (
                        <button type="button" className="icon-btn-xs" title={t("sftp.retry")} onClick={() => void backend.sftpEditRetry(x.id)}>
                          <RotateCcw size={11} />
                        </button>
                      )}
                      <button type="button" className="icon-btn-xs" title={t("sftp.reveal")} onClick={() => void backend.revealPath(x.localPath).catch(fail)}>
                        <FolderOpen size={11} />
                      </button>
                      <button type="button" className="icon-btn-xs" title={t("sftp.stopEdit")} onClick={() => void backend.sftpEditStop(x.id)}>
                        <Square size={10} />
                      </button>
                    </div>
                    <div className="sftp-xfer-sub muted">
                      {x.error ? <span className="warn">{x.error}</span> : x.uploads > 0 ? t("sftp.editUploaded", { count: x.uploads, time: fmtTime(Math.floor((x.lastUpload ?? 0) / 1000)) }) : t("sftp.editHint")}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      {prompt && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPrompt(null)}>
          <div className="modal-panel sftp-prompt">
            <div className="modal-header">
              <h3>{prompt.kind === "mkdir" ? t("sftp.newFolder") : prompt.kind === "touch" ? t("sftp.newFile") : prompt.kind === "move" ? t("sftp.moveTo") : t("sftp.newSymlink")}</h3>
            </div>
            <div className="modal-body">
              {prompt.kind === "move" && <p className="muted">{t("sftp.moveHint", { count: prompt.entries.length })}</p>}
              {prompt.kind === "symlink" && (
                <label className="field">
                  <span>{t("sftp.linkTarget")}</span>
                  <input className="text-input mono" value={prompt.target} placeholder="/path/to/target" onChange={(e) => setPrompt({ ...prompt, target: e.target.value })} />
                </label>
              )}
              <label className="field">
                {prompt.kind === "symlink" && <span>{t("sftp.linkName")}</span>}
                <input
                  className="text-input mono"
                  autoFocus
                  value={prompt.value}
                  onChange={(e) => setPrompt({ ...prompt, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitPrompt();
                    if (e.key === "Escape") setPrompt(null);
                  }}
                />
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn-ghost" onClick={() => setPrompt(null)}>
                {t("confirm.cancel")}
              </button>
              <button type="button" className="btn-primary" onClick={() => void submitPrompt()}>
                {t("confirm.ok")}
              </button>
            </div>
          </div>
        </div>
      )}

      {props && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setProps(null)}>
          <div className="modal-panel sftp-prompt">
            <div className="modal-header">
              <h3>{t("sftp.properties")}</h3>
            </div>
            <div className="modal-body">
              {props.entries.length === 1 ? (
                <div className="hostkey-facts">
                  <span>{t("sftp.colName")}</span>
                  <b>{props.entries[0].name}</b>
                  <span>{t("sftp.path")}</span>
                  <code>{props.entries[0].path}</code>
                  {props.entries[0].kind === "link" && (
                    <>
                      <span>{t("sftp.linkTarget")}</span>
                      <code>{props.entries[0].linkTarget}</code>
                    </>
                  )}
                  <span>{t("explorer.col.kind")}</span>
                  <b>{entryType(t, props.entries[0])}</b>
                  <span>{t("sftp.colSize")}</span>
                  <b>
                    {fmtSize(props.entries[0].size)} ({props.entries[0].size.toLocaleString()} B)
                  </b>
                  <span>{t("sftp.colTime")}</span>
                  <b>{fmtTime(props.entries[0].mtime)}</b>
                  {unix && (
                    <>
                      <span>{t("sftp.owner")}</span>
                      <b>
                        {props.entries[0].user ?? props.entries[0].uid ?? "?"}:{props.entries[0].group ?? props.entries[0].gid ?? "?"}
                      </b>
                    </>
                  )}
                </div>
              ) : (
                <p>{t("sftp.selectedCount", { count: props.entries.length })}</p>
              )}
              {caps.chmod && <PermissionEditor value={props.mode} onChange={(m) => setProps({ ...props, mode: m })} />}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn-ghost" onClick={() => setProps(null)}>
                {caps.chmod ? t("confirm.cancel") : t("explorer.close")}
              </button>
              {caps.chmod && (
                <button type="button" className="btn-primary" onClick={() => void saveProps()}>
                  {t("confirm.ok")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
