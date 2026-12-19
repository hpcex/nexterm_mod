/**
 * Threshold alerts of the server monitor: pure helpers (which metric is over its limit, and which
 * ones just crossed it) plus the persisted settings shape.
 */

export interface MonitorAlertSettings {
  enabled: boolean;
  /** Percent, 1-100. */
  cpu: number;
  mem: number;
  disk: number;
}

export const MONITOR_ALERT_DEFAULTS: MonitorAlertSettings = { enabled: false, cpu: 90, mem: 90, disk: 90 };

export const MONITOR_ALERT_CHOICES = [70, 80, 85, 90, 95] as const;

function clampPercent(n: unknown, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(100, Math.max(1, Math.round(v)));
}

/** Well-typed settings from whatever was saved. */
export function normalizeMonitorAlerts(raw: unknown): MonitorAlertSettings {
  if (!raw || typeof raw !== "object") return { ...MONITOR_ALERT_DEFAULTS };
  const src = raw as Record<string, unknown>;
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : MONITOR_ALERT_DEFAULTS.enabled,
    cpu: clampPercent(src.cpu, MONITOR_ALERT_DEFAULTS.cpu),
    mem: clampPercent(src.mem, MONITOR_ALERT_DEFAULTS.mem),
    disk: clampPercent(src.disk, MONITOR_ALERT_DEFAULTS.disk),
  };
}

export type AlertKey = "cpu" | "mem" | "disk";

export interface AlertHit {
  key: AlertKey;
  /** Current value, percent. */
  value: number;
  limit: number;
  /** Disk only: the mount point that is full. */
  detail?: string;
}

export interface AlertInput {
  cpuPercent: number | null;
  memPercent: number;
  disks: { mount: string; percent: number }[];
}

/** Metrics at or above their limit (disk: the fullest mount). Empty when alerts are off. */
export function evaluateAlerts(input: AlertInput, settings: MonitorAlertSettings): AlertHit[] {
  if (!settings.enabled) return [];
  const hits: AlertHit[] = [];
  if (input.cpuPercent != null && input.cpuPercent >= settings.cpu) hits.push({ key: "cpu", value: input.cpuPercent, limit: settings.cpu });
  if (input.memPercent >= settings.mem) hits.push({ key: "mem", value: input.memPercent, limit: settings.mem });
  const fullest = input.disks.reduce<{ mount: string; percent: number } | null>((a, d) => (!a || d.percent > a.percent ? d : a), null);
  if (fullest && fullest.percent >= settings.disk) hits.push({ key: "disk", value: fullest.percent, limit: settings.disk, detail: fullest.mount });
  return hits;
}

/** Keys that are over the limit now but were not in the previous evaluation: the ones to notify about. */
export function newlyCrossed(prev: readonly AlertHit[], cur: readonly AlertHit[]): AlertHit[] {
  const before = new Set(prev.map((h) => h.key));
  return cur.filter((h) => !before.has(h.key));
}

/** "crit" when the worst hit is 5+ points past its limit or at 98%+, else "warn"; "" without hits. */
export function alertLevel(hits: readonly AlertHit[]): "" | "warn" | "crit" {
  if (hits.length === 0) return "";
  return hits.some((h) => h.value >= 98 || h.value >= h.limit + 5) ? "crit" : "warn";
}
