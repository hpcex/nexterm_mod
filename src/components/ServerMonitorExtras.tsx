import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMonitorPolling } from "../hooks/useServerMonitor";
import { useTranslation } from "react-i18next";
import { Copy, Locate, MoreHorizontal, RefreshCw, TriangleAlert, X, XCircle } from "lucide-react";
import { backend } from "../services/backend";
import {
  composeProjectDir,
  parseCompose,
  parseLogins,
  parsePorts,
  parseServices,
  type ComposeProject,
  type ListeningPort,
  type SystemdUnit,
} from "../utils/serverStatsExtra";
import { volumeCdCommand } from "../utils/serverStats";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { confirmAsk } from "../utils/confirm";
import type { ServiceLinks } from "../services/serviceLinks";
import { connectHost, guessListeningPort, serviceLabel } from "../utils/serviceGuess";
import { serviceMenuItems } from "./serviceMenu";

// ------------------------------------------------------------------ Signal dialog

/** Accepts the same forms the backend does: a name (with or without SIG, RTMIN+n) or 1-64. */
export function normalizeSignalInput(raw: string): string | null {
  const s = raw.trim().toUpperCase().replace(/^SIG/, "");
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= 64 ? String(n) : null;
  }
  return /^[A-Z][A-Z0-9]{1,9}(\+\d{1,2})?$/.test(s) ? s : null;
}

/** Ask for any signal to send to one process; the caller confirms and sends. */
export const SignalDialog: React.FC<{
  name: string;
  pid: number;
  onSend: (signal: string) => void;
  onCancel: () => void;
}> = ({ name, pid, onSend, onCancel }) => {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const signal = normalizeSignalInput(value);
  const invalid = value.trim() !== "" && signal == null;
  const quick = ["HUP", "INT", "QUIT", "USR1", "USR2", "TERM", "KILL", "STOP", "CONT"];
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-panel confirm-panel danger" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            <TriangleAlert size={16} /> {t("monitor.procSigCustom")}
          </h3>
          <button type="button" className="icon-btn" onClick={onCancel}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="confirm-message mono">
            {name} · PID {pid}
          </p>
          <input
            ref={inputRef}
            className="text-input mono"
            value={value}
            placeholder={t("monitor.procSigPrompt")}
            spellCheck={false}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onCancel();
              if (e.key === "Enter" && signal) onSend(signal);
            }}
          />
          {invalid && <p className="mon-note danger">{t("monitor.procSigInvalid")}</p>}
          <div className="mon-chip-row">
            {quick.map((q) => (
              <button key={q} type="button" className={`mon-chip${signal === q ? " active" : ""}`} onClick={() => setValue(q)}>
                {q}
              </button>
            ))}
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-ghost" onClick={onCancel}>
            {t("confirm.cancel")}
          </button>
          <button type="button" className="btn-danger" disabled={!signal} onClick={() => signal && onSend(signal)}>
            {t("confirm.ok")}
          </button>
        </div>
      </div>
    </div>
  );
};

// ------------------------------------------------------------------ Polling helper

/**
 * Load text from the host now and then, ignoring stale answers; shared by ports / services / logins / GPU.
 * `minMs` keeps slowly changing lists from being polled at the fast refresh rates.
 */
export function useHostText(load: () => Promise<string>, key: string, intervalMs: number, minMs = 5000) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback(async (silent = false) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const mine = ++seqRef.current;
    if (!silent) setLoading(true);
    try {
      const raw = await loadRef.current();
      if (mine !== seqRef.current) return;
      setText(raw);
      setError("");
    } catch (e) {
      if (mine === seqRef.current) setError(String(e));
    } finally {
      if (mine === seqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    seqRef.current++;
    inFlightRef.current = false;
    setText(null);
    setError("");
    setLoading(false);
    return () => {
      seqRef.current++;
      inFlightRef.current = false;
    };
  }, [key, refresh]);

  useMonitorPolling(key, refresh, intervalMs > 0 ? Math.max(intervalMs, minMs) : 0);

  return { text, error, loading, refresh };
}

const Note: React.FC<{ note: { text: string; error: boolean } | null }> = ({ note }) =>
  note ? (
    <p className={`mon-note ${note.error ? "danger" : ""}`} title={note.text}>
      {note.text}
    </p>
  ) : null;

// ------------------------------------------------------------------ Ports

const LOCAL_ADDRS = new Set(["127.0.0.1", "::1", "localhost"]);
const isLocalAddr = (a: string) => LOCAL_ADDRS.has(a) || a.startsWith("127.");

export const PortsView: React.FC<{ paneId: string; intervalMs: number; links?: ServiceLinks }> = ({ paneId, intervalMs, links }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsPorts(paneId), paneId, intervalMs);
  const result = useMemo(() => (text == null ? null : parsePorts(text)), [text]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = result?.ports ?? [];
    const list = needle
      ? all.filter((p) => `${p.proto} ${p.address} ${p.port} ${p.process} ${p.pid ?? ""}`.toLowerCase().includes(needle))
      : all;
    return [...list].sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
  }, [result, query]);

  const killOwner = async (p: ListeningPort) => {
    if (p.pid == null) return;
    if (!(await confirmAsk(t("monitor.portsKillConfirm", { port: p.port, name: p.process || "?", pid: p.pid })))) return;
    setBusy(true);
    try {
      const out = await backend.serverStatsProcessAction(paneId, p.pid, "signal", "TERM");
      setNote({ text: t("monitor.procActionDone", { action: "SIGTERM", pid: p.pid, out: out.trim() }), error: false });
      await refresh(true);
    } catch (e) {
      setNote({ text: String(e), error: true });
    } finally {
      setBusy(false);
    }
  };

  const menu = (e: { clientX: number; clientY: number }, p: ListeningPort) => {
    const guess = guessListeningPort(p, result?.ports ?? []);
    const endpoint = { host: connectHost(p.address), port: p.port, containerPort: p.port };
    const linkItems =
      links && p.proto === "tcp"
        ? serviceMenuItems({ t, links, paneId, endpoints: [endpoint], found: guess ? { guess, endpoint } : null })
        : [];
    const items: MenuItem[] = [
      ...linkItems,
      ...(linkItems.length ? [{ type: "separator" as const }] : []),
      { label: t("monitor.portsCopy"), onClick: () => void backend.writeClipboard(`${p.address}:${p.port}`) },
      { label: t("monitor.copyPid"), disabled: p.pid == null, onClick: () => void backend.writeClipboard(String(p.pid)) },
      { type: "separator" },
      { label: t("monitor.portsKillOwner"), danger: true, disabled: p.pid == null, onClick: () => void killOwner(p) },
    ];
    openMenu(e, items);
  };

  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <input className="text-input input-sm" placeholder={t("monitor.portsFilter")} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading}>
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>
      </div>
      {result && result.mode !== "none" && (
        <div className="mon-summary-bar">
          <span>{t("monitor.portsCount", { count: result.ports.length })}</span>
          <span className="mono">{result.mode}</span>
        </div>
      )}
      {error && <p className="adv-hint">{error}</p>}
      <Note note={note} />
      {!result && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : result && (result.mode === "none" || shown.length === 0) ? (
        <div className="side-panel-empty">{t("monitor.portsNone")}</div>
      ) : (
        <div className="mon-scroll">
          <div className="mon-card-list">
            {shown.map((p) => {
              const local = isLocalAddr(p.address);
              const service = guessListeningPort(p, result?.ports ?? []);
              return (
                <div key={`${p.proto}-${p.address}-${p.port}-${p.pid ?? ""}`} className="mon-docker-card" onContextMenu={(e) => menu(e, p)}>
                  <div className="mon-docker-head">
                    <span className={`mon-dot ${local ? "muted" : "ok"}`} title={local ? t("monitor.portsLocal") : t("monitor.portsExposed")} />
                    <span className="mon-docker-name mono">{p.port}</span>
                    <span className="mon-docker-state mono">{p.proto}</span>
                    {service && <span className="mon-docker-state">{serviceLabel(service)}</span>}
                    <div className="mon-row-actions">
                      <button type="button" title={t("monitor.portsCopy")} onClick={() => void backend.writeClipboard(`${p.address}:${p.port}`)}>
                        <Copy size={13} strokeWidth={1.5} />
                      </button>
                      <button
                        type="button"
                        className="danger"
                        title={t("monitor.portsKillOwner")}
                        disabled={busy || p.pid == null}
                        onClick={() => void killOwner(p)}
                      >
                        <XCircle size={13} strokeWidth={1.5} />
                      </button>
                      <button type="button" title={t("monitor.dockerActions")} onClick={(e) => menu(e, p)}>
                        <MoreHorizontal size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="mon-docker-sub mono">
                    {p.address}
                    {p.process ? ` · ${p.process}` : ""}
                    {p.pid != null ? ` · ${p.pid}` : ""}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

// ------------------------------------------------------------------ Services

type SvcAction = "start" | "stop" | "restart" | "reload" | "enable" | "disable" | "status";

function svcDot(u: SystemdUnit): string {
  if (u.active === "failed") return "crit";
  if (u.active === "active" && u.sub === "running") return "ok";
  if (u.active === "active") return "ok";
  if (u.active === "activating" || u.active === "deactivating") return "warn";
  return "muted";
}

export const ServicesView: React.FC<{ paneId: string; intervalMs: number }> = ({ paneId, intervalMs }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [query, setQuery] = useState("");
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [statusText, setStatusText] = useState<{ unit: string; text: string } | null>(null);
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsServices(paneId), paneId, intervalMs);
  const result = useMemo(() => (text == null ? null : parseServices(text)), [text]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    let list = result?.units ?? [];
    if (needle) list = list.filter((u) => `${u.unit} ${u.description}`.toLowerCase().includes(needle));
    if (onlyRunning) list = list.filter((u) => u.active === "active");
    const rank = (u: SystemdUnit) => (u.active === "failed" ? 0 : u.active === "active" ? 1 : 2);
    return [...list].sort((a, b) => rank(a) - rank(b) || a.unit.localeCompare(b.unit));
  }, [result, query, onlyRunning]);
  const failed = useMemo(() => (result?.units ?? []).filter((u) => u.active === "failed").length, [result]);

  const labelOf = (a: SvcAction): string =>
    ({
      start: t("monitor.svcStart"),
      stop: t("monitor.svcStop"),
      restart: t("monitor.svcRestart"),
      reload: t("monitor.svcReload"),
      enable: t("monitor.svcEnable"),
      disable: t("monitor.svcDisable"),
      status: t("monitor.svcStatus"),
    })[a];

  const act = async (u: SystemdUnit, action: SvcAction) => {
    // Anything that interrupts a service or changes boot behaviour is confirmed first.
    if ((action === "stop" || action === "disable" || action === "restart") && !(await confirmAsk(t("monitor.svcConfirm", { unit: u.unit, action: labelOf(action) })))) return;
    setBusy(true);
    try {
      const out = (await backend.serverStatsServiceAction(paneId, u.unit, action)).trim();
      if (action === "status") {
        setStatusText({ unit: u.unit, text: out });
        setNote(null);
      } else {
        setNote({ text: t("monitor.svcDone", { action: labelOf(action), unit: u.unit, out: out || "ok" }), error: false });
        await refresh(true);
      }
    } catch (e) {
      setNote({ text: `${labelOf(action)} ${u.unit}: ${String(e)}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const menu = (e: { clientX: number; clientY: number }, u: SystemdUnit) => {
    const running = u.active === "active";
    const items: MenuItem[] = [
      running
        ? { label: labelOf("stop"), danger: true, onClick: () => void act(u, "stop") }
        : { label: labelOf("start"), onClick: () => void act(u, "start") },
      { label: labelOf("restart"), onClick: () => void act(u, "restart") },
      { label: labelOf("reload"), disabled: !running, onClick: () => void act(u, "reload") },
      { type: "separator" },
      { label: labelOf("enable"), disabled: u.enabled === "enabled" || u.enabled === "static", onClick: () => void act(u, "enable") },
      { label: labelOf("disable"), disabled: u.enabled !== "enabled", onClick: () => void act(u, "disable") },
      { type: "separator" },
      { label: labelOf("status"), onClick: () => void act(u, "status") },
      { label: t("monitor.dockerCopyName"), onClick: () => void backend.writeClipboard(u.unit) },
    ];
    openMenu(e, items);
  };

  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <input className="text-input input-sm" placeholder={t("monitor.svcFilter")} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading || busy}>
          <RefreshCw size={13} className={loading || busy ? "spin" : ""} />
        </button>
      </div>
      {result?.available && (
        <div className="mon-summary-bar">
          <span>{t("monitor.svcCount", { count: result.units.length, failed })}</span>
          <label className="checkbox-row mon-only-running">
            <input type="checkbox" checked={onlyRunning} onChange={(e) => setOnlyRunning(e.target.checked)} />
            {t("monitor.svcOnlyRunning")}
          </label>
        </div>
      )}
      {error && <p className="adv-hint">{error}</p>}
      <Note note={note} />
      {statusText && (
        <div className="mon-status-box">
          <div className="mon-status-head">
            <span className="mono">{statusText.unit}</span>
            <button type="button" className="icon-btn-xs" onClick={() => setStatusText(null)}>
              <X size={12} />
            </button>
          </div>
          <pre className="mon-status-pre mono">{statusText.text}</pre>
        </div>
      )}
      {!result && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : result && !result.available ? (
        <div className="side-panel-empty">{t("monitor.svcUnavailable")}</div>
      ) : shown.length === 0 ? (
        <div className="side-panel-empty">{t("monitor.svcNone")}</div>
      ) : (
        <div className="mon-scroll">
          <div className="mon-card-list">
            {shown.map((u) => {
              const running = u.active === "active";
              return (
                <div key={u.unit} className="mon-docker-card" onContextMenu={(e) => menu(e, u)}>
                  <div className="mon-docker-head">
                    <span className={`mon-dot ${svcDot(u)}`} />
                    <span className="mon-docker-name" title={u.unit}>
                      {u.unit.replace(/\.service$/, "")}
                    </span>
                    <span className="mon-docker-state mono">{u.sub || u.active}</span>
                    <div className="mon-row-actions">
                      <button
                        type="button"
                        title={`${running ? labelOf("stop") : labelOf("start")} · systemctl ${running ? "stop" : "start"}`}
                        disabled={busy}
                        onClick={() => void act(u, running ? "stop" : "start")}
                      >
                        {running ? <span className="mon-glyph">■</span> : <span className="mon-glyph">▶</span>}
                      </button>
                      <button type="button" title={`${labelOf("restart")} · systemctl restart`} disabled={busy} onClick={() => void act(u, "restart")}>
                        <RefreshCw size={13} strokeWidth={1.5} />
                      </button>
                      <button type="button" title={t("monitor.dockerActions")} disabled={busy} onClick={(e) => menu(e, u)}>
                        <MoreHorizontal size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="mon-docker-sub" title={u.description}>
                    {u.description}
                    {u.enabled ? ` · ${u.enabled}` : ""}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

// ------------------------------------------------------------------ Logins

export const LoginsView: React.FC<{ paneId: string; intervalMs: number }> = ({ paneId, intervalMs }) => {
  const { t } = useTranslation();
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsLogins(paneId), paneId, intervalMs);
  const data = useMemo(() => (text == null ? null : parseLogins(text)), [text]);
  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <span className="mon-tools-grow" />
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading}>
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>
      </div>
      {error && <p className="adv-hint">{error}</p>}
      {!data && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : data ? (
        <div className="mon-scroll">
          <section className="mon-section-card">
            <h4 className="section-heading">{t("monitor.loginsSessions")}</h4>
            {data.sessions.length === 0 ? (
              <p className="adv-hint">{t("monitor.loginsNone")}</p>
            ) : (
              <div className="mon-card-list">
                {data.sessions.map((s, i) => (
                  <div key={`${s.user}-${s.tty}-${i}`} className="mon-login-session">
                    <div className="mon-docker-head">
                      <span className="mon-dot ok" />
                      <span className="mon-docker-name">{s.user}</span>
                      <span className="mon-docker-state mono">{s.tty}</span>
                    </div>
                    <div className="mon-docker-sub mono">
                      {s.since}
                      {s.from ? ` · ${t("monitor.loginsFrom", { from: s.from })}` : ""}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
          <section className="mon-section-card">
            <h4 className="section-heading">{t("monitor.loginsHistory")}</h4>
            {data.history.length === 0 ? (
              <p className="adv-hint">{t("monitor.loginsNone")}</p>
            ) : (
              <table className="mon-table">
                <tbody>
                  {data.history.map((h, i) => (
                    <tr key={i} title={h.detail}>
                      <td className="mono">{h.user}</td>
                      <td className="mono">{h.from || h.tty}</td>
                      <td className="mono mon-wrap">{h.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
};

// ------------------------------------------------------------------ Compose

type ComposeAction =
  | "up"
  | "down"
  | "down_volumes"
  | "start"
  | "stop"
  | "restart"
  | "pause"
  | "unpause"
  | "pull"
  | "build"
  | "recreate";

function composeDot(p: ComposeProject): string {
  if (p.total === 0 || p.running === 0) return "muted";
  return p.running < p.total ? "warn" : "ok";
}

/** Compose projects of one host with up / down and friends (`docker compose -p <name> ...`). */
export const ComposeView: React.FC<{ paneId: string; intervalMs: number }> = ({ paneId, intervalMs }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsCompose(paneId), paneId, intervalMs);
  const snap = useMemo(() => (text == null ? null : parseCompose(text)), [text]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = snap?.projects ?? [];
    const list = needle ? all.filter((p) => `${p.name} ${p.configFiles}`.toLowerCase().includes(needle)) : all;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [snap, query]);

  const label = (a: ComposeAction): string =>
    ({
      up: t("monitor.composeUp"),
      down: t("monitor.composeDown"),
      down_volumes: t("monitor.composeDownVolumes"),
      start: t("monitor.composeStart"),
      stop: t("monitor.composeStop"),
      restart: t("monitor.composeRestart"),
      pause: t("monitor.composePause"),
      unpause: t("monitor.composeUnpause"),
      pull: t("monitor.composePull"),
      build: t("monitor.composeBuild"),
      recreate: t("monitor.composeRecreate"),
    })[a];

  const run = async (p: ComposeProject, action: ComposeAction) => {
    const confirmText =
      action === "down_volumes"
        ? t("monitor.composeDownVolumesConfirm", { name: p.name })
        : action === "down"
          ? t("monitor.composeDownConfirm", { name: p.name, action: "down" })
          : action === "recreate"
            ? t("monitor.composeRecreateConfirm", { name: p.name })
            : null;
    if (confirmText && !(await confirmAsk(confirmText))) return;
    setBusy(p.name);
    setNote({ text: t("monitor.composeRunning", { action: label(action) }), error: false });
    try {
      const out = (await backend.serverStatsComposeAction(paneId, p.name, p.configFiles, action)).trim();
      const last = out.split(/\r?\n/).filter(Boolean).slice(-3).join(" · ");
      setNote({ text: `${p.name}: ${label(action)}${last ? ` — ${last}` : " ✓"}`, error: false });
      await refresh(true);
    } catch (e) {
      setNote({ text: `${p.name}: ${label(action)} — ${String(e)}`, error: true });
    } finally {
      setBusy(null);
    }
  };

  const cdTo = (p: ComposeProject) => {
    const cmd = volumeCdCommand(composeProjectDir(p));
    if (!cmd) return;
    void backend.writeTerminal(paneId, `${cmd}\r`).catch(() => undefined);
    setNote({ text: cmd, error: false });
  };

  const menu = (e: { clientX: number; clientY: number }, p: ComposeProject) => {
    const running = p.running > 0;
    const items: MenuItem[] = [
      { label: label("up"), onClick: () => void run(p, "up") },
      { label: label("start"), disabled: running && p.running === p.total, onClick: () => void run(p, "start") },
      { label: label("stop"), disabled: !running, onClick: () => void run(p, "stop") },
      { label: label("restart"), disabled: !running, onClick: () => void run(p, "restart") },
      { label: label("pause"), disabled: !running, onClick: () => void run(p, "pause") },
      { label: label("unpause"), onClick: () => void run(p, "unpause") },
      { type: "separator" },
      { label: label("pull"), onClick: () => void run(p, "pull") },
      { label: label("build"), onClick: () => void run(p, "build") },
      { label: label("recreate"), danger: true, onClick: () => void run(p, "recreate") },
      { type: "separator" },
      { label: label("down"), danger: true, onClick: () => void run(p, "down") },
      { label: label("down_volumes"), danger: true, onClick: () => void run(p, "down_volumes") },
      { type: "separator" },
      { label: t("monitor.composeCd"), disabled: !composeProjectDir(p), onClick: () => cdTo(p) },
      { label: t("monitor.composeCopyName"), onClick: () => void backend.writeClipboard(p.name) },
    ];
    openMenu(e, items);
  };

  const unavailable = snap && snap.status !== "ok";

  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <input className="text-input input-sm" placeholder={t("monitor.composeFilter")} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading || busy != null}>
          <RefreshCw size={13} className={loading || busy != null ? "spin" : ""} />
        </button>
      </div>
      {error && <p className="adv-hint">{error}</p>}
      <Note note={note} />
      {!snap && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : unavailable ? (
        <div className="side-panel-empty">{t(`monitor.composeStatus.${snap.status}`)}</div>
      ) : shown.length === 0 ? (
        <div className="side-panel-empty">{t("monitor.composeNone")}</div>
      ) : (
        <div className="mon-scroll">
          <div className="mon-card-list">
            {shown.map((p) => {
              const open = expanded === p.name;
              const working = busy === p.name;
              const anyBusy = busy != null;
              const running = p.running > 0;
              return (
                <div
                  key={p.name}
                  className={`mon-docker-card ${open ? "expanded" : ""}`}
                  onClick={() => setExpanded(open ? null : p.name)}
                  onContextMenu={(e) => menu(e, p)}
                >
                  <div className="mon-docker-head">
                    <span className={`mon-dot ${composeDot(p)}`} />
                    <span className="mon-docker-name" title={p.name}>
                      {p.name}
                    </span>
                    <span className="mon-docker-state mono">{t("monitor.composeCount", { running: p.running, total: p.total })}</span>
                    <div className="mon-row-actions" onClick={(e) => e.stopPropagation()}>
                      {running ? (
                        <button type="button" title={`${label("stop")}`} disabled={anyBusy} onClick={() => void run(p, "stop")}>
                          <span className="mon-glyph">■</span>
                        </button>
                      ) : (
                        <button type="button" title={`${label("up")}`} disabled={anyBusy} onClick={() => void run(p, "up")}>
                          <span className="mon-glyph">▶</span>
                        </button>
                      )}
                      <button type="button" title={label("restart")} disabled={anyBusy || !running} onClick={() => void run(p, "restart")}>
                        <RefreshCw size={13} strokeWidth={1.5} className={working ? "spin" : ""} />
                      </button>
                      <button type="button" title={t("monitor.composeCdHint")} disabled={!composeProjectDir(p)} onClick={() => cdTo(p)}>
                        <Locate size={13} strokeWidth={1.5} />
                      </button>
                      <button type="button" title={t("monitor.composeMore")} disabled={anyBusy} onClick={(e) => menu(e, p)}>
                        <MoreHorizontal size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="mon-docker-sub mono" title={p.configFiles}>
                    {p.status}
                  </div>
                  {open && (
                    <div className="mon-docker-detail">
                      <div className="mon-kv">
                        <span>{t("monitor.composeFiles")}</span>
                        <span className="mono mon-wrap">{p.configFiles || "-"}</span>
                      </div>
                      {p.containers.length > 0 && (
                        <table className="mon-table">
                          <tbody>
                            {p.containers.map((c) => (
                              <tr key={c.name} title={`${c.image} · ${c.status}`}>
                                <td className="mono">{c.service || c.name}</td>
                                <td className="mono">{c.state}</td>
                                <td className="mono mon-wrap">{c.status}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
