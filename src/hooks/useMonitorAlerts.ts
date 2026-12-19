import { useEffect, useRef, useState } from "react";
import i18n from "../i18n";
import { backend } from "../services/backend";
import { subscribeServerMonitor } from "../services/serverMonitor";
import { alertLevel, evaluateAlerts, newlyCrossed, type AlertHit, type MonitorAlertSettings } from "../utils/monitorAlerts";

/**
 * Watch one host against the alert limits, even while the monitor panel is closed.
 * Returns the alert level for the monitor activity badge ("" / "warn" / "crit"). A system notification is
 * shown once when a metric crosses its limit, and again only after it has dropped below it.
 */
export function useMonitorAlerts(paneId: string | null, hostLabel: string, settings: MonitorAlertSettings): "" | "warn" | "crit" {
  const [level, setLevel] = useState<"" | "warn" | "crit">("");
  const prevRef = useRef<AlertHit[]>([]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const hostRef = useRef(hostLabel);
  hostRef.current = hostLabel;

  const { enabled, cpu, mem, disk } = settings;
  useEffect(() => {
    prevRef.current = [];
    setLevel("");
    if (!enabled || !paneId) return;
    return subscribeServerMonitor(paneId, (state) => {
      if (state.status !== "ok") return;
      const s = state.stats;
      const hits = evaluateAlerts(
        { cpuPercent: s.cpuPercent, memPercent: s.memPercent, disks: s.disks.map((d) => ({ mount: d.mount, percent: d.percent })) },
        settingsRef.current
      );
      const fresh = newlyCrossed(prevRef.current, hits);
      prevRef.current = hits;
      setLevel(alertLevel(hits));
      for (const hit of fresh) {
        const key = hit.key === "cpu" ? "monitor.alertNotifyCpu" : hit.key === "mem" ? "monitor.alertNotifyMem" : "monitor.alertNotifyDisk";
        const body = i18n.t(key, {
          host: hostRef.current,
          value: Math.round(hit.value),
          limit: hit.limit,
          mount: hit.detail ?? "",
        });
        void backend.showNotification(i18n.t("monitor.alertNotifyTitle"), body, `monitor-alert-${paneId}-${hit.key}`).catch(() => undefined);
      }
    });
  }, [paneId, enabled, cpu, mem, disk]);

  return enabled ? level : "";
}
