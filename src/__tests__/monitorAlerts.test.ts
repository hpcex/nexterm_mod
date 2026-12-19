import { describe, expect, it } from "vitest";
import {
  alertLevel,
  evaluateAlerts,
  MONITOR_ALERT_DEFAULTS,
  newlyCrossed,
  normalizeMonitorAlerts,
} from "../utils/monitorAlerts";
import { pushTrend, type TrendPoint } from "../services/serverMonitor";

const on = { ...MONITOR_ALERT_DEFAULTS, enabled: true };
const input = (cpu: number | null, mem: number, disks: { mount: string; percent: number }[] = []) => ({ cpuPercent: cpu, memPercent: mem, disks });

describe("monitor alerts", () => {
  it("is silent when disabled", () => {
    expect(evaluateAlerts(input(100, 100, [{ mount: "/", percent: 100 }]), MONITOR_ALERT_DEFAULTS)).toEqual([]);
  });

  it("reports metrics at or above their limit", () => {
    const hits = evaluateAlerts(input(91, 50, [{ mount: "/", percent: 40 }, { mount: "/data", percent: 95 }]), on);
    expect(hits.map((h) => h.key)).toEqual(["cpu", "disk"]);
    expect(hits[1].detail).toBe("/data");
    expect(evaluateAlerts(input(90, 90), on).map((h) => h.key)).toEqual(["cpu", "mem"]);
    expect(evaluateAlerts(input(89.9, 89.9), on)).toEqual([]);
  });

  it("ignores an unknown cpu", () => {
    expect(evaluateAlerts(input(null, 10), on)).toEqual([]);
  });

  it("notifies only for newly crossed metrics", () => {
    const a = evaluateAlerts(input(95, 10), on);
    const b = evaluateAlerts(input(96, 95), on);
    expect(newlyCrossed([], a).map((h) => h.key)).toEqual(["cpu"]);
    expect(newlyCrossed(a, b).map((h) => h.key)).toEqual(["mem"]);
    expect(newlyCrossed(b, b)).toEqual([]);
  });

  it("levels", () => {
    expect(alertLevel([])).toBe("");
    expect(alertLevel(evaluateAlerts(input(91, 10), on))).toBe("warn");
    expect(alertLevel(evaluateAlerts(input(96, 10), on))).toBe("crit");
    expect(alertLevel(evaluateAlerts(input(10, 99), on))).toBe("crit");
  });

  it("normalizes saved settings", () => {
    expect(normalizeMonitorAlerts(null)).toEqual(MONITOR_ALERT_DEFAULTS);
    expect(normalizeMonitorAlerts({ enabled: true, cpu: 500, mem: "x", disk: 0 })).toEqual({ enabled: true, cpu: 100, mem: 90, disk: 1 });
    expect(normalizeMonitorAlerts({ enabled: "yes" }).enabled).toBe(false);
  });
});

describe("trend history", () => {
  const pt = (n: number): TrendPoint => ({ at: n, cpu: n, mem: n, rx: null, tx: null, diskRead: null, diskWrite: null });

  it("appends without mutating and drops the oldest at capacity", () => {
    const a = [pt(1), pt(2)];
    const b = pushTrend(a, pt(3), 3);
    expect(a).toHaveLength(2);
    expect(b.map((p) => p.at)).toEqual([1, 2, 3]);
    expect(pushTrend(b, pt(4), 3).map((p) => p.at)).toEqual([2, 3, 4]);
  });
});
