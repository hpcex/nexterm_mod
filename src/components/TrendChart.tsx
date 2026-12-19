import React, { useEffect, useMemo, useRef, useState } from "react";
import { MonitorVisible } from "../hooks/useServerMonitor";
import { useTranslation } from "react-i18next";
import { RotateCcw, X } from "lucide-react";

export interface TrendSeries {
  key: string;
  label: string;
  values: (number | null)[];
  /** CSS colour of the line, fill and swatch; defaults to the accent colour. */
  color?: string;
  /** Short tag before the value in the compact strip (↓ / ↑, R / W), so a pair is told apart without hovering. */
  mark?: string;
}

/** Sets `--tc`, which the line, area gradient, dot and swatch styles read. */
const tone = (s: TrendSeries) => ({ "--tc": s.color ?? "var(--accent)" }) as React.CSSProperties;

let chartSeq = 0;

function niceCeil(v: number): number {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return m * p;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour12: false });
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Line and closed area (down to `base`) for one series; missing samples split both into runs. */
function seriesPaths(
  values: (number | null)[],
  xAt: (i: number) => number | null,
  yOf: (v: number) => number,
  base: number,
): { line: string; area: string } {
  let line = "";
  let area = "";
  let run = "";
  let firstX = 0;
  let lastX = 0;
  const flush = () => {
    if (run) area += `M${firstX.toFixed(2)},${base} L${run}L${lastX.toFixed(2)},${base} Z `;
    run = "";
  };
  values.forEach((v, i) => {
    const x = v == null ? null : xAt(i);
    if (v == null || x == null) {
      flush();
      return;
    }
    const pt = `${x.toFixed(2)},${yOf(v).toFixed(2)} `;
    line += `${run ? "L" : "M"}${pt}`;
    if (!run) firstX = x;
    run += pt;
    lastX = x;
  });
  flush();
  return { line: line.trim(), area: area.trim() };
}

/** Vertical fade under each series' line, in that series' colour. */
const AreaGradients: React.FC<{ id: string; series: TrendSeries[] }> = ({ id, series }) => (
  <>
    {series.map((s, i) => (
      <linearGradient key={s.key} id={`${id}-${i}`} x1="0" y1="0" x2="0" y2="1" style={tone(s)}>
        <stop offset="0" className="tc-stop" />
        <stop offset="1" className="tc-stop end" />
      </linearGradient>
    ))}
  </>
);

/**
 * Large line chart with labelled axes: wheel zoom (around the cursor), drag to pan, double click
 * to reset and a hover readout.
 */
export const TrendChart: React.FC<{
  at: number[];
  series: TrendSeries[];
  /** Fixed upper bound (100 for percentages); omitted = scale to the visible data. */
  max?: number;
  fmt: (v: number) => string;
}> = ({ at, series, max, fmt }) => {
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const clipId = useRef(`tc${++chartSeq}`).current;
  const [w, setW] = useState(300);
  const H = 360;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setW(Math.max(120, el.clientWidth));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = at.length;
  const tmin = at[0] ?? 0;
  const tmax = at[n - 1] ?? 1;
  const full = Math.max(1, tmax - tmin);
  // `to === null` follows the newest sample, so a zoomed window keeps scrolling with live data.
  const [view, setView] = useState<{ span: number; to: number | null } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const span = view ? Math.min(view.span, full) : full;
  const to = view && view.to != null ? clamp(view.to, tmin + span, tmax) : tmax;
  const from = to - span;

  const top = useMemo(() => {
    if (max != null) return max;
    let m = 0;
    for (const s of series) {
      s.values.forEach((v, i) => {
        if (v != null && at[i] >= from - 1 && at[i] <= to + 1 && v > m) m = v;
      });
    }
    return niceCeil(m * 1.08);
  }, [series, at, from, to, max]);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const yLabels = yTicks.map((v) => fmt(v));
  const left = Math.max(...yLabels.map((l) => l.length)) * 5.6 + 10;
  const right = 8;
  const topM = 6;
  const bottom = 18;
  const pw = Math.max(10, w - left - right);
  const ph = Math.max(10, H - topM - bottom);
  const xOf = (time: number) => left + ((time - from) / span) * pw;
  const yOf = (v: number) => topM + ph - clamp(v / top, 0, 1) * ph;

  const paths = series.map((s) => seriesPaths(s.values, (i) => (at[i] == null ? null : xOf(at[i])), yOf, topM + ph));

  // Geometry for the native wheel listener (React's onWheel is passive and cannot preventDefault).
  const geo = useRef({ left, pw, from, span, full, tmin, tmax, n });
  geo.current = { left, pw, from, span, full, tmin, tmax, n };

  const apply = (nextSpan: number, nextTo: number) => {
    const g = geo.current;
    if (nextSpan >= g.full * 0.999) {
      setView(null);
      return;
    }
    const clampedTo = clamp(nextTo, g.tmin + nextSpan, g.tmax);
    setView({ span: nextSpan, to: clampedTo >= g.tmax - 0.5 ? null : clampedTo });
  };

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const g = geo.current;
      if (g.n < 3) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const frac = clamp((e.clientX - rect.left - g.left) / g.pw, 0, 1);
      const anchor = g.from + frac * g.span;
      const typical = g.full / Math.max(1, g.n - 1);
      const minSpan = Math.min(g.full, Math.max(typical * 4, 1000));
      const nextSpan = clamp(g.span * (e.deltaY < 0 ? 0.8 : 1.25), minSpan, g.full);
      // New window start = anchor - frac*nextSpan, so the sample under the cursor stays put.
      apply(nextSpan, anchor - frac * nextSpan + nextSpan);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const drag = useRef<{ x: number; to: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const localX = (e: React.MouseEvent) => e.clientX - (wrapRef.current?.getBoundingClientRect().left ?? 0);

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || span >= full) return;
    drag.current = { x: localX(e), to };
    setDragging(true);
  };
  const onMouseMove = (e: React.MouseEvent) => {
    if (n < 2) return;
    const px = localX(e);
    if (drag.current) {
      apply(span, drag.current.to - ((px - drag.current.x) / pw) * span);
      setHover(null);
      return;
    }
    const time = from + ((px - left) / pw) * span;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(at[i] - time);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    setHover(px >= left && px <= left + pw && best >= 0 ? best : null);
  };
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const xTickCount = Math.max(2, Math.floor(pw / 120));
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => i / xTickCount);

  if (n < 2) return <div ref={wrapRef} className="tc-wrap" style={{ height: H }} />;

  const hoverX = hover != null ? xOf(at[hover]) : 0;
  return (
    <div
      ref={wrapRef}
      className={`tc-wrap interactive${dragging ? " dragging" : ""}${span < full ? " zoomed" : ""}`}
      style={{ height: H }}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={endDrag}
      onMouseLeave={() => {
        endDrag();
        setHover(null);
      }}
      onDoubleClick={() => setView(null)}
    >
      <svg width={w} height={H} className="tc-svg">
        <defs>
          <clipPath id={clipId}>
            <rect x={left} y={topM} width={pw} height={ph} />
          </clipPath>
          <AreaGradients id={clipId} series={series} />
        </defs>
        {yTicks.map((v, i) => (
          <g key={i}>
            <line className="tc-grid" x1={left} x2={left + pw} y1={yOf(v)} y2={yOf(v)} />
            <text className="tc-axis" x={left - 5} y={yOf(v)} textAnchor="end" dominantBaseline="middle">
              {yLabels[i]}
            </text>
          </g>
        ))}
        {xTicks.map((f, i) => (
          <text
            key={i}
            className="tc-axis"
            x={left + f * pw}
            y={H - 4}
            textAnchor={f === 0 ? "start" : f === 1 ? "end" : "middle"}
          >
            {fmtTime(from + f * span)}
          </text>
        ))}
        <g clipPath={`url(#${clipId})`}>
          {series.map((s, i) => (
            <path key={s.key} className="tc-area" fill={`url(#${clipId}-${i})`} d={paths[i].area} />
          ))}
          {series.map((s, i) => (
            <path key={s.key} className="tc-line" style={tone(s)} d={paths[i].line} />
          ))}
        </g>
        {hover != null && (
          <g>
            <line className="tc-cross" x1={hoverX} x2={hoverX} y1={topM} y2={topM + ph} />
            {series.map((s) => {
              const v = s.values[hover];
              return v == null ? null : (
                <circle key={s.key} className="tc-dot" style={tone(s)} cx={hoverX} cy={yOf(v)} r={3.5} />
              );
            })}
          </g>
        )}
      </svg>
      {hover != null && (
        <div className="tc-tip" style={hoverX > w / 2 ? { right: w - hoverX + 12 } : { left: hoverX + 12 }}>
          <div className="tc-tip-time">{fmtTime(at[hover])}</div>
          {series.map((s) => (
            <div key={s.key} className="tc-tip-row">
              <span className="tc-swatch" style={tone(s)} />
              {s.label}
              <b className="mono">{s.values[hover] == null ? "-" : fmt(s.values[hover] as number)}</b>
            </div>
          ))}
        </div>
      )}
      {span < full && (
        <button type="button" className="tc-reset" onClick={() => setView(null)} title={t("monitor.trendReset")}>
          <RotateCcw size={12} /> {t("monitor.trendReset")}
        </button>
      )}
    </div>
  );
};

const Legend: React.FC<{ series: TrendSeries[] }> = ({ series }) =>
  series.length < 2 ? null : (
    <span className="tc-legend">
      {series.map((s) => (
        <span key={s.key}>
          <span className="tc-swatch" style={tone(s)} />
          {s.label}
        </span>
      ))}
    </span>
  );

/** Large, zoomable view of one metric. */
export const TrendDialog: React.FC<{
  title: string;
  at: number[];
  series: TrendSeries[];
  max?: number;
  fmt: (v: number) => string;
  onClose: () => void;
}> = ({ title, at, series, max, fmt, onClose }) => {
  const { t } = useTranslation();
  const visible = React.useContext(MonitorVisible);
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, visible]);

  const stats = series.map((s) => {
    const vals = s.values.filter((v): v is number => v != null);
    const last = [...s.values].reverse().find((v) => v != null) ?? null;
    return {
      s,
      last,
      min: vals.length ? Math.min(...vals) : null,
      max: vals.length ? Math.max(...vals) : null,
      avg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null,
    };
  });
  const f = (v: number | null) => (v == null ? "-" : fmt(v));

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-panel trend-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            {title}
            <span className="mon-heading-sub">{t("monitor.trendWindow", { n: at.length })}</span>
          </h3>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <Legend series={series} />
          <TrendChart at={at} series={series} max={max} fmt={fmt} />
          <p className="adv-hint">{t("monitor.trendHint")}</p>
          <table className="mon-table">
            <thead>
              <tr>
                <th />
                <th>{t("monitor.trendLatest")}</th>
                <th>{t("monitor.trendMin")}</th>
                <th>{t("monitor.trendAvg")}</th>
                <th>{t("monitor.trendMax")}</th>
              </tr>
            </thead>
            <tbody>
              {stats.map(({ s, last, min, avg, max: mx }) => (
                <tr key={s.key}>
                  <td>
                    <span className="tc-swatch" style={tone(s)} />
                    {s.label}
                  </td>
                  <td className="mono">{f(last)}</td>
                  <td className="mono">{f(min)}</td>
                  <td className="mono">{f(avg)}</td>
                  <td className="mono">{f(mx)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export interface TrendRow {
  key: string;
  title: string;
  series: TrendSeries[];
  max?: number;
  fmt: (v: number) => string;
}

/**
 * Compact overview of several metrics: one low row each, all on the same time axis. Hovering puts one
 * cursor through every row and shows the values at that time; clicking a row opens the large chart.
 */
export const TrendStrip: React.FC<{ at: number[]; rows: TrendRow[] }> = ({ at, rows }) => {
  const { t } = useTranslation();
  const [hover, setHover] = useState<number | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const gradId = useRef(`ts${++chartSeq}`).current;
  const plotRef = useRef<HTMLDivElement>(null);
  const n = at.length;
  const from = at[0] ?? 0;
  const span = Math.max(1, (at[n - 1] ?? 1) - from);
  const xOf = (time: number) => ((time - from) / span) * 100;
  // The history slides while the pointer rests, so keep the index inside it.
  const cursor = hover == null || n === 0 ? null : Math.min(hover, n - 1);
  const cursorX = cursor == null ? 0 : xOf(at[cursor]);

  const onMouseMove = (e: React.MouseEvent) => {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || n < 2) return;
    const time = from + clamp((e.clientX - rect.left) / rect.width, 0, 1) * span;
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(at[i] - time) < Math.abs(at[best] - time)) best = i;
    setHover(best);
  };

  const opened = rows.find((r) => r.key === openKey);
  return (
    <div className="mtr-block">
      <div onMouseMove={onMouseMove} onMouseLeave={() => setHover(null)}>
        {rows.map((row, ri) => {
          const peak = Math.max(0, ...row.series.flatMap((s) => s.values.map((v) => v ?? 0)));
          const top = row.max ?? niceCeil(peak * 1.08);
          const yOf = (v: number) => 100 - clamp(v / top, 0, 1) * 100;
          const paths = row.series.map((s) => seriesPaths(s.values, (i) => (at[i] == null ? null : xOf(at[i])), yOf, 100));
          const rowGrad = `${gradId}-${ri}`;
          return (
            <button
              key={row.key}
              type="button"
              className="mtr-row"
              aria-label={`${row.title}: ${t("monitor.trendExpand")}`}
              onClick={() => setOpenKey(row.key)}
            >
              <span className="mtr-label">
                <span>{row.title}</span>
                <span className="mtr-scale">0–{row.fmt(top)}</span>
              </span>
              <div className="mtr-plot" ref={ri === 0 ? plotRef : undefined}>
                <svg viewBox="0 0 100 100" preserveAspectRatio="none">
                  <defs>
                    <AreaGradients id={rowGrad} series={row.series} />
                  </defs>
                  <line className="tc-grid" x1={0} x2={100} y1={50} y2={50} />
                  {row.series.map((s, i) => (
                    <path key={s.key} className="tc-area" fill={`url(#${rowGrad}-${i})`} d={paths[i].area} />
                  ))}
                  {row.series.map((s, i) => (
                    <path key={s.key} className="tc-line" style={tone(s)} d={paths[i].line} />
                  ))}
                </svg>
                {cursor != null && <span className="mtr-cursor" style={{ left: `${cursorX}%` }} />}
              </div>
              <span className="mtr-values mono">
                {row.series.map((s) => {
                  const v = s.values[cursor ?? n - 1];
                  return (
                    <span key={s.key} title={s.label}>
                      {row.series.length > 1 && !s.mark && <span className="tc-swatch" style={tone(s)} />}
                      {s.mark && (
                        <span className="mtr-mark" style={tone(s)}>
                          {s.mark}
                        </span>
                      )}
                      {v == null ? "-" : row.fmt(v)}
                    </span>
                  );
                })}
              </span>
            </button>
          );
        })}
      </div>
      <div className="mtr-axis mono">
        {cursor != null ? (
          <span className="mtr-axis-cursor" style={{ left: `${clamp(cursorX, 18, 82)}%` }}>
            {fmtTime(at[cursor])}
          </span>
        ) : (
          <>
            <span>{fmtTime(from)}</span>
            <span>{fmtTime(from + span)}</span>
          </>
        )}
      </div>
      {opened && (
        <TrendDialog title={opened.title} at={at} series={opened.series} max={opened.max} fmt={opened.fmt} onClose={() => setOpenKey(null)} />
      )}
    </div>
  );
};
