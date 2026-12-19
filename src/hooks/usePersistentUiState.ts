import { useCallback, useEffect, useRef, useState } from "react";
import { backend } from "../services/backend";
import { clampQuickBarRows } from "../utils/quickCommands";
import { MONITOR_ALERT_DEFAULTS, normalizeMonitorAlerts, type MonitorAlertSettings } from "../utils/monitorAlerts";
import {
  addPanels, defaultSidebarLayout, migrateSidebarLayout, restoreSidebarLayout, type SidebarLayout,
} from "../utils/sidebarLayout";

export interface UiState {
  sidebarLayout: SidebarLayout;
  agentTasks: boolean;
  quickBarOpen: boolean;
  /** Rows of chips the quick bar shows (dragged on its top edge). */
  quickBarRows: number;
  sidebarRecentOpen: boolean;
  sidebarFrequentOpen: boolean;
  collapsedSessionPaths: string[];
  /** Refresh interval in ms. 0 = paused (manual refresh only). */
  monitorIntervalMs: number;
  monitorAlerts: MonitorAlertSettings;
}

/** Refresh intervals offered by the monitor panel (ms). */
export const MONITOR_INTERVAL_CHOICES = [1000, 2000, 3000, 5000, 10000, 30000, 0] as const;
export const MONITOR_INTERVAL_DEFAULT = 3000;

export function normalizeMonitorInterval(n: unknown): number {
  const ms = Number(n);
  if (!Number.isFinite(ms)) return MONITOR_INTERVAL_DEFAULT;
  return (MONITOR_INTERVAL_CHOICES as readonly number[]).includes(ms) ? ms : MONITOR_INTERVAL_DEFAULT;
}

export const UI_DEFAULTS: UiState = {
  sidebarLayout: defaultSidebarLayout(),
  agentTasks: false,
  quickBarOpen: true,
  quickBarRows: 1,
  sidebarRecentOpen: true,
  sidebarFrequentOpen: true,
  collapsedSessionPaths: [],
  monitorIntervalMs: MONITOR_INTERVAL_DEFAULT,
  monitorAlerts: MONITOR_ALERT_DEFAULTS,
};

/** Merges saved ui_state.json over the current state, keeping only well-typed values. */
export function mergeUiState(cur: UiState, saved: unknown): UiState {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return cur;
  const src = saved as Record<string, unknown>;
  const next = { ...cur };
  for (const key of ["quickBarOpen", "sidebarRecentOpen", "sidebarFrequentOpen", "agentTasks"] as const) {
    if (typeof src[key] === "boolean") next[key] = src[key];
  }
  if (Array.isArray(src.collapsedSessionPaths)) {
    const paths = src.collapsedSessionPaths.filter((p): p is string => typeof p === "string" && !!p.trim());
    next.collapsedSessionPaths = [...new Set(paths)];
  } else if (src.sidebarCollapsed && typeof src.sidebarCollapsed === "object" && !Array.isArray(src.sidebarCollapsed)) {
    const paths = Object.entries(src.sidebarCollapsed as Record<string, unknown>)
      .filter(([k, v]) => v === true && !!k.trim())
      .map(([k]) => k);
    next.collapsedSessionPaths = [...new Set(paths)];
  }
  if (typeof src.quickBarRows === "number") next.quickBarRows = clampQuickBarRows(src.quickBarRows);
  if (src.monitorIntervalMs != null) next.monitorIntervalMs = normalizeMonitorInterval(src.monitorIntervalMs);
  if (src.monitorAlerts != null) next.monitorAlerts = normalizeMonitorAlerts(src.monitorAlerts);
  const layout = src.sidebarLayout == null ? migrateSidebarLayout(src) : restoreSidebarLayout(src.sidebarLayout);
  // Plugins and UI state load independently. Keep views registered before the read completed.
  const current = cur.sidebarLayout;
  next.sidebarLayout = addPanels(layout, [...current.left.groups, ...current.right.groups].flatMap((g) => g.panels));
  return next;
}

/** Only the main window persists the layout. Detached tab windows start with both docks closed. */
export function usePersistentUiState(persist: boolean) {
  const [ui, setUi] = useState<UiState>(() => {
    if (persist) return UI_DEFAULTS;
    const sidebarLayout = defaultSidebarLayout();
    sidebarLayout.left.open = false;
    return { ...UI_DEFAULTS, sidebarLayout };
  });
  const loaded = useRef(!persist);

  useEffect(() => {
    if (!persist) return;
    let cancelled = false;
    void backend.loadDataFile<Partial<UiState>>("ui_state").catch(() => null).then((saved) => {
      if (cancelled) return;
      loaded.current = true;
      setUi((cur) => mergeUiState(cur, saved));
    });
    return () => { cancelled = true; };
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

  const setSidebarLayout = useCallback((value: SidebarLayout | ((prev: SidebarLayout) => SidebarLayout)) =>
    setUi((cur) => {
      const sidebarLayout = typeof value === "function" ? value(cur.sidebarLayout) : value;
      return sidebarLayout === cur.sidebarLayout ? cur : { ...cur, sidebarLayout };
    }), []);

  return {
    ui,
    setSidebarLayout,
    setAgentTasks: set("agentTasks"),
    setQuickBarOpen: set("quickBarOpen"),
    setQuickBarRows: set("quickBarRows"),
    setSidebarRecentOpen: set("sidebarRecentOpen"),
    setSidebarFrequentOpen: set("sidebarFrequentOpen"),
    setCollapsedSessionPaths: set("collapsedSessionPaths"),
    setMonitorIntervalMs: set("monitorIntervalMs"),
    setMonitorAlerts: set("monitorAlerts"),
  };
}
