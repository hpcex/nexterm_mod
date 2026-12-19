import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMonitorPolling } from "../hooks/useServerMonitor";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CirclePause, CirclePlay, Locate, MoreHorizontal, RefreshCw, RotateCw, Square, Trash2 } from "lucide-react";
import { backend } from "../services/backend";
import {
  containerCanRemove,
  filterDockerContainers,
  filterDockerImages,
  filterDockerNetworks,
  filterDockerVolumes,
  isBuiltinNetwork,
  parseDockerSnapshot,
  volumeCdCommand,
  type DockerContainer,
  type DockerImage,
  type DockerNetwork,
  type DockerSnapshot,
  type DockerVolume,
} from "../utils/serverStats";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { confirmAsk } from "../utils/confirm";
import { ComposeView } from "./ServerMonitorExtras";
import type { ServiceLinks } from "../services/serviceLinks";
import { containerEndpoints, firstContainerIp, guessContainer, parseContainerPorts } from "../utils/serviceGuess";
import { serviceMenuItems } from "./serviceMenu";

type DockerSubTab = "containers" | "images" | "networks" | "volumes" | "compose";


function dockerDotClass(state: string): string {
  if (state === "running") return "ok";
  if (state === "restarting" || state === "paused") return "warn";
  return "muted";
}

/** Label for one `docker system df` row type. */
function diskUsageLabel(type: string, t: TFunction): string {
  const key = type.trim().toLowerCase().replace(/\s+/g, "_");
  const known = ["images", "containers", "local_volumes", "build_cache"];
  return known.includes(key) ? t(`monitor.dockerDf.${key}`) : type;
}

/** Containers, images, networks and volumes of one host, with start/stop/rm/prune actions. */
export const DockerView: React.FC<{ paneId: string; intervalMs: number; links?: ServiceLinks }> = ({ paneId, intervalMs, links }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [snapshot, setSnapshot] = useState<DockerSnapshot | null>(null);
  const [subTab, setSubTab] = useState<DockerSubTab>("containers");
  const [query, setQuery] = useState("");
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const okRef = useRef(false);

  const refresh = useCallback(
    async (silent = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const mine = ++seqRef.current;
      if (!silent) setLoading(true);
      try {
        const raw = await backend.serverStatsDocker(paneId);
        if (mine !== seqRef.current) return;
        const parsed = parseDockerSnapshot(raw);
        okRef.current = parsed.status === "ok";
        setSnapshot(parsed);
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
    okRef.current = false;
    setSnapshot(null);
    setError("");
    setNote(null);
    setExpandedId(null);
    setLoading(false);
    return () => {
      seqRef.current++;
      inFlightRef.current = false;
    };
  }, [paneId, refresh]);

  useMonitorPolling(paneId, refresh, intervalMs, okRef);

  /** Run one Docker operation and report its output, then re-read the snapshot. */
  const run = useCallback(
    async (kind: string, target: string, force: boolean, label: string) => {
      setBusy(true);
      try {
        const out = await backend.serverStatsDockerAction(paneId, kind, target, force);
        const text = out.trim();
        setNote({ text: text ? `${label}: ${text}` : `${label} ✓`, error: false });
        await refresh(true);
      } catch (e) {
        setNote({ text: `${label}: ${String(e)}`, error: true });
      } finally {
        setBusy(false);
      }
    },
    [paneId, refresh]
  );

  const askThen = useCallback(
    async (message: string, kind: string, target: string, force: boolean, label: string) => {
      if (!(await confirmAsk(message))) return;
      await run(kind, target, force, label);
    },
    [run]
  );

  const runningCount = useMemo(
    () => (snapshot?.containers ?? []).filter((c) => c.state === "running").length,
    [snapshot]
  );
  const shownContainers = useMemo(
    () => filterDockerContainers(snapshot?.containers ?? [], query, onlyRunning),
    [snapshot, query, onlyRunning]
  );
  const shownImages = useMemo(() => filterDockerImages(snapshot?.images ?? [], query), [snapshot, query]);
  const shownNetworks = useMemo(() => filterDockerNetworks(snapshot?.networks ?? [], query), [snapshot, query]);
  const shownVolumes = useMemo(() => filterDockerVolumes(snapshot?.volumes ?? [], query), [snapshot, query]);

  /** The container's IP on its (first) network, read when a menu item needs it. */
  const containerIp = async (c: DockerContainer): Promise<string> => {
    const missing = () => new Error(t("apiLink.noContainerIp", { name: c.name || c.shortId }));
    if (!/^[0-9a-f]+$/i.test(c.id)) throw missing();
    const out = await backend.sshExec(paneId, `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' ${c.id}`);
    const ip = firstContainerIp(out);
    if (!ip) throw missing();
    return ip;
  };

  /** Debug API / connect database / remote desktop through this session, for a running container. */
  const linkItems = (c: DockerContainer): MenuItem[] => {
    if (!links || c.state !== "running") return [];
    const endpoints = containerEndpoints(parseContainerPorts(c.ports));
    const items = serviceMenuItems({ t, links, paneId, endpoints, found: guessContainer(c.image, endpoints), resolveHost: () => containerIp(c) });
    return items.length ? [...items, { type: "separator" }] : [];
  };

  const containerMenu = (e: { clientX: number; clientY: number }, c: DockerContainer) => {
    const running = c.state === "running";
    const paused = c.state === "paused";
    const items: MenuItem[] = [
      ...linkItems(c),
      running
        ? { label: t("monitor.dockerStop"), onClick: () => void run("container_stop", c.id, false, t("monitor.dockerStop")) }
        : { label: t("monitor.dockerStart"), onClick: () => void run("container_start", c.id, false, t("monitor.dockerStart")) },
      { label: t("monitor.dockerRestart"), onClick: () => void run("container_restart", c.id, false, t("monitor.dockerRestart")) },
      paused
        ? { label: t("monitor.dockerUnpause"), onClick: () => void run("container_unpause", c.id, false, t("monitor.dockerUnpause")) }
        : { label: t("monitor.dockerPause"), disabled: !running, onClick: () => void run("container_pause", c.id, false, t("monitor.dockerPause")) },
      { label: t("monitor.dockerKill"), danger: true, disabled: !running, onClick: () => void run("container_kill", c.id, false, t("monitor.dockerKill")) },
      { type: "separator" },
      {
        label: t("monitor.dockerRemove"),
        danger: true,
        disabled: !containerCanRemove(c) || running,
        onClick: () =>
          void askThen(t("monitor.dockerRemoveConfirm", { name: c.name || c.shortId }), "container_rm", c.id, false, t("monitor.dockerRemove")),
      },
      {
        label: t("monitor.dockerRemoveForce"),
        danger: true,
        onClick: () =>
          void askThen(t("monitor.dockerRemoveForceConfirm", { name: c.name || c.shortId }), "container_rm", c.id, true, t("monitor.dockerRemoveForce")),
      },
      { type: "separator" },
      { label: t("monitor.dockerCopyName"), onClick: () => void backend.writeClipboard(c.name) },
      { label: t("monitor.dockerCopyId"), onClick: () => void backend.writeClipboard(c.shortId) },
      { label: t("monitor.dockerCopyImage"), onClick: () => void backend.writeClipboard(c.image) },
    ];
    openMenu(e, items);
  };

  const imageMenu = (e: { clientX: number; clientY: number }, img: DockerImage) => {
    const ref = img.tag && img.tag !== "<none>" ? `${img.repository}:${img.tag}` : img.repository;
    openMenu(e, [
      {
        label: t("monitor.dockerRemove"),
        danger: true,
        onClick: () => void askThen(t("monitor.dockerRemoveImageConfirm", { name: ref }), "image_rm", ref, false, t("monitor.dockerRemove")),
      },
      {
        label: t("monitor.dockerRemoveForce"),
        danger: true,
        onClick: () => void askThen(t("monitor.dockerRemoveImageConfirm", { name: ref }), "image_rm", ref, true, t("monitor.dockerRemoveForce")),
      },
      { type: "separator" },
      { label: t("monitor.dockerCopyImage"), onClick: () => void backend.writeClipboard(ref) },
      { label: t("monitor.dockerCopyId"), onClick: () => void backend.writeClipboard(img.id) },
    ]);
  };

  const networkMenu = (e: { clientX: number; clientY: number }, n: DockerNetwork) => {
    const builtin = isBuiltinNetwork(n);
    openMenu(e, [
      {
        label: builtin ? t("monitor.dockerBuiltinNetwork") : t("monitor.dockerRemove"),
        danger: !builtin,
        disabled: builtin,
        onClick: () => void askThen(t("monitor.dockerRemoveNetworkConfirm", { name: n.name }), "network_rm", n.id, false, t("monitor.dockerRemove")),
      },
      { type: "separator" },
      { label: t("monitor.dockerCopyName"), onClick: () => void backend.writeClipboard(n.name) },
      { label: t("monitor.dockerCopyId"), onClick: () => void backend.writeClipboard(n.shortId) },
    ]);
  };

  const volumeMenu = (e: { clientX: number; clientY: number }, v: DockerVolume) => {
    openMenu(e, [
      {
        label: t("monitor.dockerRemove"),
        danger: true,
        onClick: () => void askThen(t("monitor.dockerRemoveVolumeConfirm", { name: v.name }), "volume_rm", v.name, false, t("monitor.dockerRemove")),
      },
      { type: "separator" },
      { label: t("monitor.dockerVolumeCd"), disabled: !v.mountpoint, onClick: () => cdToVolume(v) },
      { label: t("monitor.dockerCopyName"), onClick: () => void backend.writeClipboard(v.name) },
      { label: t("monitor.copyCmd"), onClick: () => void backend.writeClipboard(v.mountpoint) },
    ]);
  };

  /** Type `cd '<mountpoint>'` into the monitored pane so the shell lands in the volume. */
  const cdToVolume = (v: DockerVolume) => {
    const cmd = volumeCdCommand(v.mountpoint);
    if (!cmd) return;
    // The mount point is root-owned on the host: say so instead of failing silently.
    void backend.writeTerminal(paneId, `${cmd}\r`).catch(() => undefined);
    setNote({ text: `${cmd}`, error: false });
  };

  const pruneMenu = (e: React.MouseEvent) => {
    const prune = (kind: string, label: string, message: string) =>
      void askThen(message, kind, "", false, label);
    openMenu(e, [
      { label: t("monitor.dockerPruneContainers"), onClick: () => prune("prune_containers", t("monitor.dockerPruneContainers"), t("monitor.dockerPruneConfirm")) },
      { label: t("monitor.dockerPruneImages"), onClick: () => prune("prune_images", t("monitor.dockerPruneImages"), t("monitor.dockerPruneConfirm")) },
      { label: t("monitor.dockerPruneImagesAll"), onClick: () => prune("prune_images_all", t("monitor.dockerPruneImagesAll"), t("monitor.dockerPruneConfirm")) },
      { type: "separator" },
      { label: t("monitor.dockerPruneVolumes"), danger: true, onClick: () => prune("prune_volumes", t("monitor.dockerPruneVolumes"), t("monitor.dockerPruneConfirm")) },
      { label: t("monitor.dockerPruneNetworks"), onClick: () => prune("prune_networks", t("monitor.dockerPruneNetworks"), t("monitor.dockerPruneConfirm")) },
      { label: t("monitor.dockerPruneBuildCache"), onClick: () => prune("prune_build_cache", t("monitor.dockerPruneBuildCache"), t("monitor.dockerPruneConfirm")) },
    ]);
  };

  return (
    <div className="mon-subview">
      <div className="mon-tools">
        <input
          className="text-input input-sm"
          placeholder={t("monitor.dockerFilter")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="icon-btn-xs" title={t("monitor.refresh")} onClick={() => void refresh(false)} disabled={loading || busy}>
          <RefreshCw size={13} className={loading || busy ? "spin" : ""} />
        </button>
        <button type="button" className="icon-btn-xs" title={t("monitor.dockerPrune")} onClick={pruneMenu} disabled={busy || snapshot?.status !== "ok"}>
          <Trash2 size={13} />
        </button>
      </div>
      {error && <p className="adv-hint">{error}</p>}
      {note && (
        <p className={`mon-note ${note.error ? "danger" : ""}`} title={note.text}>
          {note.text}
        </p>
      )}
      {!snapshot && !error ? (
        <div className="side-panel-empty">{t("monitor.loading")}</div>
      ) : snapshot && snapshot.status !== "ok" ? (
        <div className="side-panel-empty">
          {t(`monitor.dockerStatus.${snapshot.status}`)}
          {snapshot.error && <div className="mon-detail-cmd mono">{snapshot.error}</div>}
        </div>
      ) : snapshot ? (
        <>
          <div className="mon-summary-bar">
            <span className="mono">{snapshot.version ? `Docker ${snapshot.version}` : "Docker"}</span>
            <span className="mon-summary-right">
              {subTab === "containers" && (
                <label className="checkbox-row mon-only-running">
                  <input type="checkbox" checked={onlyRunning} onChange={(e) => setOnlyRunning(e.target.checked)} />
                  {t("monitor.dockerOnlyRunning")}
                </label>
              )}
              <span>{t("monitor.dockerRunningCount", { running: runningCount, total: snapshot.containers.length })}</span>
            </span>
          </div>
          <div className="seg-tabs mon-subtabs mon-subtabs-5">
            <button type="button" className={subTab === "containers" ? "active" : ""} onClick={() => setSubTab("containers")}>
              {t("monitor.dockerContainers")} ({snapshot.containers.length})
            </button>
            <button type="button" className={subTab === "images" ? "active" : ""} onClick={() => setSubTab("images")}>
              {t("monitor.dockerImages")} ({snapshot.images.length})
            </button>
            <button type="button" className={subTab === "networks" ? "active" : ""} onClick={() => setSubTab("networks")}>
              {t("monitor.dockerNetworks")} ({snapshot.networks.length})
            </button>
            <button type="button" className={subTab === "volumes" ? "active" : ""} onClick={() => setSubTab("volumes")}>
              {t("monitor.dockerVolumes")} ({snapshot.volumes.length})
            </button>
            <button type="button" className={subTab === "compose" ? "active" : ""} onClick={() => setSubTab("compose")}>
              {t("monitor.composeTab")}
            </button>
          </div>
          {subTab === "compose" ? (
            <ComposeView paneId={paneId} intervalMs={intervalMs} />
          ) : (
          <div className="mon-scroll">
            {subTab === "containers" ? (
              shownContainers.length === 0 ? (
                <div className="side-panel-empty">{t("monitor.dockerNoContainers")}</div>
              ) : (
                <div className="mon-card-list">
                  {shownContainers.map((c) => {
                    const expanded = expandedId === c.id;
                    return (
                      <div
                        key={c.id}
                        className={`mon-docker-card ${expanded ? "expanded" : ""}`}
                        onClick={() => setExpandedId(expanded ? null : c.id)}
                        onContextMenu={(e) => containerMenu(e, c)}
                      >
                        <div className="mon-docker-head">
                          <span className={`mon-dot ${dockerDotClass(c.state)}`} />
                          <span className="mon-docker-name" title={c.name}>{c.name || c.shortId}</span>
                          <span className="mon-docker-state mono">{c.state}</span>
                          {/* Hover-revealed row actions, same shape as images / networks / volumes. */}
                          <div className="mon-row-actions" onClick={(e) => e.stopPropagation()}>
                            {c.state === "running" ? (
                              <button
                                type="button"
                                title={`${t("monitor.dockerStop")} · docker stop`}
                                disabled={busy}
                                onClick={() => void run("container_stop", c.id, false, t("monitor.dockerStop"))}
                              >
                                <Square size={13} strokeWidth={1.5} />
                              </button>
                            ) : (
                              <button
                                type="button"
                                title={`${t("monitor.dockerStart")} · docker start`}
                                disabled={busy}
                                onClick={() => void run("container_start", c.id, false, t("monitor.dockerStart"))}
                              >
                                <CirclePlay size={13} strokeWidth={1.5} />
                              </button>
                            )}
                            <button
                              type="button"
                              title={`${t("monitor.dockerRestart")} · docker restart`}
                              disabled={busy}
                              onClick={() => void run("container_restart", c.id, false, t("monitor.dockerRestart"))}
                            >
                              <RotateCw size={13} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              title={c.state === "paused" ? `${t("monitor.dockerUnpause")} · docker unpause` : `${t("monitor.dockerPause")} · docker pause`}
                              disabled={busy || (c.state !== "running" && c.state !== "paused")}
                              onClick={() =>
                                void run(
                                  c.state === "paused" ? "container_unpause" : "container_pause",
                                  c.id,
                                  false,
                                  c.state === "paused" ? t("monitor.dockerUnpause") : t("monitor.dockerPause")
                                )
                              }
                            >
                              {c.state === "paused" ? <CirclePlay size={13} strokeWidth={1.5} /> : <CirclePause size={13} strokeWidth={1.5} />}
                            </button>
                            <button
                              type="button"
                              className="danger"
                              title={`${t("monitor.dockerRemove")} · docker rm`}
                              disabled={busy || c.state === "running" || !containerCanRemove(c)}
                              onClick={() =>
                                void askThen(
                                  t("monitor.dockerRemoveConfirm", { name: c.name || c.shortId }),
                                  "container_rm",
                                  c.id,
                                  false,
                                  t("monitor.dockerRemove")
                                )
                              }
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              title={t("monitor.dockerActions")}
                              disabled={busy}
                              onClick={(e) => containerMenu(e, c)}
                            >
                              <MoreHorizontal size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="mon-docker-sub mono" title={c.image}>{c.image}</div>
                        {(c.cpuPercent != null || c.memUsage) && (
                          <div className="mon-docker-metrics mono">
                            {c.cpuPercent != null && <span>CPU {c.cpuPercent.toFixed(1)}%</span>}
                            {c.memUsage && (
                              <span>
                                MEM {c.memUsage}
                                {c.memPercent != null ? ` (${c.memPercent.toFixed(1)}%)` : ""}
                              </span>
                            )}
                          </div>
                        )}
                        {expanded && (
                          <div className="mon-docker-detail">
                            <div className="mon-kv">
                              <span>ID</span>
                              <span className="mono">{c.shortId}</span>
                              <span>{t("monitor.dockerStateDetail")}</span>
                              <span className="mono">{c.status || "-"}</span>
                              {c.ports && (
                                <>
                                  <span>{t("monitor.dockerPorts")}</span>
                                  <span className="mono mon-wrap">{c.ports}</span>
                                </>
                              )}
                              {c.netIO && (
                                <>
                                  <span>{t("monitor.dockerNetIo")}</span>
                                  <span className="mono">{c.netIO}</span>
                                </>
                              )}
                              {c.blockIO && (
                                <>
                                  <span>{t("monitor.dockerBlockIo")}</span>
                                  <span className="mono">{c.blockIO}</span>
                                </>
                              )}
                              {c.pids != null && (
                                <>
                                  <span>PIDs</span>
                                  <span className="mono">{c.pids}</span>
                                </>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            ) : subTab === "images" ? (
              shownImages.length === 0 ? (
                <div className="side-panel-empty">{t("monitor.dockerNoImages")}</div>
              ) : (
                <div className="mon-card-list">
                  {shownImages.map((img) => {
                    const ref = img.tag && img.tag !== "<none>" ? `${img.repository}:${img.tag}` : img.repository;
                    return (
                      <div key={`${img.id}-${img.repository}-${img.tag}`} className="mon-docker-card" onContextMenu={(e) => imageMenu(e, img)}>
                        <div className="mon-docker-head">
                          <span className="mon-docker-name mono" title={ref}>
                            {img.repository}:{img.tag}
                          </span>
                          <span className="mon-docker-state mono">{img.size}</span>
                          <div className="mon-row-actions">
                            <button
                              type="button"
                              className="danger"
                              title={t("monitor.dockerRemove")}
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void askThen(t("monitor.dockerRemoveImageConfirm", { name: ref }), "image_rm", ref, false, t("monitor.dockerRemove"));
                              }}
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              title={t("monitor.dockerActions")}
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                imageMenu(e, img);
                              }}
                            >
                              <MoreHorizontal size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="mon-docker-sub mono">
                          {img.id}
                          {img.createdSince ? ` · ${img.createdSince}` : ""}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : subTab === "networks" ? (
              shownNetworks.length === 0 ? (
                <div className="side-panel-empty">{t("monitor.dockerNoNetworks")}</div>
              ) : (
                <div className="mon-card-list">
                  {shownNetworks.map((n) => {
                    const builtin = isBuiltinNetwork(n);
                    return (
                      <div key={n.id} className="mon-docker-card" onContextMenu={(e) => networkMenu(e, n)}>
                        <div className="mon-docker-head">
                          <span className="mon-docker-name mono" title={n.name}>{n.name}</span>
                          <span className="mon-docker-state mono">{n.driver}</span>
                          <div className="mon-row-actions">
                            <button
                              type="button"
                              className="danger"
                              title={builtin ? t("monitor.dockerBuiltinNetwork") : t("monitor.dockerRemove")}
                              disabled={busy || builtin}
                              onClick={(e) => {
                                e.stopPropagation();
                                void askThen(t("monitor.dockerRemoveNetworkConfirm", { name: n.name }), "network_rm", n.id, false, t("monitor.dockerRemove"));
                              }}
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              title={t("monitor.dockerActions")}
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                networkMenu(e, n);
                              }}
                            >
                              <MoreHorizontal size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="mon-docker-sub mono">
                          {n.shortId}
                          {n.scope ? ` · ${n.scope}` : ""}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : shownVolumes.length === 0 ? (
              <div className="side-panel-empty">{t("monitor.dockerNoVolumes")}</div>
            ) : (
              <div className="mon-card-list">
                {shownVolumes.map((v) => (
                  <div key={v.name} className="mon-docker-card" onContextMenu={(e) => volumeMenu(e, v)}>
                    <div className="mon-docker-head">
                      <span className="mon-docker-name mono" title={v.name}>{v.name}</span>
                      <span className="mon-docker-state mono">{v.driver}</span>
                      <div className="mon-row-actions">
                        <button
                          type="button"
                          title={t("monitor.dockerVolumeCdHint")}
                          disabled={!v.mountpoint || busy}
                          onClick={() => cdToVolume(v)}
                        >
                          <Locate size={13} strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          className="danger"
                          title={t("monitor.dockerRemove")}
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void askThen(t("monitor.dockerRemoveVolumeConfirm", { name: v.name }), "volume_rm", v.name, false, t("monitor.dockerRemove"));
                          }}
                        >
                          <Trash2 size={13} strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          title={t("monitor.dockerActions")}
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            volumeMenu(e, v);
                          }}
                        >
                          <MoreHorizontal size={13} />
                        </button>
                      </div>
                    </div>
                    {v.mountpoint && <div className="mon-docker-sub mono mon-wrap" title={v.mountpoint}>{v.mountpoint}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
          )}
          {subTab !== "compose" && snapshot.diskUsage.length > 0 && (
            <section className="mon-section-card">
              <h4 className="section-heading">{t("monitor.dockerDiskUsage")}</h4>
              <table className="mon-table">
                <thead>
                  <tr>
                    <th>{t("monitor.dockerDfType")}</th>
                    <th>{t("monitor.dockerDfCount")}</th>
                    <th>{t("monitor.dockerDfSize")}</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.diskUsage.map((d) => (
                    <tr key={d.type} title={d.reclaimable ? t("monitor.dockerDfReclaimable", { size: d.reclaimable }) : undefined}>
                      <td>{diskUsageLabel(d.type, t)}</td>
                      <td className="mono">{d.total ?? "-"}</td>
                      <td className="mono">{d.size || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      ) : null}
    </div>
  );
};
