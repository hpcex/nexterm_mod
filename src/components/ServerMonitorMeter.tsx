import React from "react";

export const pct = (n: number | null) => (n == null ? "-" : `${Math.round(n)}%`);

/** Bar colour by load: calm, busy (70%), critical (90%). */
export function level(p: number | null): string {
  if (p == null) return "";
  return p >= 90 ? "crit" : p >= 70 ? "warn" : "";
}

export const Meter: React.FC<{ label: React.ReactNode; percent: number | null; detail: string }> = ({ label, percent, detail }) => (
  <div className="mon-meter">
    <div className="mon-meter-head">
      <span>{label}</span>
      <span className="mono">{detail}</span>
    </div>
    <div className="mon-bar">
      <div className={`mon-bar-fill ${level(percent)}`} style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }} />
    </div>
  </div>
);
