// API workbench pane (protocol "api", Issue #34): one OpenCollection collection with its
// requests, environments and responses. Left: the collection tree; right: tabs (request
// editors, environments, variables, cookies, collection / folder settings); top: environment and
// route. The engine is the Rust crate `nexterm-api`; commands are in `services/apiBackend.ts`.
// New requests open as unsaved tabs (kept on this computer, `utils/apiUx.ts`) and reach the
// collection only when saved. The pane handles shortcuts for requests and their tabs.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Cookie,
  Columns2,
  Download,
  FileQuestion,
  History,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  RotateCw,
  Rows2,
  Settings2,
  Upload,
  Variable,
  X,
} from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { draftKind, takeApiDraft } from "../../services/apiDrafts";
import { backend } from "../../services/backend";
import { setDbPaneDirty } from "../../services/dbPanes";
import type { TerminalLeafNode } from "../../types/domain";
import type { ApiItemKind, ApiOpenInfo, ApiRequestSettings, ApiRoute, ApiRouteStatus, ApiSnapshot, ApiTrustState } from "../../types/api";
import type { PaneApi, PaneExtras } from "../TerminalPane";
import type { ConfirmAnswer, ConfirmRequest } from "../ConfirmDialog";
import { AiControlBanner } from "../AiControlBanner";
import { useContextMenu, type MenuItem } from "../ContextMenu";
import { TrustBanner } from "./TrustPanel";
import { confirmAsk } from "../../utils/confirm";
import { methodClass, routePatch } from "../../utils/apiSession";
import { allRequests, findNode, isInside, parentPath, remapPath } from "../../utils/apiTree";
import { draftName, draftRequestJson, forwardLocalUrl } from "../../utils/apiPaneOps";
import type { Json } from "../../utils/apiJson";
import {
  activeAfterClose,
  ClosedRequests,
  draftChanged,
  draftsOf,
  layoutPref,
  makeDraft,
  parseUnsavedStore,
  putDraft,
  removeDraft,
  requestDisplayName,
  requestIdsToClose,
  restoreTabs,
  shortcutOf,
  UNSAVED_KEY,
  virtualRequestPath,
  type RequestKind,
  type UnsavedDraft,
} from "../../utils/apiUx";
import { requestProxyOf } from "../../utils/apiProxy";
import { ApiPaneContext, type ApiPaneContextValue, type ApiPaneHost, type ApiTabRequest, type SaveRequestAsk, type TabActions } from "./context";
import { ApiTree } from "./ApiTree";
import { ApiTabStrip } from "./ApiTabStrip";
import { editorFor } from "./editors";
import { EnvironmentsTab } from "./EnvironmentsTab";
import { GlobalsTab } from "./GlobalsTab";
import { CookiesTab } from "./CookiesTab";
import { FolderSettingsTab } from "./FolderSettingsTab";
import { CodeDialog } from "./CodeDialog";
import { RoutePicker } from "./RoutePicker";
import { apiLinks } from "../../services/apiLinks";
import { useNodeStore } from "../../services/nodes";
import { forwardRule, hasForwardRule, routeDescText, routeSsh, ruleBlocker, urlTarget } from "../../utils/apiRoute";
import { terminalPlan, terminalSession } from "../../utils/apiTerminal";
import { viaName } from "../../utils/viaSession";
import { formatNodeId } from "../../utils/nodes";
import { copyCommandText, requestUrl, terminalCommandText } from "./commandAdapter";
import { RequestProxyMark } from "./RequestProxySettings";
import { HistoryTab } from "./HistoryTab";
import { RunnerTab } from "./RunnerTab";
import { ImportDialog } from "./ImportDialog";
import { ExportDialog } from "./ExportDialog";
import { ForwardsMenu, type ApiForward } from "./ForwardsMenu";
import { SaveRequestDialog, type SaveDone } from "./SaveRequestDialog";
import { MissingFolderActions } from "./MissingFolderActions";
import { ApiConsole } from "./ApiConsole";
import { createConsoleStore } from "../../utils/apiConsole";
import "../../styles/db.css";
import "../../styles/api.css";

export interface ApiPaneProps {
  leaf: TerminalLeafNode;
  visible: boolean;
  isActive: boolean;
  extras: PaneExtras;
  onActivate: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onReconnectPane: (paneId: string) => void;
}

type PaneTab = ApiTabRequest & { id: string };

const ENV_KEY = "nexterm.api.env";
const TABS_KEY = "nexterm.api.tabs";
const LAYOUT_KEY = "nexterm.api.layout";
const TREE_KEY = "nexterm.api.tree";

function readJson<T>(key: string, fallback: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function writeEntry(key: string, entry: string, value: unknown) {
  try {
    const all = readJson<Record<string, unknown>>(key, {});
    if (value === undefined) delete all[entry];
    else all[entry] = value;
    localStorage.setItem(key, JSON.stringify(all));
  } catch {
    /* local state is a convenience */
  }
}

let seq = 0;
const newId = () => `a${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Unsaved drafts shown by a pane of this window (another pane opening the collection leaves them). */
const openDrafts = new Set<string>();

/**
 * The same tab (one per request / folder; one environments, variables, cookies, settings, history
 * and runner tab). Unsaved requests are told apart by their draft, never by their path.
 */
function sameTab(a: ApiTabRequest, b: ApiTabRequest): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "request" && b.kind === "request") return a.draft || b.draft ? a.draft === b.draft : a.path === b.path;
  if (a.kind === "folder" && b.kind === "folder") return a.path === b.path;
  return true;
}

function readUnsaved() {
  try {
    return parseUnsavedStore(localStorage.getItem(UNSAVED_KEY));
  } catch {
    return {};
  }
}

interface SaveDialogState extends SaveRequestAsk {
  unsaved: boolean;
  /** An unsaved request's own settings (written with it). */
  settings?: ApiRequestSettings;
  defaultName: string;
  defaultParent: string;
  resolve: (saved: boolean) => void;
}

/** Strips the backend's machine prefix (`folder_missing: ...`). */
function openError(e: string): { code: string; text: string } {
  const m = /^(?:Error: )?(folder_missing|bru_format|not_collection):\s*(.*)$/s.exec(e);
  return m ? { code: m[1], text: m[2] } : { code: "", text: e };
}

export const ApiPane: React.FC<ApiPaneProps> = ({ leaf, visible, isActive, extras, onActivate, onClosePane, onReconnectPane }) => {
  const { t } = useTranslation();
  const paneId = leaf.paneId;
  const session = leaf.session;
  const host: ApiPaneHost | undefined = extras.apiHost;
  const [info, setInfo] = useState<ApiOpenInfo | null>(null);
  const [snapshot, setSnapshot] = useState<ApiSnapshot | null>(null);
  const [error, setError] = useState("");
  const [diskVersion, setDiskVersion] = useState(0);
  const [environment, setEnvironmentState] = useState("");
  // A draft opened from an unsaved SSH pane starts out through that pane.
  const [route, setRouteState] = useState<ApiRoute>(() => (session.api?.pane ? { kind: "pane", paneId: session.api.pane } : { kind: "session" }));
  const [routeStatus, setRouteStatus] = useState<ApiRouteStatus | null>(null);
  const [tabs, setTabs] = useState<PaneTab[]>([]);
  const [active, setActive] = useState("");
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [treeWidth, setTreeWidth] = useState(() => readJson<{ width?: number }>(TREE_KEY, {}).width ?? 260);
  const [treeHidden, setTreeHidden] = useState(() => readJson<{ hidden?: boolean }>(TREE_KEY, {}).hidden ?? false);
  // Request and response side by side unless the user chose them stacked (editors stack them anyway when narrow).
  const [layout, setLayout] = useState<"vertical" | "horizontal">(() => layoutPref(localStorage.getItem(LAYOUT_KEY)));
  const [code, setCode] = useState<{ path: string; item?: Record<string, unknown> } | null>(null);
  const [trust, setTrust] = useState<ApiTrustState | null>(null);
  const [forwards, setForwards] = useState<ApiForward[]>([]);
  const [importAt, setImportAt] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [saveDlg, setSaveDlg] = useState<SaveDialogState | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const openMenu = useContextMenu();
  // The pane's console: requests sent and script output, in memory while the pane is open.
  const consoleStore = useRef(createConsoleStore()).current;
  const aiControl = extras.aiControls[paneId];
  const routeRef = useRef(route);
  routeRef.current = route;

  const ask = useCallback(
    (req: ConfirmRequest): Promise<ConfirmAnswer> =>
      host ? host.ask(req) : confirmAsk(`${req.title}\n\n${req.message}`).then((ok) => ({ ok, extra: false, checked: false })),
    [host]
  );

  // ---- open (again on every reconnect)
  useEffect(() => {
    let alive = true;
    setError("");
    void apiBackend
      .open(paneId, leaf.session)
      .then(async (i) => {
        if (!alive) return;
        setInfo(i);
        setSnapshot(i.snapshot);
        const stored = readJson<Record<string, string>>(ENV_KEY, {})[i.key];
        const wanted = stored ?? "";
        setEnvironmentState(i.snapshot.environments.some((e) => e.name === wanted) ? wanted : "");
        // A route chosen before a reconnect stays; the status says what the route is.
        const status = await apiBackend.setRoute(paneId, routeRef.current).catch(() => null);
        if (alive) setRouteStatus(status);
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, leaf.reconnectCount]);

  // Closing the tab closes the pane's side of the collection.
  useEffect(() => () => apiBackend.close(paneId), [paneId]);

  // The session was edited while the pane is open: a new collection needs a reopen.
  const sessionJson = JSON.stringify(session);
  const firstSession = useRef(sessionJson);
  useEffect(() => {
    if (sessionJson === firstSession.current) return;
    const before = JSON.parse(firstSession.current) as typeof session;
    firstSession.current = sessionJson;
    if ((before.api?.folder ?? "") !== (session.api?.folder ?? "") || Boolean(before.api?.drafts) !== Boolean(session.api?.drafts)) onReconnectPane(paneId);
    else
      void apiBackend
        .updateSession(paneId, session)
        .then(() => apiLinks.routeStatus(paneId))
        .then((s) => s && setRouteStatus(s))
        .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionJson]);

  const root = info?.root ?? "";
  const refresh = useCallback(async () => {
    if (!root) return;
    try {
      setSnapshot(await apiBackend.snapshot(root));
    } catch (e) {
      extras.onToast(String(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  // Changed on disk (git pull, Bruno, an editor) or by another pane.
  useEffect(() => {
    if (!root) return;
    const un = apiBackend.onCollectionChanged((r) => {
      if (r !== root) return;
      void refresh();
      setDiskVersion((v) => v + 1);
    });
    return () => void un.then((f) => f());
  }, [root, refresh]);

  // Scripts of a collection in a folder of the user's run only once it is trusted.
  useEffect(() => {
    if (!root) return;
    let live = true;
    void apiBackend
      .trust(root)
      .then((s) => live && setTrust(s))
      .catch(() => live && setTrust(null));
    return () => {
      live = false;
    };
  }, [root, diskVersion]);

  const trustCollection = async () => {
    try {
      await apiBackend.setTrust(root, true);
      setTrust((s) => (s ? { ...s, trusted: true } : s));
      apiBackend.notifyChanged(root);
    } catch (e) {
      extras.onToast(String(e));
    }
  };

  // The backend lists host:port; the page each forward was opened for is kept here.
  const forwardUrls = useRef(new Map<string, string>());
  const loadForwards = useCallback(() => {
    void apiBackend
      .forwardList(paneId)
      .then((list) => setForwards(list.map((f) => ({ ...f, localUrl: forwardUrls.current.get(f.id) }))))
      .catch(() => setForwards([]));
  }, [paneId]);
  useEffect(() => {
    if (info) loadForwards();
  }, [info, loadForwards]);

  const setEnvironment = (name: string) => {
    setEnvironmentState(name);
    if (info) writeEntry(ENV_KEY, info.key, name);
  };

  // The route logs in, connects or fails as requests use it.
  useEffect(() => {
    const un = apiLinks.onRouteState((id, status) => id === paneId && setRouteStatus(status));
    return () => void un.then((f) => f());
  }, [paneId]);

  const changeRoute = async (r: ApiRoute) => {
    try {
      setRouteStatus(await apiBackend.setRoute(paneId, r));
      setRouteState(r);
    } catch (e) {
      extras.onToast(String(e));
    }
  };

  const saveRoute = async () => {
    if (!host) return;
    const patch = routePatch(route, session);
    if (!patch) return;
    if (await host.onSaveSession(session.id, patch, paneId)) {
      await changeRoute({ kind: "session" });
      extras.onToast(t("api.route.saved"));
    }
  };

  // ---- tabs
  const openTab = useCallback((req: ApiTabRequest, index?: number) => {
    setTabs((list) => {
      const found = list.find((x) => sameTab(x, req));
      if (found) {
        setActive(found.id);
        // The environments tab follows the environment asked for, the runner the folder.
        if (req.kind === "environments" && req.env) return list.map((x) => (x.id === found.id ? { ...x, env: req.env } : x));
        if (req.kind === "runner" && req.folder !== undefined) return list.map((x) => (x.id === found.id ? { ...x, folder: req.folder } : x));
        return list;
      }
      const id = newId();
      setActive(id);
      const next = list.slice();
      next.splice(index ?? list.length, 0, { ...req, id });
      return next;
    });
  }, []);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  // ---- unsaved requests: in memory, kept on this computer (by collection root) until saved
  const drafts = useRef(new Map<string, UnsavedDraft>());
  const [, setDraftTick] = useState(0);
  const changedDrafts = useRef(new Set<string>());
  const droppedDrafts = useRef(new Set<string>());
  /** Drafts too large to keep on this computer (they live in their tab only). */
  const unkept = useRef(new Set<string>());
  const flushTimer = useRef<number | undefined>(undefined);
  const rootRef = useRef("");
  rootRef.current = info?.root ?? "";
  const toastRef = useRef(extras.onToast);
  toastRef.current = extras.onToast;

  const flushDrafts = useCallback(() => {
    window.clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    const r = rootRef.current;
    if (!r || (!changedDrafts.current.size && !droppedDrafts.current.size)) return;
    let store = readUnsaved();
    for (const id of droppedDrafts.current) store = removeDraft(store, r, id);
    droppedDrafts.current.clear();
    const notKept: string[] = [];
    for (const id of changedDrafts.current) {
      const d = drafts.current.get(id);
      if (!d) continue;
      const put = putDraft(store, r, d);
      store = put.store;
      if (put.kept) unkept.current.delete(id);
      else if (!unkept.current.has(id)) {
        unkept.current.add(id);
        notKept.push(d.name);
      }
    }
    changedDrafts.current.clear();
    try {
      localStorage.setItem(UNSAVED_KEY, JSON.stringify(store));
    } catch {
      /* full: the drafts stay in their tabs */
    }
    for (const name of notKept) toastRef.current(t("apiUx.unsaved.notKept", { name }));
    setDraftTick((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const scheduleFlush = useCallback(() => {
    if (flushTimer.current === undefined) flushTimer.current = window.setTimeout(flushDrafts, 400);
  }, [flushDrafts]);
  // Nothing typed is lost when the window closes or the pane goes.
  useEffect(() => {
    window.addEventListener("pagehide", flushDrafts);
    window.addEventListener("beforeunload", flushDrafts);
    const shown = drafts.current;
    return () => {
      window.removeEventListener("pagehide", flushDrafts);
      window.removeEventListener("beforeunload", flushDrafts);
      flushDrafts();
      for (const id of shown.keys()) openDrafts.delete(id);
    };
  }, [flushDrafts]);

  const keepDraft = (d: UnsavedDraft) => {
    drafts.current.set(d.id, d);
    openDrafts.add(d.id);
    changedDrafts.current.add(d.id);
    scheduleFlush();
  };
  const draftSetters = useRef(new Map<string, (doc: Json) => void>());
  const discardDraft = useCallback(
    (id: string, flush = true) => {
      if (!drafts.current.delete(id)) return;
      openDrafts.delete(id);
      unkept.current.delete(id);
      changedDrafts.current.delete(id);
      droppedDrafts.current.add(id);
      draftSetters.current.delete(id);
      if (flush) flushDrafts();
    },
    [flushDrafts]
  );
  const draftChangeFor = (id: string) => {
    let f = draftSetters.current.get(id);
    if (!f) {
      f = (doc: Json) => {
        const d = drafts.current.get(id);
        if (!d || d.doc === doc) return;
        drafts.current.set(id, { ...d, doc, updatedAt: Date.now() });
        changedDrafts.current.add(id);
        scheduleFlush();
      };
      draftSetters.current.set(id, f);
    }
    return f;
  };
  /** A change of a draft besides its content (its own settings): kept, and its editor re-rendered with it. */
  const updateDraft = useCallback(
    (id: string, change: (d: UnsavedDraft) => UnsavedDraft) => {
      const d = drafts.current.get(id);
      if (!d) return;
      drafts.current.set(id, { ...change(d), updatedAt: Date.now() });
      changedDrafts.current.add(id);
      scheduleFlush();
      setDraftTick((n) => n + 1);
    },
    [scheduleFlush]
  );

  /** A new request: an unsaved tab in folder `parent` (nothing is written until it is saved). */
  const createDraft = useCallback(
    (kind: RequestKind, parent: string, opts?: { name?: string; doc?: (base: Json) => Json }) => {
      const name = opts?.name?.trim() || t("api.tree.newRequestName");
      const taken = [...(snapshotRef.current ? allRequests(snapshotRef.current.tree).map((n) => n.path) : []), ...[...drafts.current.values()].map((d) => d.path)];
      let d = makeDraft(newId(), kind, parent, name, taken);
      if (opts?.doc) d = { ...d, doc: opts.doc(d.base) };
      keepDraft(d);
      openTab({ kind: "request", path: d.path, itemKind: kind, draft: d.id });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [openTab, t]
  );
  const [closedRequests] = useState(() => new ClosedRequests());
  const closeInProgress = useRef(false);
  const reopenRequest = () => {
    if (!snapshot || closeInProgress.current) return;
    const open = new Set(tabs.flatMap((tab) => tab.kind === "request" && !tab.draft ? [tab.path] : []));
    const entry = closedRequests.take(snapshot.tree, open);
    if (!entry) return;
    if (entry.draft) {
      const d = entry.draft;
      const parent = findNode(snapshot.tree, d.parent)?.kind === "folder" ? d.parent : "";
      const taken = [...allRequests(snapshot.tree).map((n) => n.path), ...[...drafts.current.values()].map((x) => x.path)];
      const path = virtualRequestPath(parent, d.name, taken);
      keepDraft({ ...d, parent, path, updatedAt: Date.now() });
      openTab({ kind: "request", path, itemKind: d.kind, draft: d.id }, entry.index);
    } else {
      openTab({ kind: "request", path: entry.node.path, itemKind: entry.node.kind }, entry.index);
    }
  };
  const dirtySetters = useRef(new Map<string, (v: boolean) => void>());
  // Closed files reopen from disk. Only normal closes keep an undo copy of a draft in memory.
  const dropTabs = useCallback((ids: string[], keepUnsaved = false) => {
    const closing = new Set(ids);
    const current = tabsRef.current;
    const next = current.filter((tab) => !closing.has(tab.id));
    if (next.length === current.length) return;
    for (const [index, tab] of current.entries()) {
      if (!closing.has(tab.id)) continue;
      dirtySetters.current.delete(tab.id);
      if (tab.kind !== "request") continue;
      if (tab.draft) {
        const draft = drafts.current.get(tab.draft);
        if (draft && keepUnsaved) closedRequests.remember(tab.path, index, draft);
        discardDraft(tab.draft, false);
      } else closedRequests.remember(tab.path, index);
    }
    if (droppedDrafts.current.size) flushDrafts();
    // A series of ordinary closes can finish before React commits the first removal.
    tabsRef.current = next;
    setTabs((list) => list.filter((tab) => !closing.has(tab.id)));
    setActive((id) => activeAfterClose(current, id, closing));
    setDirty((old) => {
      const kept = { ...old };
      for (const id of closing) delete kept[id];
      return kept;
    });
  }, [closedRequests, discardDraft, flushDrafts]);

  /** Closes a tab, asking first when it has edits; resolves to whether it was closed. */
  const closeTab = async (id: string): Promise<boolean> => {
    const tab = tabsRef.current.find((x) => x.id === id);
    if (!tab) return true;
    const draft = tab.kind === "request" && tab.draft ? drafts.current.get(tab.draft) : undefined;
    const changed = draft ? draftChanged(draft) : Boolean(dirty[id]);
    if (changed) {
      const save = tabActions.current.get(id)?.().save;
      if (save && (draft || !snapshot?.readOnly)) {
        // Save / Don't save / Cancel.
        const a = await ask({
          title: t("confirm.closeTabTitle"),
          message: t(draft ? "apiUx.close.unsaved" : "apiUx.close.dirty", { name: tabTitle(tab) }),
          okLabel: t("apiUx.close.save"),
          extraLabel: t("apiUx.close.dontSave"),
        });
        if (!a.ok) return false;
        if (!a.extra && !(await save())) return false;
      } else {
        const a = await ask({ title: t("confirm.closeTabTitle"), message: t("api.tabs.closeDirty", { name: tabTitle(tab) }), okLabel: t("closeGuard.discard"), danger: true });
        if (!a.ok) return false;
      }
    }
    dropTabs([id], true);
    return true;
  };

  const dirtyFor = (id: string) => {
    let f = dirtySetters.current.get(id);
    if (!f) {
      f = (v: boolean) => setDirty((d) => (Boolean(d[id]) === v ? d : { ...d, [id]: v }));
      dirtySetters.current.set(id, f);
    }
    return f;
  };

  // ---- tab actions: shortcuts anywhere in the pane, saving on close
  const tabActions = useRef(new Map<string, () => TabActions>());
  const registerTab = useCallback((id: string, get: (() => TabActions) | null) => {
    if (get) tabActions.current.set(id, get);
    else tabActions.current.delete(id);
  }, []);
  const activeTab = tabs.find((x) => x.id === active);
  const newRequest = snapshot && !snapshot.readOnly ? () => createDraft("http", "") : undefined;
  const closeRequests = () => {
    const ids = requestIdsToClose(tabsRef.current);
    if (ids.length) void closeMany(ids);
    else onClosePane(paneId);
  };
  /** Runs the active tab's action for a shortcut; true when it was one. */
  const runShortcut = (e: React.KeyboardEvent | KeyboardEvent) => {
    const which = shortcutOf(e);
    if (!which) return false;
    // Dialogs inside the pane keep their keys.
    if (e.target instanceof Element && e.target.closest(".modal-backdrop")) return false;
    if (which === "newRequest" || which === "close" || which === "closeRequests" || which === "reopenRequest") {
      if (!isActive || !visible) return false;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || closeInProgress.current || document.querySelector(".modal-backdrop, .palette-backdrop")) return true;
      if (which === "newRequest") newRequest?.();
      else if (which === "reopenRequest") reopenRequest();
      else if (which === "closeRequests") closeRequests();
      else if (activeTab?.kind === "request") void closeMany([activeTab.id]);
      return true;
    }
    const action = tabActions.current.get(active)?.()[which];
    if (!action) return false;
    e.preventDefault();
    e.stopPropagation();
    void action();
    return true;
  };
  const runShortcutRef = useRef(runShortcut);
  runShortcutRef.current = runShortcut;
  // Focus nowhere (a clicked button went away, the window was just activated): the active pane takes them.
  useEffect(() => {
    if (!isActive || !visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const a = document.activeElement;
      if (a && a !== document.body && a !== document.documentElement) return;
      runShortcutRef.current(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isActive, visible]);

  // ---- save / save as
  const saveRequest = useCallback(
    (req: SaveRequestAsk) =>
      new Promise<boolean>((resolve) => {
        const tab = req.tabId ? tabsRef.current.find((x) => x.id === req.tabId) : undefined;
        const draft = tab?.kind === "request" && tab.draft ? drafts.current.get(tab.draft) : undefined;
        const name = draft?.name ?? requestDisplayName(snapshotRef.current?.tree, req.path, req.doc as Json | undefined);
        setSaveDlg((prev) => {
          prev?.resolve(false);
          return {
            ...req,
            doc: draft && !req.doc ? draft.doc : req.doc,
            unsaved: Boolean(draft),
            settings: draft?.settings,
            defaultName: draft || req.mode === "save" ? name : t("apiUx.save.copyName", { name }),
            defaultParent: draft ? draft.parent : parentPath(req.path),
            resolve,
          };
        });
      }),
    [t]
  );
  const finishSave = (dlg: SaveDialogState, done: SaveDone | null) => {
    setSaveDlg(null);
    if (!done) {
      dlg.resolve(false);
      return;
    }
    const tab = dlg.tabId ? tabsRef.current.find((x) => x.id === dlg.tabId) : undefined;
    const draftId = tab?.kind === "request" ? tab.draft : undefined;
    if (done.where === "here") {
      if (tab?.kind === "request") {
        // The tab now shows the new file (an unsaved request becomes a saved one; "save as" leaves the original as it is on disk).
        // Save-on-close can resume before React commits the new path.
        const saved = { ...tab, path: done.path, draft: undefined, rev: (tab.rev ?? 0) + 1 };
        const replace = (list: PaneTab[]) => list.map((x) => x.id === tab.id ? saved : x);
        tabsRef.current = replace(tabsRef.current);
        setTabs(replace);
        if (draftId) discardDraft(draftId);
      } else {
        openTab({ kind: "request", path: done.path, itemKind: dlg.kind });
      }
      extras.onToast(t("apiUx.save.saved", { path: done.path }));
    } else {
      // Saved into another collection: an unsaved request is done here; a saved one stays (unless it left the drafts).
      if (tab && draftId) dropTabs([tab.id]);
      else if (done.removedSource) onDeleted(dlg.path);
      extras.onToast(t(done.removedSource ? "api.more.copy.moved" : "api.more.copy.done", { name: done.name, path: done.path }));
    }
    dlg.resolve(true);
  };

  // Restore the open tabs of this collection (kept on this computer) with its unsaved requests, then keep them saved.
  const restored = useRef(false);
  useEffect(() => {
    if (!info || !snapshot || restored.current) return;
    restored.current = true;
    const saved = readJson<Record<string, { tabs: (ApiTabRequest & { draft?: string })[]; active?: number }>>(TABS_KEY, {})[info.key];
    const kept = draftsOf(readUnsaved(), info.root).filter((d) => !openDrafts.has(d.id));
    const list = restoreTabs(saved?.tabs ?? [], kept, (p) => Boolean(findNode(snapshot.tree, p)));
    if (!list.length) return;
    const withIds: PaneTab[] = list.map((x) => {
      if (x.kind !== "draft") return { ...(x as ApiTabRequest), id: newId() };
      let d = (x as { draft: UnsavedDraft }).draft;
      // Its folder went while the app was closed: the collection's root.
      if (d.parent && findNode(snapshot.tree, d.parent)?.kind !== "folder") {
        const taken = allRequests(snapshot.tree).map((n) => n.path);
        d = { ...d, parent: "", path: virtualRequestPath("", d.name, taken) };
        changedDrafts.current.add(d.id);
      }
      drafts.current.set(d.id, d);
      openDrafts.add(d.id);
      return { kind: "request", path: d.path, itemKind: d.kind, draft: d.id, id: newId() };
    });
    setTabs((now) => [...withIds, ...now.filter((x) => !withIds.some((w) => sameTab(w, x)))]);
    setActive((a) => a || (withIds[Math.min(saved?.active ?? 0, withIds.length - 1)]?.id ?? ""));
  }, [info, snapshot]);
  useEffect(() => {
    if (!info || !restored.current) return;
    writeEntry(TABS_KEY, info.key, {
      tabs: tabs.map(({ id: _id, rev: _rev, ...rest }: PaneTab & { rev?: number }) => (void _id, void _rev, rest)),
      active: Math.max(0, tabs.findIndex((x) => x.id === active)),
    });
  }, [tabs, active, info]);

  // A request handed to this pane when it was opened (server monitor port, a URL in the
  // terminal, quick connect...): an unsaved tab in the collection's root.
  const draftDone = useRef(false);
  useEffect(() => {
    if (!info || !snapshot || draftDone.current) return;
    draftDone.current = true;
    const draft = takeApiDraft(leaf.session.id);
    if (!draft) return;
    const kind = draftKind(draft);
    createDraft(kind, "", { name: draftName(draft, t("api.tree.newRequestName")), doc: (base) => draftRequestJson(base, draft, kind) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, snapshot]);

  const openInBrowser = useCallback(
    async (path: string, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => {
      try {
        const p = await apiBackend.prepare({ root, path, item, environment: environment || undefined, requestSettings });
        const url = p.request.url;
        if (!/^https?:\/\//i.test(url)) {
          extras.onToast(t("api.forward.notHttp"));
          return;
        }
        const f = await apiBackend.forwardStart(paneId, url, { root, path, item, environment: environment || undefined, requestSettings });
        const local = f.localUrl ?? forwardLocalUrl(url, f.localPort);
        forwardUrls.current.set(f.id, local);
        await backend.openExternal(local);
        extras.onToast(t("api.forward.started", { local: `127.0.0.1:${f.localPort}`, target: f.target }));
        loadForwards();
      } catch (e) {
        extras.onToast(String(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, environment, paneId, loadForwards]
  );

  /** An unsaved request whose folder moved or went: it follows, or goes to the collection's root. */
  const reparentDraft = (id: string, parent: string): string | null => {
    const d = drafts.current.get(id);
    if (!d) return null;
    const taken = [...(snapshotRef.current ? allRequests(snapshotRef.current.tree).map((n) => n.path) : []), ...[...drafts.current.values()].filter((x) => x.id !== id).map((x) => x.path)];
    const path = virtualRequestPath(parent, d.name, taken);
    keepDraft({ ...d, parent, path });
    return path;
  };
  const onPathChanged = useCallback((from: string, to: string) => {
    closedRequests.move(from, to);
    const folder = !from.endsWith(".yml");
    setTabs((list) =>
      list.map((x) => {
        if (x.kind === "request" && x.draft) {
          const d = drafts.current.get(x.draft);
          if (!folder || !d || !isInside(d.parent, from)) return x;
          return { ...x, path: reparentDraft(d.id, remapPath(d.parent, from, to)) ?? x.path };
        }
        return x.kind === "request" || x.kind === "folder" ? { ...x, path: remapPath(x.path, from, to) } : x;
      })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onDeleted = useCallback((path: string) => {
    closedRequests.remove(path);
    setTabs((list) => {
      const next = list
        .map((x) => {
          if (!(x.kind === "request" && x.draft)) return x;
          const d = drafts.current.get(x.draft);
          if (!d || !d.parent || !isInside(d.parent, path)) return x;
          return { ...x, path: reparentDraft(d.id, "") ?? x.path };
        })
        .filter((x) => !((x.kind === "request" && !x.draft) || x.kind === "folder") || !isInside(x.path, path));
      setActive((a) => (next.some((x) => x.id === a) ? a : next[next.length - 1]?.id ?? ""));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyCommand = useCallback(
    async (path: string, kind: ApiItemKind, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => {
      try {
        const p = await copyCommandText(kind, { root, path, item, environment: environment || undefined, requestSettings });
        await backend.writeClipboard(p.text);
        extras.onToast([p.unresolved.length ? t("api.code.copiedUnresolved", { names: p.unresolved.join(", ") }) : t("api.code.copied"), p.proxyNote ? t(`apiProxy.command.${p.proxyNote}`) : ""].filter(Boolean).join("\n"));
      } catch (e) {
        extras.onToast(String(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, environment]
  );

  // ---- the SSH session the route goes through: "run in terminal", "save as port forwarding rule"
  const { nodes: nodeList, status: nodeStatus } = useNodeStore();
  const sshPanes = host?.sshPanes ?? [];
  const viaSsh = routeSsh(route, session, host?.sessions ?? [], sshPanes);
  const plan = terminalPlan(viaSsh, (id) => nodeStatus[id]?.hello?.os);
  const nodeName = (id: string) => nodeList.find((n) => n.id === id)?.name || formatNodeId(id);
  const runInTerminalLabel =
    plan.where === "pane"
      ? t("apiLinks.terminal.runPane", { name: viaSsh.kind === "pane" ? viaSsh.pane.name : viaName(plan.session) })
      : plan.where === "session"
        ? t("apiLinks.terminal.runSession", { name: viaName(plan.session) })
        : plan.where === "node"
          ? t("apiLinks.terminal.runNode", { name: nodeName(plan.node) })
          : t("apiLinks.terminal.runLocal");

  const runInTerminal = async (path: string, kind: ApiItemKind, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => {
    if (!host?.openTerminal) return;
    try {
      const env = environment || undefined;
      const p = await terminalCommandText(kind, { root, path, item, environment: env, requestSettings }, plan.shell, plan.where === "local");
      // Secret values would show on screen, in the scrollback, the log and the shell history.
      const masked = await apiLinks.maskSecrets(root, env, p.text).catch(() => ({ masked: p.text, names: [] as string[] }));
      if (masked.names.length) {
        const a = await ask({
          title: t("apiLinks.terminal.secretTitle"),
          message: t("apiLinks.terminal.secretMsg", { names: masked.names.join(", ") }),
          detail: masked.masked,
          okLabel: t("apiLinks.terminal.secretRun"),
          extraLabel: t("apiLinks.terminal.secretCopy"),
          danger: true,
        });
        // The extra answer ("copy with placeholders") comes as ok + extra.
        if (a.extra) {
          await backend.writeClipboard(masked.masked);
          extras.onToast(t("apiLinks.terminal.maskedCopied"));
          return;
        }
        if (!a.ok) return;
      }
      const name = (snapshot && findNode(snapshot.tree, path)?.name) || path.split("/").pop()?.replace(/\.yml$/, "") || "API";
      host.openTerminal(terminalSession(plan, p.text, `apiterm-${newId()}`, name), plan.where === "pane" ? plan.paneId : undefined);
      const notes = [
        p.unresolved.length ? t("apiLinks.terminal.unresolved", { names: p.unresolved.join(", ") }) : t("apiLinks.terminal.started"),
        plan.where === "local" && plan.note ? t(plan.note === "jump" ? "apiLinks.terminal.noteJump" : "apiLinks.terminal.noteProxy") : "",
        p.droppedProto ? t("apiLinks.terminal.protoRemote") : "",
        p.proxyNote ? t(`apiProxy.command.${p.proxyNote}`) : "",
      ];
      extras.onToast(notes.filter(Boolean).join("\n"));
    } catch (e) {
      extras.onToast(String(e));
    }
  };

  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;
  const runInTerminalRef = useRef(runInTerminal);
  runInTerminalRef.current = runInTerminal;
  const routeLabel = routeStatus ? routeDescText(t, routeStatus.desc, host?.sessions ?? [], sshPanes) : "";

  /** Keeps a forward's target as a local forwarding rule of the route's SSH session. */
  const ruleBlocked = ruleBlocker(viaSsh);
  const saveForwardRule = async (target: string) => {
    if (viaSsh.kind !== "session" || !host) return;
    const s = viaSsh.session;
    const rule = forwardRule(target);
    if (!rule) return;
    if (hasForwardRule(s.tunnels, rule)) {
      extras.onToast(t("apiLinks.forward.ruleExists", { name: viaName(s), target }));
      return;
    }
    if (await host.onSaveSession(s.id, { tunnels: [...(s.tunnels ?? []), rule] })) {
      extras.onToast(t("apiLinks.forward.ruleSaved", { name: viaName(s), target, port: rule.listenPort }));
    }
  };
  const saveRequestRule = async (path: string, kind: ApiItemKind, item?: Record<string, unknown>) => {
    try {
      const url = await requestUrl(kind, { root, path, item, environment: environment || undefined });
      const target = urlTarget(url);
      if (!target) {
        extras.onToast(t("apiLinks.forward.noTarget", { url }));
        return;
      }
      await saveForwardRule(target);
    } catch (e) {
      extras.onToast(String(e));
    }
  };
  const saveRequestRuleRef = useRef(saveRequestRule);
  saveRequestRuleRef.current = saveRequestRule;
  const forwardRuleBlocked = ruleBlocked ? t(`apiLinks.forward.blocked.${ruleBlocked}`) : undefined;

  // Unsaved edits: closing the pane (or the window) asks first, like database panes. Unsaved new
  // requests are kept on this computer, so they do not ask (unless too large to keep).
  const anyDirty = tabs.some((x) => dirty[x.id] && !(x.kind === "request" && x.draft && !unkept.current.has(x.draft)));
  useEffect(() => {
    setDbPaneDirty(paneId, anyDirty ? "edits" : null);
    return () => setDbPaneDirty(paneId, null);
  }, [paneId, anyDirty]);

  // App-level pane commands.
  useEffect(() => {
    const noop = () => {};
    const api: PaneApi = {
      copy: () => document.execCommand("copy"),
      paste: noop,
      selectAll: noop,
      clear: noop,
      find: noop,
      focus: () => containerRef.current?.focus(),
      toggleTimestamps: noop,
      reset: noop,
      clearScrollback: noop,
      saveToFile: noop,
      pasteText: noop,
      foldAll: noop,
      unfoldAll: noop,
      sendText: noop,
      onekey: noop,
    };
    extras.registerTerminal(paneId, api);
    return () => extras.registerTerminal(paneId, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId]);

  // Tree / tabs splitter.
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const move = (ev: MouseEvent) => {
      const r = containerRef.current?.getBoundingClientRect();
      if (r) setTreeWidth(Math.min(600, Math.max(210, ev.clientX - r.left)));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  useEffect(() => writeEntry(TREE_KEY, "width", treeWidth), [treeWidth]);
  useEffect(() => writeEntry(TREE_KEY, "hidden", treeHidden), [treeHidden]);

  const settings = useMemo(() => snapshot?.settings ?? {}, [snapshot]);
  const ctx: ApiPaneContextValue | null = useMemo(
    () =>
      info && snapshot
        ? {
            paneId,
            root: info.root,
            collectionKey: info.key,
            managed: info.managed,
            snapshot: !info.drafts && session.label ? { ...snapshot, name: session.label } : snapshot,
            settings,
            environment,
            readOnly: snapshot.readOnly,
            diskVersion,
            toast: extras.onToast,
            ask,
            refresh,
            openTab,
            routeLabel,
            showCode: (path, item) => setCode({ path, item }),
            copyCommand: (path, kind, item, own) => void copyCommand(path, kind, item, own),
            runInTerminal: (path, kind, item, own) => void runInTerminalRef.current(path, kind, item, own),
            runInTerminalLabel,
            saveForwardRule: (path, kind, item) => void saveRequestRuleRef.current(path, kind, item),
            forwardRuleBlocked,
            layout,
            trusted: info.managed || trust?.trusted !== false,
            openInBrowser: (path, item, own) => void openInBrowser(path, item, own),
            showImport: (parent) => setImportAt(parent ?? ""),
            showExport: () => setExporting(true),
            saveRequest,
            newRequest: (kind, parent) => createDraft(kind, parent),
            updateDraft,
            registerTab,
            console: consoleStore,
          }
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [info, snapshot, session.label, settings, environment, diskVersion, ask, refresh, openTab, routeLabel, layout, trust, openInBrowser, copyCommand, runInTerminalLabel, forwardRuleBlocked, saveRequest, createDraft, updateDraft, registerTab]
  );

  const tabTitle = (tab: ApiTabRequest): string => {
    switch (tab.kind) {
      case "request":
        if (tab.draft) return drafts.current.get(tab.draft)?.name ?? tab.path;
        return (snapshot && findNode(snapshot.tree, tab.path)?.name) || tab.path.split("/").pop()?.replace(/\.yml$/, "") || tab.path;
      case "folder":
        return (snapshot && findNode(snapshot.tree, tab.path)?.name) || tab.path;
      case "environments":
        return t("api.toolbar.environments");
      case "globals":
        return t("api.toolbar.variables");
      case "cookies":
        return t("api.toolbar.cookies");
      case "collection":
        return t("api.toolbar.collectionSettings");
      case "history":
        return t("api.toolbar.history");
      case "runner":
        return t("api.toolbar.runner");
    }
  };
  const tabIcon = (tab: ApiTabRequest) => {
    switch (tab.kind) {
      case "request": {
        const draft = tab.draft ? drafts.current.get(tab.draft) : undefined;
        const draftDoc = draft?.doc;
        const method = draftDoc ? (draftDoc.http as Json | undefined)?.method : snapshot ? findNode(snapshot.tree, tab.path)?.method : undefined;
        const m = typeof method === "string" && method ? method : undefined;
        const label = tab.itemKind === "http" ? (m ?? "GET").toUpperCase() : tab.itemKind === "graphql" ? "GQL" : tab.itemKind === "grpc" ? "gRPC" : tab.itemKind === "websocket" ? "WS" : "?";
        return (
          <>
            <span className={`api-tab-method api-m-${tab.itemKind === "http" ? methodClass(m) : tab.itemKind}`}>{label}</span>
            <RequestProxyMark proxy={tab.draft ? draft?.settings?.proxy : requestProxyOf(settings.requestProxies, tab.path)} />
          </>
        );
      }
      case "environments":
        return <Layers size={12} />;
      case "globals":
        return <Variable size={12} />;
      case "cookies":
        return <Cookie size={12} />;
      case "history":
        return <History size={12} />;
      case "runner":
        return <Play size={12} />;
      default:
        return <Settings2 size={12} />;
    }
  };

  // An unsaved request is not in the tree.
  const activePath = activeTab?.kind === "request" && !activeTab.draft ? activeTab.path : null;

  /** Forced closes bypass the normal save prompt and share the same tab cleanup. */
  const tabMenu = (e: React.MouseEvent, tab: PaneTab) => {
    e.preventDefault();
    e.stopPropagation();
    setActive(tab.id);
    const actions = tabActions.current.get(tab.id)?.();
    const items: MenuItem[] = [];
    if (actions?.save) {
      const isDraft = tab.kind === "request" && Boolean(tab.draft);
      items.push({ label: isDraft ? t("apiUx.save.saveNew") : t("api.url.save"), shortcut: "Ctrl+S", disabled: !isDraft && (!dirty[tab.id] || Boolean(snapshot?.readOnly)), onClick: () => void actions.save?.() });
    }
    if (actions?.saveAs) items.push({ label: t("apiUx.save.saveAs"), shortcut: "Ctrl+Shift+S", onClick: () => actions.saveAs?.() });
    if (tab.kind === "request" && !tab.draft) items.push({ label: t("api.tree.copyPath"), onClick: () => void backend.writeClipboard(tab.path) });
    if (items.length) items.push({ type: "separator" });
    const others = tabs.filter((x) => x.id !== tab.id).map((x) => x.id);
    const all = tabs.map((x) => x.id);
    const forceTitle = t("apiUx.tabs.discardHint");
    items.push(
      { label: t("apiUx.tabs.close"), shortcut: tab.kind === "request" ? "Ctrl+W" : undefined, onClick: () => void closeMany([tab.id]) },
      { label: t("apiUx.tabs.closeOthers"), disabled: !others.length, onClick: () => void closeMany(others) },
      { label: t("apiUx.tabs.closeAll"), shortcut: tabs.every((x) => x.kind === "request") ? "Ctrl+Shift+W" : undefined, onClick: () => void closeMany(all) },
      { label: t("apiUx.tabs.reopenRequest"), shortcut: "Ctrl+Shift+T", disabled: closedRequests.empty, onClick: reopenRequest },
      { type: "separator" },
      { label: t("apiUx.tabs.forceClose"), danger: true, title: forceTitle, onClick: () => dropTabs([tab.id]) },
      { label: t("apiUx.tabs.forceCloseOthers"), disabled: !others.length, danger: true, title: forceTitle, onClick: () => dropTabs(others) },
      { label: t("apiUx.tabs.forceCloseAll"), danger: true, title: forceTitle, onClick: () => dropTabs(all) },
    );
    openMenu(e, items);
  };
  /** Closes tabs one by one (each asks about its own edits; a cancel stops). */
  const closeMany = async (ids: string[]) => {
    if (closeInProgress.current) return;
    closeInProgress.current = true;
    try {
      for (const id of ids) if (!(await closeTabRef.current(id))) return;
    } finally {
      closeInProgress.current = false;
    }
  };
  const protectedEnvs = new Set(settings.protectedEnvironments ?? []);
  const envColor = snapshot?.environments.find((e) => e.name === environment)?.color;
  const failed = leaf.status === "error" || Boolean(error);
  const err = openError(error || leaf.statusMessage || "");

  return (
    <div
      ref={containerRef}
      className={`db-pane api-pane ${aiControl?.mode === "active" ? "pane-ai-held" : ""}`}
      tabIndex={-1}
      onMouseDown={() => onActivate(paneId)}
      onKeyDownCapture={(e) => void runShortcut(e)}
      data-active={isActive || undefined}
      style={{ display: visible ? "flex" : "none" }}
    >
      {aiControl && <AiControlBanner control={aiControl} onControl={(mode) => extras.onAiControl(leaf, mode)} />}
      {!ctx ? (
        <div className="db-pane-body api-pane-body">
          {failed ? (
            <div className="api-open-error">
              <div className="api-error-card">
                <AlertTriangle size={18} />
                <div>
                  <strong>{t(err.code ? `api.open.${err.code}` : "api.open.failed")}</strong>
                  <pre>{err.text}</pre>
                </div>
              </div>
              <button type="button" className="btn-primary btn-sm" onClick={() => onReconnectPane(paneId)}>
                <RotateCw size={12} /> {t("pane.reconnect")}
              </button>
              {err.code === "folder_missing" && (
                <MissingFolderActions
                  session={session}
                  canSave={Boolean(host) && extras.isSavedSession(session.id)}
                  onSaveSession={(patch) => (host ? host.onSaveSession(session.id, patch, paneId) : Promise.resolve(false))}
                  onReconnect={() => onReconnectPane(paneId)}
                  toast={extras.onToast}
                />
              )}
            </div>
          ) : (
            <div className="api-pane-loading">
              <Loader2 size={16} className="spin" /> {t("api.opening")}
            </div>
          )}
        </div>
      ) : (
        <ApiPaneContext.Provider value={ctx}>
          <div className="api-toolbar">
            <div className="api-toolbar-context">
              <button type="button" className="btn-ghost btn-xs" title={treeHidden ? t("api.toolbar.showTree") : t("api.toolbar.hideTree")} onClick={() => setTreeHidden((h) => !h)}>
                {treeHidden ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
              </button>
              <span className="api-coll-name" title={info!.root}>
                {session.label || snapshot!.name}
              </span>
              {info!.drafts && <span className="api-badge">{t("api.toolbar.drafts")}</span>}
              {snapshot!.readOnly && <span className="db-ro-badge">{t("api.toolbar.readOnly")}</span>}
              <span className="api-toolbar-sep" />
              <select
                className={`text-input api-env-select ${protectedEnvs.has(environment) ? "protected" : ""}`}
                value={environment}
                title={`${environment || t("api.toolbar.noEnvironment")}\n${protectedEnvs.has(environment) ? t("api.env.protectedHint") : t("api.toolbar.environment")}`}
                style={envColor ? { borderLeft: `3px solid ${envColor}` } : undefined}
                onChange={(e) => setEnvironment(e.target.value)}
              >
                <option value="">{t("api.toolbar.noEnvironment")}</option>
                {snapshot!.environments.map((e) => (
                  <option key={e.path} value={e.name} className={protectedEnvs.has(e.name) ? "api-danger" : ""}>
                    {protectedEnvs.has(e.name) ? `⚠ ${e.name}` : e.name}
                  </option>
                ))}
              </select>
              <RoutePicker
                session={session}
                sessions={host?.sessions ?? []}
                openSessionIds={host?.openSessionIds ?? []}
                sshPanes={sshPanes}
                route={route}
                status={routeStatus}
                onChange={(r) => void changeRoute(r)}
                onSave={host && extras.isSavedSession(session.id) ? () => void saveRoute() : undefined}
              />
            </div>
            <div className="api-toolbar-actions">
              <div className="api-toolbar-group api-toolbar-request-actions">
                <ForwardsMenu
                  forwards={forwards}
                  onChanged={loadForwards}
                  toast={extras.onToast}
                  onSaveRule={(f) => void saveForwardRule(f.target)}
                  saveRuleBlocked={forwardRuleBlocked}
                />
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.runnerHint")} onClick={() => openTab({ kind: "runner" })}>
                  <Play size={13} /> <span className="api-toolbar-label">{t("api.toolbar.runner")}</span>
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.historyHint")} onClick={() => openTab({ kind: "history" })}>
                  <History size={13} />
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.import")} disabled={snapshot!.readOnly} onClick={() => setImportAt("")}>
                  <Download size={13} />
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.export")} onClick={() => setExporting(true)}>
                  <Upload size={13} />
                </button>
              </div>
              <div className="api-toolbar-group api-toolbar-data-actions">
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.environments")} onClick={() => openTab({ kind: "environments", env: environment || undefined })}>
                  <Layers size={13} /> <span className="api-toolbar-label">{t("api.toolbar.environments")}</span>
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.variablesHint")} onClick={() => openTab({ kind: "globals" })}>
                  <Variable size={13} /> <span className="api-toolbar-label">{t("api.toolbar.variables")}</span>
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.cookies")} onClick={() => openTab({ kind: "cookies" })}>
                  <Cookie size={13} /> <span className="api-toolbar-label">{t("api.toolbar.cookies")}</span>
                </button>
                <button type="button" className="btn-ghost btn-xs" title={t("api.toolbar.collectionSettings")} onClick={() => openTab({ kind: "collection" })}>
                  <Settings2 size={13} />
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  title={`${layout === "vertical" ? t("api.toolbar.layoutSide") : t("api.toolbar.layoutStack")}\n${t("apiUx.layout.narrow")}`}
                  onClick={() =>
                    setLayout((l) => {
                      const next = l === "vertical" ? "horizontal" : "vertical";
                      localStorage.setItem(LAYOUT_KEY, next);
                      return next;
                    })
                  }
                >
                  {layout === "vertical" ? <Columns2 size={13} /> : <Rows2 size={13} />}
                </button>
              </div>
            </div>
          </div>
          {trust && <TrustBanner trust={trust} onTrust={() => void trustCollection()} />}
          {snapshot!.error && (
            <div className="api-warn-strip">
              <AlertTriangle size={13} />
              <span>{snapshot!.error}</span>
            </div>
          )}
          <div className="db-pane-body api-pane-body">
            {!treeHidden && (
              <>
                <div className="db-side api-side" style={{ width: treeWidth }}>
                  <ApiTree activePath={activePath} onPathChanged={onPathChanged} onDeleted={onDeleted} />
                </div>
                <div className="db-vsplit" onMouseDown={startDrag} />
              </>
            )}
            <div className="db-main">
              <ApiTabStrip active={active} onNew={newRequest}>
                {tabs.map((tab) => {
                  const unsaved = tab.kind === "request" && Boolean(tab.draft);
                  return (
                    <div
                      key={tab.id}
                      className={`db-tab ${tab.id === active ? "active" : ""} ${unsaved ? "api-tab-unsaved" : ""}`}
                      onClick={() => setActive(tab.id)}
                      onAuxClick={(e) => e.button === 1 && void closeMany([tab.id])}
                      onContextMenu={(e) => tabMenu(e, tab)}
                      title={
                        unsaved
                          ? `${tabTitle(tab)}\n${t("apiUx.unsaved.tabHint")}`
                          : tab.kind === "request" || tab.kind === "folder"
                            ? `${tabTitle(tab)}\n${tab.path}`
                            : tabTitle(tab)
                      }
                    >
                      {tabIcon(tab)}
                      <span className="db-tab-title">{tabTitle(tab)}</span>
                      {unsaved && !dirty[tab.id] && <span className="api-tab-new">{t("apiUx.unsaved.badge")}</span>}
                      {dirty[tab.id] && <span className="db-tab-dirty">●</span>}
                      <button type="button" className="db-tab-close" title={tab.kind === "request" ? `${t("apiUx.tabs.close")} (Ctrl+W)` : t("apiUx.tabs.close")} onClick={(e) => (e.stopPropagation(), void closeMany([tab.id]))}>
                        <X size={11} />
                      </button>
                    </div>
                  );
                })}
              </ApiTabStrip>
              <div className="db-tab-body">
                {tabs.length === 0 && (
                  <div className="db-placeholder api-placeholder">
                    <span>{t("api.tabs.empty")}</span>
                    {newRequest && (
                      <button type="button" className="btn-primary btn-sm" onClick={newRequest}>
                        <Plus size={12} /> {t("api.tree.newHttp")}
                      </button>
                    )}
                  </div>
                )}
                {tabs.map((tab) => {
                  const shown = tab.id === active;
                  switch (tab.kind) {
                    case "request": {
                      const Editor = editorFor(tab.itemKind);
                      if (!Editor) {
                        return shown ? (
                          <div key={tab.id} className="db-placeholder">
                            <FileQuestion size={24} />
                            <span>{t("api.tree.unsupported")}</span>
                          </div>
                        ) : null;
                      }
                      const draft = tab.draft ? drafts.current.get(tab.draft) : undefined;
                      return (
                        <Editor
                          key={tab.id}
                          tabId={tab.id}
                          path={tab.path}
                          kind={tab.itemKind}
                          visible={shown}
                          onDirty={dirtyFor(tab.id)}
                          draft={draft}
                          onDraftChange={draft ? draftChangeFor(draft.id) : undefined}
                          rev={tab.rev}
                        />
                      );
                    }
                    case "environments":
                      return <EnvironmentsTab key={tab.id} tabId={tab.id} visible={shown} initialEnv={tab.env} onDirty={dirtyFor(tab.id)} />;
                    case "globals":
                      return <GlobalsTab key={tab.id} tabId={tab.id} visible={shown} onDirty={dirtyFor(tab.id)} />;
                    case "cookies":
                      return <CookiesTab key={tab.id} visible={shown} />;
                    case "collection":
                      return <FolderSettingsTab key={tab.id} mode="collection" tabId={tab.id} visible={shown} onDirty={dirtyFor(tab.id)} />;
                    case "folder":
                      return <FolderSettingsTab key={tab.id} mode="folder" path={tab.path} tabId={tab.id} visible={shown} onDirty={dirtyFor(tab.id)} />;
                    case "history":
                      return <HistoryTab key={tab.id} visible={shown} />;
                    case "runner":
                      return <RunnerTab key={tab.id} visible={shown} folder={tab.folder} />;
                  }
                })}
              </div>
            </div>
          </div>
          <ApiConsole store={consoleStore} />
          {code && <CodeDialog path={code.path} item={code.item} onClose={() => setCode(null)} />}
          {importAt !== null && <ImportDialog parent={importAt} onClose={() => setImportAt(null)} />}
          {exporting && <ExportDialog onClose={() => setExporting(false)} />}
          {saveDlg && (
            <SaveRequestDialog
              key={`${saveDlg.tabId ?? ""}:${saveDlg.path}:${saveDlg.mode}`}
              mode={saveDlg.mode}
              path={saveDlg.path}
              doc={saveDlg.doc as Json | undefined}
              unsaved={saveDlg.unsaved}
              settings={saveDlg.settings}
              defaultName={saveDlg.defaultName}
              defaultParent={saveDlg.defaultParent}
              drafts={info!.drafts}
              sessionName={info!.drafts ? t("api.toolbar.drafts") : session.label || snapshot!.name}
              destinations={(host?.sessions ?? []).filter((s) => s.protocol === "api" && s.id !== session.id)}
              onDone={(done) => finishSave(saveDlg, done)}
            />
          )}
        </ApiPaneContext.Provider>
      )}
    </div>
  );
};
