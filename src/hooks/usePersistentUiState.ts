import { useEffect, useRef, useState } from "react";
import { backend } from "../services/backend";
import { clampQuickBarRows } from "../utils/quickCommands";

export interface UiState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  quickBarOpen: boolean;
  /** Rows of chips the quick bar shows (dragged on its top edge). */
  quickBarRows: number;
  /** Collapsed sidebar sections ("recent", ...). */
  sidebarRecentOpen: boolean;
  /** Collapsed session group paths (`fullPath -> true`), restored on next start. */
  sidebarCollapsed: Record<string, boolean>;
  /** Side panels left open at exit, reopened on the next start. */
  senderOpen: boolean;
  historyOpen: boolean;
  filesOpen: boolean;
  monitorOpen: boolean;
  portForwardOpen: boolean;
  tmuxOpen: boolean;
}

export const UI_DEFAULTS: UiState = {
  sidebarOpen: true,
  sidebarWidth: 268,
  quickBarOpen: true,
  quickBarRows: 1,
  sidebarRecentOpen: true,
  sidebarCollapsed: {},
  senderOpen: false,
  historyOpen: false,
  filesOpen: false,
  monitorOpen: false,
  portForwardOpen: false,
  tmuxOpen: false,
};

/** Merges saved ui_state.json over the current state, keeping only well-typed values. */
export function mergeUiState(cur: UiState, saved: unknown): UiState {
  if (!saved || typeof saved !== "object") return cur;
  const src = saved as Record<string, unknown>;
  const next = { ...cur };
  for (const key of Object.keys(UI_DEFAULTS) as (keyof UiState)[]) {
    if (key === "sidebarWidth" || key === "quickBarRows" || key === "sidebarCollapsed") continue;
    if (typeof src[key] === "boolean") (next as Record<string, unknown>)[key] = src[key];
  }
  const width = Number(src.sidebarWidth);
  if (Number.isFinite(width) && width > 0) next.sidebarWidth = Math.min(480, Math.max(190, width));
  if (typeof src.quickBarRows === "number") next.quickBarRows = clampQuickBarRows(src.quickBarRows);
  if (src.sidebarCollapsed && typeof src.sidebarCollapsed === "object" && !Array.isArray(src.sidebarCollapsed)) {
    const collapsed: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(src.sidebarCollapsed as Record<string, unknown>)) {
      if (v === true) collapsed[k] = true;
    }
    next.sidebarCollapsed = collapsed;
  }
  return next;
}

/**
 * Layout chrome the user arranged (sidebar open / width, quick bar, side panels ...), kept in
 * ui_state.json. Only the main window persists it; other windows start from defaults, with the
 * session sidebar closed (a tab dragged out is mostly about the terminal).
 */
export function usePersistentUiState(persist: boolean) {
  const [ui, setUi] = useState<UiState>(() => (persist ? UI_DEFAULTS : { ...UI_DEFAULTS, sidebarOpen: false }));
  const loaded = useRef(!persist);

  useEffect(() => {
    if (!persist) return;
    void backend.loadDataFile<Partial<UiState>>("ui_state").then((saved) => {
      setUi((cur) => mergeUiState(cur, saved));
      loaded.current = true;
    });
  }, [persist]);

  useEffect(() => {
    if (!persist || !loaded.current) return;
    const timer = window.setTimeout(() => void backend.saveDataFile("ui_state", ui), 400);
    return () => window.clearTimeout(timer);
  }, [ui, persist]);

  const set = <K extends keyof UiState>(key: K) => (value: UiState[K] | ((prev: UiState[K]) => UiState[K])) =>
    setUi((cur) => ({
      ...cur,
      [key]: typeof value === "function" ? (value as (p: UiState[K]) => UiState[K])(cur[key]) : value,
    }));

  return {
    ui,
    setSidebarOpen: set("sidebarOpen"),
    setSidebarWidth: set("sidebarWidth"),
    setQuickBarOpen: set("quickBarOpen"),
    setQuickBarRows: set("quickBarRows"),
    setSidebarRecentOpen: set("sidebarRecentOpen"),
    setSidebarCollapsed: set("sidebarCollapsed"),
    setSenderOpen: set("senderOpen"),
    setHistoryOpen: set("historyOpen"),
    setFilesOpen: set("filesOpen"),
    setMonitorOpen: set("monitorOpen"),
    setPortForwardOpen: set("portForwardOpen"),
    setTmuxOpen: set("tmuxOpen"),
  };
}
