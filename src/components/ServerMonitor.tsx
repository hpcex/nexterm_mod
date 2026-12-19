import { DockHeader } from "./sidebar/DockHeader";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlignLeft, Bell, BellOff, ChevronDown, ChevronRight, ListTree, RefreshCw, SlidersHorizontal, Timer } from "lucide-react";
import { backend, isTauriRuntime } from "../services/backend";
import { MonitorVisible, useMonitorPolling, useServerMonitor } from "../hooks/useServerMonitor";
import { setMonitorInterval, type MonitorState, type TrendPoint } from "../services/serverMonitor";
import {
  flattenProcessTree,
  formatBytes,
  formatRate,
  formatServerUptime,
  parseServerProcesses,
  sortProcesses,
  type ProcessSortKey,
  type ServerProcess,
  type ServerStats,
  processHeat,
} from "../utils/serverStats";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { DockerView } from "./ServerMonitorDocker";
import { LoginsView, PortsView, ServicesView, SignalDialog } from "./ServerMonitorExtras";
import { GpuView } from "./ServerMonitorGpu";
import { HardwareView } from "./ServerMonitorHardware";
import { level, Meter, pct } from "./ServerMonitorMeter";
import { TrendStrip } from "./TrendChart";
import { groupThermal, keyThermal, THERMAL_CRIT, THERMAL_WARN, type ThermalReading } from "../utils/serverStatsExtra";
import { confirmAsk } from "../utils/confirm";
import { MONITOR_ALERT_CHOICES, type MonitorAlertSettings } from "../utils/monitorAlerts";
import { MONITOR_INTERVAL_CHOICES } from "../hooks/usePersistentUiState";
import type { ServiceLinks } from "../services/serviceLinks";

/** A connected SSH tab whose host can be monitored. */
export interface MonitorTarget {
  paneId: string;
  title: string;
  summary: string;
}

type MonitorTab = "overview" | "hardware" | "processes" | "docker" | "gpu" | "ports" | "services" | "logins";



/** One small cell per core: fill height = busy share, colour = calm / busy / critical. */
const CoreGrid: React.FC<{ percents: (number | null)[] }> = ({ percents }) => {
  const { t } = useTranslation();
  // Many cores: smaller cells and no number labels (the tooltip still has them).
  const dense = percents.length > 32;
  return (
    <div className={`mon-cores${dense ? " dense" : ""}`}>
      {percents.map((p, i) => (
        <div key={i} className="mon-core" title={`${t("monitor.coreN", { n: i })}: ${pct(p)}`}>
          <div className={`mon-core-fill ${level(p)}`} style={{ height: `${Math.min(100, Math.max(0, p ?? 0))}%` }} />
          {!dense && <span className="mon-core-num">{i}</span>}
        </div>
      ))}
    </div>
  );
};

const heat = (c: number) => (c >= THERMAL_CRIT ? "crit" : c >= THERMAL_WARN ? "warn" : "");

/** Key temperatures as chips; expanded, every sensor as a small cell grouped by chip (like the CPU cores). */
const ThermalSection: React.FC<{ readings: ThermalReading[] }> = ({ readings }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const key = keyThermal(readings);
  const expandable = readings.length > key.length;
  return (
    <section className="mon-section-card">
      <h4 className="section-heading">
        {expandable ? (
          <button type="button" className="mon-meter-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {t("monitor.thermal")}
          </button>
        ) : (
          t("monitor.thermal")
        )}
        {expandable && <span className="mon-heading-sub">{t("monitor.thermalCount", { n: readings.length })}</span>}
      </h4>
      <div className="mon-chip-row">
        {key.map(({ kind, reading: r }) => (
          <span key={r.label} className={`mon-stat ${heat(r.celsius)}`} title={r.label}>
            {kind ? t(`monitor.thermalKind.${kind}`) : r.label.replace(/^hwmon:/, "")} <b className="mono">{r.celsius.toFixed(0)}°C</b>
          </span>
        ))}
      </div>
      {open && expandable && (
        <div className="mon-therm">
          {groupThermal(readings).map((g) => (
            <React.Fragment key={g.chip}>
              <span className="mon-therm-chip mono" title={g.chip || t("monitor.thermalZones")}>
                {g.chip || t("monitor.thermalZones")}
              </span>
              <div className="mon-cores">
                {g.items.map((r, i) => (
                  <div key={i} className="mon-core" title={`${r.channel}: ${r.celsius.toFixed(1)}°C`}>
                    <div className={`mon-core-fill ${heat(r.celsius)}`} style={{ height: `${Math.min(100, r.celsius)}%` }} />
                    <span className="mon-core-num">{Math.round(r.celsius)}</span>
                  </div>
                ))}
              </div>
            </React.Fragment>
          ))}
        </div>
      )}
    </section>
  );
};

const TRENDS_KEY = "nexterm.monitor.trends";

/** One hue per metric so neighbouring rows of the trend strip are told apart at a glance. */
const TREND_COLORS = {
  cpu: "#3b9eff",
  mem: "#a371f7",
  rx: "#1fb5c9",
  tx: "#2fbf71",
  read: "#f08c2e",
  write: "#e5577a",
};

const StatsView: React.FC<{ s: ServerStats; stale: boolean; history: TrendPoint[] }> = ({ s, stale, history }) => {
  const { t } = useTranslation();
  const [coresOpen, setCoresOpen] = useState(false);
  // Remembered on this computer: the overview is remounted on every tab switch.
  const [trendsOpen, setTrendsOpen] = useState(() => {
    try {
      return localStorage.getItem(TRENDS_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const toggleTrends = () => {
    setTrendsOpen(!trendsOpen);
    try {
      localStorage.setItem(TRENDS_KEY, trendsOpen ? "0" : "1");
    } catch {
      /* storage unavailable: just not remembered */
    }
  };
  const hasCores = s.corePercents.length > 1;
  const at = history.map((h) => h.at);
  const fmtPct = (v: number) => `${Math.round(v * 10) / 10}%`;
  const fmtRate = (v: number) => formatRate(v);
  const nics = s.nics.filter((n) => !n.virtual);
  const shownNics = nics.length ? nics : s.nics.filter((n) => n.name !== "lo");
  return (
    <div className="mon-scroll">
      {stale && <p className="adv-hint">{t("monitor.stale")}</p>}
      <section className="mon-section-card">
        {s.battery && (
          <Meter
            label={t("monitor.battery")}
            percent={100 - s.battery.level}
            detail={`${s.battery.level}% · ${t(`monitor.batteryStatus.${s.battery.status.replace(/ /g, "_")}`)}${
              s.battery.plugged ? ` · ${s.battery.plugged}` : ""
            }${s.battery.temperature != null ? ` · ${s.battery.temperature.toFixed(1)}°C` : ""}`}
          />
        )}
        <Meter
          label={
            hasCores ? (
              <button
                type="button"
                className="mon-meter-toggle"
                onClick={() => setCoresOpen((v) => !v)}
                title={coresOpen ? t("monitor.coresCollapse") : t("monitor.coresExpand")}
                aria-expanded={coresOpen}
              >
                {coresOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                {t("monitor.cpu")}
              </button>
            ) : (
              t("monitor.cpu")
            )
          }
          percent={s.cpuPercent}
          detail={`${pct(s.cpuPercent)}${s.cores ? ` · ${t("monitor.cores", { count: s.cores })}` : ""}`}
        />
        {hasCores && coresOpen && <CoreGrid percents={s.corePercents} />}
        <Meter label={t("monitor.memory")} percent={s.memPercent} detail={`${formatBytes(s.memUsed)} / ${formatBytes(s.memTotal)}`} />
        {s.swapTotal > 0 && (
          <Meter label={t("monitor.swap")} percent={s.swapPercent} detail={`${formatBytes(s.swapUsed)} / ${formatBytes(s.swapTotal)}`} />
        )}
        <div className="mon-kv">
          <span>{t("monitor.load")}</span>
          <span className="mono">{s.load ? s.load.map((n) => n.toFixed(2)).join("  ") : "-"}</span>
          <span>{t("monitor.uptime")}</span>
          <span className="mono">{formatServerUptime(s.uptime)}</span>
        </div>
      </section>

      {history.length >= 2 && (
        <section className="mon-section-card">
          <h4 className="section-heading">
            <button type="button" className="mon-meter-toggle" aria-expanded={trendsOpen} onClick={toggleTrends}>
              {trendsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {t("monitor.trendTitle")}
            </button>
            {trendsOpen && <span className="mon-heading-sub">{t("monitor.trendClickHint")}</span>}
          </h4>
          {trendsOpen && (
            <TrendStrip
              at={at}
              rows={[
                {
                  key: "cpu",
                  title: t("monitor.trendCpu"),
                  max: 100,
                  fmt: fmtPct,
                  series: [{ key: "cpu", label: t("monitor.trendCpu"), values: history.map((h) => h.cpu), color: TREND_COLORS.cpu }],
                },
                {
                  key: "mem",
                  title: t("monitor.trendMem"),
                  max: 100,
                  fmt: fmtPct,
                  series: [{ key: "mem", label: t("monitor.trendMem"), values: history.map((h) => h.mem), color: TREND_COLORS.mem }],
                },
                {
                  key: "net",
                  title: t("monitor.trendNet"),
                  fmt: fmtRate,
                  series: [
                    { key: "rx", label: t("monitor.trendRx"), values: history.map((h) => h.rx), color: TREND_COLORS.rx, mark: "↓" },
                    { key: "tx", label: t("monitor.trendTx"), values: history.map((h) => h.tx), color: TREND_COLORS.tx, mark: "↑" },
                  ],
                },
                {
                  key: "disk",
                  title: t("monitor.trendDisk"),
                  fmt: fmtRate,
                  series: [
                    { key: "dr", label: t("monitor.trendRead"), values: history.map((h) => h.diskRead), color: TREND_COLORS.read, mark: t("monitor.trendReadMark") },
                    { key: "dw", label: t("monitor.trendWrite"), values: history.map((h) => h.diskWrite), color: TREND_COLORS.write, mark: t("monitor.trendWriteMark") },
                  ],
                },
              ]}
            />
          )}
        </section>
      )}

      <section className="mon-section-card">
        <h4 className="section-heading">{t("monitor.network")}</h4>
        {shownNics.length === 0 ? (
          <p className="adv-hint">-</p>
        ) : (
          <table className="mon-table mon-rates">
            <thead>
              <tr>
                <th>{t("monitor.nic")}</th>
                <th>↓ {t("monitor.rx")}</th>
                <th>↑ {t("monitor.tx")}</th>
              </tr>
            </thead>
            <tbody>
              {shownNics.map((n) => (
                <tr key={n.name} title={t("monitor.nicTotal", { rx: formatBytes(n.rxTotal), tx: formatBytes(n.txTotal) })}>
                  <td className="mono">{n.name}</td>
                  <td className="mono">{formatRate(n.rxRate)}</td>
                  <td className="mono">{formatRate(n.txRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="mon-section-card">
        <h4 className="section-heading">{t("monitor.disks")}</h4>
        {s.disks.length === 0 ? (
          <p className="adv-hint">-</p>
        ) : (
          s.disks.map((d) => (
            <div key={`${d.filesystem}-${d.mount}`} title={d.filesystem}>
              <Meter
                label={d.mount}
                percent={d.percent}
                detail={`${formatBytes(d.used)} / ${formatBytes(d.size)} · ${d.percent}%`}
              />
            </div>
          ))
        )}
      </section>

      {s.diskIo.length > 0 && (
        <section className="mon-section-card">
          <h4 className="section-heading">{t("monitor.diskIo")}</h4>
          <table className="mon-table mon-rates">
            <thead>
              <tr>
                <th>{t("monitor.disks")}</th>
                <th>{t("monitor.diskRead")}</th>
                <th>{t("monitor.diskWrite")}</th>
                <th>%</th>
              </tr>
            </thead>
            <tbody>
              {s.diskIo.map((d) => (
                <tr key={d.device}>
                  <td className="mono">{d.device}</td>
                  <td className="mono">{formatRate(d.readRate)}</td>
                  <td className="mono">{formatRate(d.writeRate)}</td>
                  <td className="mono" title={d.busyPercent != null ? t("monitor.diskBusy", { p: Math.round(d.busyPercent) }) : undefined}>
                    {pct(d.busyPercent)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {s.tcp && (
        <section className="mon-section-card">
          <h4 className="section-heading">
            {t("monitor.tcp")}
            <span className="mon-heading-sub">{t("monitor.tcpTotal", { n: s.tcp.total })}</span>
          </h4>
          <div className="mon-chip-row">
            <span className="mon-stat" title="ESTABLISHED">{t("monitor.tcpEstablished")} <b className="mono">{s.tcp.established}</b></span>
            <span className="mon-stat" title="LISTEN">{t("monitor.tcpListen")} <b className="mono">{s.tcp.listen}</b></span>
            <span className={`mon-stat${s.tcp.timeWait > 5000 ? " warn" : ""}`}>{t("monitor.tcpTimeWait")} <b className="mono">{s.tcp.timeWait}</b></span>
            <span className={`mon-stat${s.tcp.closeWait > 200 ? " warn" : ""}`}>{t("monitor.tcpCloseWait")} <b className="mono">{s.tcp.closeWait}</b></span>
            <span className="mon-stat">{t("monitor.tcpOther")} <b className="mono">{s.tcp.synSent + s.tcp.synRecv + s.tcp.finWait + s.tcp.other}</b></span>
          </div>
        </section>
      )}

      {s.thermal.length > 0 && <ThermalSection readings={s.thermal} />}
    </div>
  );
};

/** Indentation + fold marker of one tree row. */
const TreeIndent: React.FC<{ depth: number; children: number; collapsed: boolean; onToggle: () => void }> = ({
  depth,
  children,
  collapsed,
  onToggle,
}) => {
  const { t } = useTranslation();
  return (
    <span className="mon-tree-indent" style={{ paddingLeft: Math.min(depth, 8) * 10 }}>
      {children > 0 ? (
        <button
          type="button"
          className="mon-tree-fold"
          title={t("monitor.procCollapse")}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
        </button>
      ) : (
        <span className="mon-tree-fold" />
      )}
    </span>
  );
};

const ProcessesView: React.FC<{ paneId: string; intervalMs: number }> = ({ paneId, intervalMs }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [procs, setProcs] = useState<ServerProcess[] | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProcessSortKey>("cpu");
  /** cpu / rss: biggest first when true; pid / name: Z-A when true. */
  const [desc, setDesc] = useState(true);
  const [tree, setTree] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [signalFor, setSignalFor] = useState<ServerProcess | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expandedPid, setExpandedPid] = useState<number | null>(null);
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  /** Show the full command line in the list instead of the executable name. */
  const [showCmd, setShowCmd] = useState(true);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);

  const refresh = useCallback(
    async (silent = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const mine = ++seqRef.current;
      if (!silent) setLoading(true);
      try {
        const raw = await backend.serverStatsProcesses(paneId);
        if (mine !== seqRef.current) return;
        setProcs(parseServerProcesses(raw));
        setError("");
      } catch (e) {
        if (mine === seqRef.current) setError(String(e));
      } finally {
        if (mine === seqRef.current) {
          inFlightRef.current = false;
          setLoading(false);
        }
      }
    },
    [paneId]
  );

  useEffect(() => {
    seqRef.current++;
    inFlightRef.current = false;
    setProcs(null);
    setError("");
    setExpandedPid(null);
    setSelectedPid(null);
    setNote(null);
    setLoading(false);
    return () => {
      seqRef.current++;
      inFlightRef.current = false;
    };
  }, [paneId, refresh]);

  useMonitorPolling(paneId, refresh, intervalMs);

  const sortedList = useMemo(() => sortProcesses(procs ?? [], query, sort, sort === "pid" || sort === "name" ? !desc : desc), [procs, query, sort, desc]);
  const treeRows = useMemo(() => (tree ? flattenProcessTree(procs ?? [], query, collapsed) : []), [tree, procs, query, collapsed]);
  const rows = useMemo(
    () => (tree ? treeRows : sortedList.map((proc) => ({ proc, depth: 0, children: 0 }))),
    [tree, treeRows, sortedList]
  );
  const shown = rows;
  const procTotal = procs?.length ?? 0;
  const clickSort = (key: ProcessSortKey) => {
    if (key === sort) setDesc(!desc);
    else {
      setSort(key);
      // Numbers start biggest-first, text and PIDs start A-Z / low-first.
      setDesc(key === "cpu" || key === "rss");
    }
  };
  const selected = useMemo(() => (procs ?? []).find((p) => p.pid === selectedPid) ?? null, [procs, selectedPid]);

  /** Send a signal (or renice) to one process, then refresh and report the outcome. */
  const act = useCallback(
    async (pid: number, action: "signal" | "nice", value: string, label: string) => {
      setBusy(true);
      try {
        const out = await backend.serverStatsProcessAction(paneId, pid, action, value);
        setNote({ text: t("monitor.procActionDone", { action: label, pid, out: out.trim() }), error: false });
        await refresh(true);
      } catch (e) {
        setNote({ text: String(e), error: true });
      } finally {
        setBusy(false);
      }
    },
    [paneId, refresh, t]
  );

  /** Confirm, then send: used for destructive signals and the free-form signal dialog. */
  const actConfirmed = useCallback(
    async (p: ServerProcess, signal: string) => {
      const label = /^\d+$/.test(signal) ? signal : `SIG${signal}`;
      if (!(await confirmAsk(t("monitor.procSigConfirm", { name: p.name, pid: p.pid, sig: label })))) return;
      await act(p.pid, "signal", signal, label);
    },
    [act, t]
  );

  const signalMenu = (p: ServerProcess): MenuItem[] => [
    { label: t("monitor.procSigTerm"), onClick: () => void act(p.pid, "signal", "TERM", "SIGTERM") },
    { label: t("monitor.procSigKill"), danger: true, onClick: () => void actConfirmed(p, "KILL") },
    { label: t("monitor.procSigCustom"), onClick: () => setSignalFor(p) },
    { type: "separator" },
    { label: t("monitor.procSigInt"), onClick: () => void act(p.pid, "signal", "INT", "SIGINT") },
    { label: t("monitor.procSigHup"), onClick: () => void act(p.pid, "signal", "HUP", "SIGHUP") },
    { label: t("monitor.procSigStop"), onClick: () => void act(p.pid, "signal", "STOP", "SIGSTOP") },
    { label: t("monitor.procSigCont"), onClick: () => void act(p.pid, "signal", "CONT", "SIGCONT") },
    { type: "separator" },
    { label: t("monitor.procNiceUp"), onClick: () => void act(p.pid, "nice", "-5", t("monitor.procNiceUp")) },
    { label: t("monitor.procNiceDown"), onClick: () => void act(p.pid, "nice", "5", t("monitor.procNiceDown")) },
    { type: "separator" },
    { label: t("monitor.copyPid"), onClick: () => void backend.writeClipboard(String(p.pid)) },
    { label: t("monitor.copyCmd"), onClick: () => void backend.writeClipboard(p.command) },
  ];

  const toggleCollapsed = (pid: number) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });

  const openRowMenu = (e: React.MouseEvent, p: ServerProcess) => {
    setSelectedPid(p.pid);
    openMenu(e, signalMenu(p));
  };

  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <input
          className="text-input input-sm"
          placeholder={t("monitor.procFilter")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="text-input input-sm"
          value={sort}
          disabled={tree}
          onChange={(e) => clickSort(e.target.value as ProcessSortKey)}
          title={t("monitor.sort")}
        >
          <option value="cpu">CPU</option>
          <option value="rss">{t("monitor.memory")}</option>
          <option value="pid">PID</option>
          <option value="name">{t("monitor.procName")}</option>
        </select>
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading}>
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>
        <button type="button" className={`icon-btn-xs ${tree ? "active" : ""}`} title={t("monitor.procTreeToggle")} onClick={() => setTree(!tree)}>
          <ListTree size={13} />
        </button>
        <button
          type="button"
          className={`icon-btn-xs ${showCmd ? "active" : ""}`}
          title={t("monitor.procToggleCmd")}
          onClick={() => setShowCmd(!showCmd)}
        >
          <AlignLeft size={13} />
        </button>
      </div>
      {procs && (
        <div className="mon-summary-bar">
          <span>
            {query.trim()
              ? t("monitor.procCountFiltered", { shown: shown.length, total: procTotal })
              : t("monitor.procCount", { count: procs.length })}
          </span>
        </div>
      )}
      {error && <p className="adv-hint">{error}</p>}
      {note && (
        <p className={`mon-note ${note.error ? "danger" : ""}`} title={note.text}>
          {note.text}
        </p>
      )}
      {!procs && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : procs && shown.length === 0 ? (
        <div className="side-panel-empty">{t("monitor.procEmpty")}</div>
      ) : (
        <div className="mon-scroll">
          <table className="mon-table mon-proc-table">
            <colgroup>
              <col style={{ width: 52 }} />
              <col />
              <col style={{ width: 46 }} />
              <col style={{ width: 62 }} />
            </colgroup>
            <thead>
              <tr>
                {(
                  [
                    ["pid", "PID"],
                    ["name", showCmd ? t("monitor.procCommand") : t("monitor.procName")],
                    ["cpu", "CPU"],
                    ["rss", t("monitor.memory")],
                  ] as [ProcessSortKey, string][]
                ).map(([key, label]) => (
                  <th
                    key={key}
                    className={`mon-th-sort${sort === key ? " active" : ""}`}
                    onClick={() => clickSort(key)}
                    title={`${t("monitor.sort")}: ${label}`}
                  >
                    {label}
                    {sort === key && !tree && <span className="mon-sort-arrow">{desc === (key === "cpu" || key === "rss") ? "▼" : "▲"}</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ proc: p, depth, children }) => {
                const expanded = expandedPid === p.pid;
                return (
                  <React.Fragment key={p.pid}>
                    <tr
                      className={`mon-proc-row ${expanded ? "expanded" : ""} ${selectedPid === p.pid ? "selected" : ""}`}
                      title={p.command}
                      onClick={() => {
                        setSelectedPid(p.pid);
                        setExpandedPid(expanded ? null : p.pid);
                      }}
                      onContextMenu={(e) => openRowMenu(e, p)}
                    >
                      <td className="mono">{p.pid}</td>
                      {showCmd ? (
                        <td className="mono mon-proc-cmd" title={p.command}>
                          {tree && <TreeIndent depth={depth} children={children} collapsed={collapsed.has(p.pid)} onToggle={() => toggleCollapsed(p.pid)} />}
                          {p.command}
                        </td>
                      ) : (
                        <td className="mono mon-proc-name">
                          {tree && <TreeIndent depth={depth} children={children} collapsed={collapsed.has(p.pid)} onToggle={() => toggleCollapsed(p.pid)} />}
                          {p.name}
                        </td>
                      )}
                      <td className={`mono heat-${processHeat("cpu", p.cpu)}`}>{p.cpu != null ? `${p.cpu.toFixed(1)}%` : "-"}</td>
                      <td className={`mono heat-${processHeat("mem", p.mem)}`}>
                        {p.rss != null ? formatBytes(p.rss) : p.mem != null ? `${p.mem.toFixed(1)}%` : "-"}
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="mon-detail-row">
                        <td colSpan={4}>
                          <div className="mon-detail-meta">
                            {p.user && <span>{t("monitor.procUser")}: {p.user}</span>}
                            <span>PPID: {p.ppid}</span>
                            {p.state && <span>{t("monitor.procState")}: {p.state}</span>}
                            {p.mem != null && <span>MEM: {p.mem.toFixed(1)}%</span>}
                          </div>
                          <div className="mon-detail-cmd mono">{p.command}</div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {selected && (
        <div className="mon-action-bar">
          <span className="mon-action-sel mono" title={selected.command}>
            {selected.name} · {selected.pid}
          </span>
          <button
            type="button"
            className="btn-secondary btn-xs"
            disabled={busy}
            title={t("monitor.procSigTerm")}
            onClick={() => void act(selected.pid, "signal", "TERM", "SIGTERM")}
          >
            {t("monitor.procStop")}
          </button>
          <button
            type="button"
            className="btn-danger btn-xs"
            disabled={busy}
            title={t("monitor.procSigKill")}
            onClick={() => void actConfirmed(selected, "KILL")}
          >
            {t("monitor.procKill")}
          </button>
          <button
            type="button"
            className="icon-btn-xs"
            disabled={busy}
            title={t("monitor.procMore")}
            onClick={(e) => openMenu(e, signalMenu(selected))}
          >
            <SlidersHorizontal size={13} />
          </button>
        </div>
      )}
      {signalFor && (
        <SignalDialog
          name={signalFor.name}
          pid={signalFor.pid}
          onCancel={() => setSignalFor(null)}
          onSend={(sig) => {
            const target = signalFor;
            setSignalFor(null);
            if (target) void actConfirmed(target, sig);
          }}
        />
      )}
    </div>
  );
};

function stateBody(state: MonitorState | null, t: TFunction): React.ReactNode {
  if (!state || state.status === "loading") return <div className="side-panel-empty">{t("monitor.loading")}</div>;
  if (state.status === "unsupported")
    return <div className="side-panel-empty">{state.os ? t("monitor.unsupportedOs", { os: state.os }) : t("monitor.unsupported")}</div>;
  return null;
}

/** Side panel with the resources, processes, and Docker info of one SSH host (polled only while open). */
export const ServerMonitorPanel: React.FC<{
  targets: MonitorTarget[];
  preferredPaneId: string | null;
  visible?: boolean;
  intervalMs: number;
  onIntervalChange: (ms: number) => void;
  alerts: MonitorAlertSettings;
  onAlertsChange: (next: MonitorAlertSettings) => void;
  /** "Debug API / connect database / remote desktop through this session" on ports and containers. */
  links?: ServiceLinks;
}> = ({ targets, preferredPaneId, visible = true, intervalMs, onIntervalChange, alerts, onAlertsChange, links }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  useEffect(() => {
    setMonitorInterval(intervalMs);
  }, [intervalMs]);
  const intervalLabel = (ms: number) => (ms === 0 ? t("monitor.refreshPaused") : t("monitor.refreshEvery", { s: ms / 1000 }));
  const openRateMenu = (e: React.MouseEvent<HTMLElement>) => {
    openMenu(
      e,
      MONITOR_INTERVAL_CHOICES.map((ms) => ({
        label: intervalLabel(ms),
        checked: ms === intervalMs,
        onClick: () => onIntervalChange(ms),
      }))
    );
  };
  const openAlertMenu = (e: React.MouseEvent<HTMLElement>) => {
    const pick = (key: "cpu" | "mem" | "disk", label: (p: number) => string): MenuItem[] =>
      MONITOR_ALERT_CHOICES.map((p) => ({
        label: label(p),
        checked: alerts[key] === p,
        onClick: () => onAlertsChange({ ...alerts, [key]: p }),
      }));
    openMenu(e, [
      {
        label: alerts.enabled ? t("monitor.alertsOff") : t("monitor.alertsOn"),
        onClick: () => onAlertsChange({ ...alerts, enabled: !alerts.enabled }),
      },
      { type: "separator" },
      ...pick("cpu", (p) => t("monitor.alertsCpu", { p })),
      { type: "separator" },
      ...pick("mem", (p) => t("monitor.alertsMem", { p })),
      { type: "separator" },
      ...pick("disk", (p) => t("monitor.alertsDisk", { p })),
    ]);
  };
  const [paneId, setPaneId] = useState<string | null>(preferredPaneId);
  const [tab, setTab] = useState<MonitorTab>("overview");
  const [hardwareActions, setHardwareActions] = useState<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (preferredPaneId && targets.some((x) => x.paneId === preferredPaneId)) setPaneId(preferredPaneId);
    // Only when the preferred pane changes (the target list is rebuilt every render).
  }, [preferredPaneId]);
  const current = targets.find((x) => x.paneId === paneId) ?? targets[0] ?? null;
  const state = useServerMonitor(tab === "overview" ? current?.paneId ?? null : null, visible);

  return (
    <aside className="side-panel monitor-panel">
      <DockHeader>
        {tab === "hardware" && current ? (
          <span className="mon-hardware-actions" ref={setHardwareActions} />
        ) : (
          <button
            type="button"
            className={`icon-btn-xs mon-rate-btn${intervalMs === 0 ? " paused" : ""}`}
            onClick={openRateMenu}
            title={`${t("monitor.refreshRate")}: ${intervalLabel(intervalMs)}`}
          >
            <Timer size={13} />
            <span className="mon-rate-label">{intervalMs === 0 ? "II" : `${intervalMs / 1000}s`}</span>
          </button>
        )}
        <button
          type="button"
          className={`icon-btn-xs mon-alert-btn${alerts.enabled ? " on" : ""}`}
          onClick={openAlertMenu}
          title={`${t("monitor.alerts")}: ${alerts.enabled ? `CPU ${alerts.cpu}% · ${t("monitor.memory")} ${alerts.mem}% · ${t("monitor.disks")} ${alerts.disk}%` : t("monitor.alertsOff")}`}
        >
          {alerts.enabled ? <Bell size={13} /> : <BellOff size={13} />}
        </button>
      </DockHeader>
      {!current ? (
        <div className="side-panel-empty">{isTauriRuntime() ? t("monitor.noSsh") : t("monitor.preview")}</div>
      ) : (
        <MonitorVisible.Provider value={visible}>
          <div className="side-panel-body monitor-panel-body">
            {targets.length > 1 && (
              <label className="field">
                <span>{t("monitor.session")}</span>
                <select className="text-input input-sm" value={current.paneId} onChange={(e) => setPaneId(e.target.value)}>
                  {targets.map((x) => (
                    <option key={x.paneId} value={x.paneId}>
                      {x.title} — {x.summary}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="seg-tabs mon-main-tabs">
              {(
                [
                  ["overview", "tabOverview"],
                  ["hardware", "tabHardware"],
                  ["processes", "tabProcesses"],
                  ["docker", "tabDocker"],
                  ["gpu", "tabGpu"],
                  ["ports", "tabPorts"],
                  ["services", "tabServices"],
                  ["logins", "tabLogins"],
                ] as [MonitorTab, string][]
              ).map(([key, label]) => (
                <button key={key} type="button" className={tab === key ? "active" : ""} onClick={() => setTab(key)}>
                  {t(`monitor.${label}`)}
                </button>
              ))}
            </div>
            {tab === "overview" ? (
              state?.status === "ok" ? (
                <StatsView s={state.stats} stale={state.stale} history={state.history} />
              ) : (
                stateBody(state, t)
              )
            ) : tab === "hardware" ? (
              <HardwareView key={current.paneId} paneId={current.paneId} actions={hardwareActions} />
            ) : tab === "processes" ? (
              <ProcessesView paneId={current.paneId} intervalMs={intervalMs} />
            ) : tab === "docker" ? (
              <DockerView paneId={current.paneId} intervalMs={intervalMs} links={links} />
            ) : tab === "gpu" ? (
              <GpuView paneId={current.paneId} intervalMs={intervalMs} />
            ) : tab === "ports" ? (
              <PortsView paneId={current.paneId} intervalMs={intervalMs} links={links} />
            ) : tab === "services" ? (
              <ServicesView paneId={current.paneId} intervalMs={intervalMs} />
            ) : (
              <LoginsView paneId={current.paneId} intervalMs={intervalMs} />
            )}
          </div>
        </MonitorVisible.Provider>
      )}
    </aside>
  );
};

