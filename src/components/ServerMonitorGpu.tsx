import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { backend } from "../services/backend";
import { formatBytes } from "../utils/serverStats";
import { filterGpuProcesses, parseGpu, summarizeGpus, THERMAL_CRIT, THERMAL_WARN, type GpuCard } from "../utils/serverStatsExtra";
import { useHostText } from "./ServerMonitorExtras";
import { level, Meter, pct } from "./ServerMonitorMeter";

const mib = (n: number | null) => (n == null ? "-" : formatBytes(n * 1048576));
const share = (used: number | null, total: number | null) => (used != null && total ? (used / total) * 100 : null);
const degrees = (c: number | null) => (c == null ? "-" : `${Math.round(c)}°C`);
const heat = (c: number | null) => (c == null ? "" : c >= THERMAL_CRIT ? "crit" : c >= THERMAL_WARN ? "warn" : "");

const Tile: React.FC<{ label: string; value: string; sub?: string; tone?: string }> = ({ label, value, sub, tone = "" }) => (
  <div className={`mon-tile ${tone}`}>
    <span>{label}</span>
    <b className="mono">{value}</b>
    {sub && <span className="mono">{sub}</span>}
  </div>
);

const Card: React.FC<{ card: GpuCard; open: boolean; onToggle: () => void }> = ({ card: g, open, onToggle }) => {
  const { t } = useTranslation();
  const memPercent = share(g.memUsed, g.memTotal);
  return (
    <div className={`mon-docker-card ${open ? "expanded" : ""}`} onClick={onToggle}>
      <div className="mon-docker-head">
        <button
          type="button"
          className="mon-tree-fold"
          aria-expanded={open}
          title={open ? t("monitor.gpuCollapse") : t("monitor.gpuExpand")}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        <span className="mono mon-gpu-index">#{g.index}</span>
        <span className="mon-docker-name" title={g.name}>{g.name}</span>
        <span className="mon-docker-state mono" title={t("monitor.gpuPstate")}>{g.pstate || "-"}</span>
      </div>
      <div className="mon-gpu-bars" title={`${t("monitor.gpuMem")}: ${pct(memPercent)}`}>
        <Meter label={t("monitor.gpuUtil")} percent={g.utilPercent} detail={pct(g.utilPercent)} />
        <Meter label={t("monitor.gpuMem")} percent={memPercent} detail={`${mib(g.memUsed)} / ${mib(g.memTotal)}`} />
      </div>
      {open && (
        <div className="mon-kv mon-gpu-detail" onClick={(e) => e.stopPropagation()}>
          <span>UUID</span>
          <span className="mono">{g.uuid}</span>
          <span>{t("monitor.thermal")}</span>
          <span className="mono">{degrees(g.celsius)}</span>
          <span>{t("monitor.gpuPower")}</span>
          <span className="mono">
            {g.powerW == null ? "-" : `${g.powerW.toFixed(0)} W`}
            {g.powerLimitW != null && ` / ${g.powerLimitW.toFixed(0)} W`}
          </span>
          <span>{t("monitor.gpuFan")}</span>
          <span className="mono">{pct(g.fanPercent)}</span>
          <span>{t("monitor.gpuMemFree")}</span>
          <span className="mono">{mib(g.memFree)}</span>
        </div>
      )}
    </div>
  );
};

/** NVIDIA cards and the processes computing on them. */
export const GpuView: React.FC<{ paneId: string; intervalMs: number }> = ({ paneId, intervalMs }) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [openCards, setOpenCards] = useState<Set<number>>(() => new Set());
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsGpu(paneId), paneId, intervalMs, 0);
  const gpu = useMemo(() => (text == null ? null : parseGpu(text)), [text]);
  const sum = useMemo(() => summarizeGpus(gpu?.cards ?? []), [gpu]);
  const procs = useMemo(() => filterGpuProcesses(gpu?.processes ?? [], query), [gpu, query]);

  const toggle = (index: number) =>
    setOpenCards((prev) => {
      const next = new Set(prev);
      if (!next.delete(index)) next.add(index);
      return next;
    });

  const memPercent = share(sum.memUsed, sum.memTotal);
  return (
    <div className="mon-subview">
      <div className="mon-summary-bar">
        <span>
          {t("monitor.gpuDriver")} <b className="mono">{gpu?.driver || "-"}</b>
          {" · "}CUDA <b className="mono">{gpu?.cuda || "-"}</b>
        </span>
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading}>
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>
      </div>
      {error && <p className="adv-hint">{error}</p>}
      {!gpu ? (
        !error && <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : gpu.status === "error" ? (
        <div className="side-panel-empty">
          {t("monitor.gpuError")}
          <div className="mon-detail-cmd mono">{gpu.error}</div>
        </div>
      ) : gpu.cards.length === 0 ? (
        <div className="side-panel-empty">{t("monitor.gpuNone")}</div>
      ) : (
        <div className="mon-scroll">
          <div className="mon-tiles">
            <Tile label={t("monitor.gpuCount")} value={String(sum.count)} />
            <Tile label={t("monitor.gpuMaxUtil")} value={pct(sum.maxUtil)} tone={level(sum.maxUtil)} />
            <Tile label={t("monitor.gpuMaxTemp")} value={degrees(sum.maxCelsius)} tone={heat(sum.maxCelsius)} />
            <Tile
              label={t("monitor.gpuMem")}
              value={pct(memPercent)}
              sub={`${mib(sum.memUsed)} / ${mib(sum.memTotal)}`}
              tone={level(memPercent)}
            />
          </div>
          <div className="mon-card-list">
            {gpu.cards.map((g) => (
              <Card key={g.index} card={g} open={openCards.has(g.index)} onToggle={() => toggle(g.index)} />
            ))}
          </div>
          <section className="mon-section-card">
            <h4 className="section-heading">
              {t("monitor.gpuProcs")}
              <span className="mon-heading-sub">
                {query.trim() ? `${procs.length} / ${gpu.processes.length}` : gpu.processes.length}
              </span>
            </h4>
            <div className="mon-tools">
              <input
                className="text-input input-sm"
                placeholder={t("monitor.gpuProcFilter")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {procs.length === 0 ? (
              <p className="adv-hint">{query.trim() ? t("monitor.procEmpty") : t("monitor.gpuProcNone")}</p>
            ) : (
              <table className="mon-table mon-gpu-procs">
                <colgroup>
                  <col style={{ width: 58 }} />
                  <col style={{ width: 32 }} />
                  <col style={{ width: 58 }} />
                  <col />
                  <col style={{ width: 66 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>PID</th>
                    <th>GPU</th>
                    <th>{t("monitor.procUser")}</th>
                    <th>{t("monitor.procName")}</th>
                    <th>{t("monitor.gpuMem")} ▼</th>
                  </tr>
                </thead>
                <tbody>
                  {procs.map((p) => (
                    <tr key={`${p.gpu}-${p.pid}`}>
                      <td className="mono">{p.pid}</td>
                      <td className="mono">{p.gpu < 0 ? "-" : p.gpu}</td>
                      <td title={p.user}>{p.user}</td>
                      <td className="mono" title={p.name}>{p.name.split("/").pop() || p.name}</td>
                      <td className="mono">{mib(p.memUsed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
