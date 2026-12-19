import { createContext, useContext, useEffect, useState } from "react";
import { subscribeServerMonitor, type MonitorState } from "../services/serverMonitor";

/** A hidden dock keeps its subviews mounted without keeping their host requests active. */
export const MonitorVisible = createContext(true);

/** Load once on reveal or host change. Changing the interval leaves the displayed data intact. */
export function useMonitorPolling(
  key: string,
  refresh: (silent: boolean) => Promise<void>,
  intervalMs: number,
  canPoll?: { current: boolean }
) {
  const visible = useContext(MonitorVisible);
  useEffect(() => {
    if (visible) void refresh(false);
  }, [visible, key, refresh]);
  useEffect(() => {
    if (!visible || intervalMs <= 0) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && (!canPoll || canPoll.current)) void refresh(true);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [visible, key, intervalMs, refresh, canPoll]);
}

/** Pause this subscriber independently of background alerts. Keep the last sample of the same host. */
export function useServerMonitor(paneId: string | null, visible = true): MonitorState | null {
  const [sample, setSample] = useState<{ paneId: string; state: MonitorState } | null>(null);
  useEffect(() => {
    if (!paneId || !visible) return;
    return subscribeServerMonitor(paneId, (state) => {
      setSample((prev) => {
        if (state.status === "loading" && prev?.paneId === paneId && prev.state.status === "ok") {
          return { paneId, state: { ...prev.state, stale: true } };
        }
        return { paneId, state };
      });
    });
  }, [paneId, visible]);
  return sample?.paneId === paneId ? sample.state : null;
}
