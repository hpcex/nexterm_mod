// The "经由" picker of an API pane: the session's own route, direct, a saved SSH session (its
// open pane's connection is reused by the backend), an open SSH pane whose session is not saved,
// or a remote node. The choice lasts while the pane is open; "save to session" writes it to the
// saved session. The button shows the route's state (logging in, reusing a pane, failed).
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Loader2, Route as RouteIcon, Save, Search, TerminalSquare } from "lucide-react";
import type { ApiRoute, ApiRouteStatus } from "../../types/api";
import type { SessionConfig } from "../../types/domain";
import { useNodeStore } from "../../services/nodes";
import { formatNodeId } from "../../utils/nodes";
import { sessionRoute } from "../../utils/apiSession";
import { sshTarget, viaCandidates, viaName } from "../../utils/viaSession";
import { routeDescText, routeStateText, type SshPaneRef } from "../../utils/apiRoute";

export interface RoutePickerProps {
  session: SessionConfig;
  /** Saved sessions (SSH ones are offered). */
  sessions: SessionConfig[];
  /** Sessions with a connected SSH pane in this window (their connection is reused). */
  openSessionIds: string[];
  /** Connected SSH panes of this window; the ones whose session is not saved are offered. */
  sshPanes?: SshPaneRef[];
  route: ApiRoute;
  /** What the backend says the route is and how far it got. */
  status: ApiRouteStatus | null;
  onChange: (route: ApiRoute) => void;
  /** Save the chosen route to the saved session (absent for unsaved sessions). */
  onSave?: () => void;
}

export const RoutePicker: React.FC<RoutePickerProps> = ({ session, sessions, openSessionIds, sshPanes = [], route, status, onChange, onSave }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const { nodes, status: nodeStatus } = useNodeStore();
  const own = sessionRoute(session, sessions);
  const candidates = useMemo(() => viaCandidates(sessions, query), [sessions, query]);
  const openIds = new Set(openSessionIds);
  // Sessions with an open pane first.
  const sorted = useMemo(() => [...candidates].sort((a, b) => Number(openIds.has(b.id)) - Number(openIds.has(a.id))), [candidates, openSessionIds]); // eslint-disable-line react-hooks/exhaustive-deps
  // Panes of quick connections: nothing saved to refer to, so the pane itself.
  const unsavedPanes = sshPanes.filter((p) => !sessions.some((s) => s.id === p.session.id && s.protocol === "ssh"));
  const chosenPaneGone = route.kind === "pane" && !sshPanes.some((p) => p.paneId === route.paneId);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (pop.current?.contains(e.target as Node) || button.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const ownText = (() => {
    switch (own.kind) {
      case "via":
        return t("api.route.viaName", { name: own.name ?? t("api.route.missing") });
      case "jump":
        return t("api.route.jump", { host: `${own.host}:${own.port}` });
      case "node":
        return t("api.route.node", { id: formatNodeId(own.id) });
      case "proxy":
        return t("api.route.proxy", { kind: own.type.toUpperCase(), host: `${own.host}:${own.port}` });
      default:
        return t("api.route.direct");
    }
  })();

  const pick = (r: ApiRoute) => {
    onChange(r);
    setOpen(false);
  };
  const r = button.current?.getBoundingClientRect();
  const isOn = (r2: ApiRoute) => JSON.stringify(r2) === JSON.stringify(route);
  const label = status ? routeDescText(t, status.desc, sessions, sshPanes) : ownText;
  const stateText = routeStateText(t, status, openSessionIds);
  const failed = status?.state === "failed" ? status.error || stateText : "";
  const busy = status?.state === "connecting";
  const title = [t("api.route.session") + " · " + ownText, label, stateText, failed !== stateText ? failed : ""].filter(Boolean).join("\n");

  return (
    <>
      <button ref={button} type="button" aria-expanded={open} className={`api-route-btn ${failed ? "failed" : ""} ${status?.state === "connected" ? "connected" : ""}`} title={title} onClick={() => setOpen((o) => !o)}>
        {busy ? <Loader2 size={12} className="spin" /> : <RouteIcon size={12} />}
        <span className="api-route-label">{label}</span>
        {(busy || failed) && <span className="api-route-state">{stateText}</span>}
        <ChevronDown size={11} />
      </button>
      {open &&
        r &&
        createPortal(
          <div ref={pop} className="api-route-pop" style={{ left: Math.max(4, Math.min(r.left, window.innerWidth - 340)), top: r.bottom + 4 }}>
            <div className={`api-route-item ${isOn({ kind: "session" }) ? "on" : ""}`} onClick={() => pick({ kind: "session" })}>
              <span className="api-route-check">{isOn({ kind: "session" }) && <Check size={12} />}</span>
              <span>
                {t("api.route.session")}
                <span className="api-muted"> · {ownText}</span>
              </span>
            </div>
            <div className={`api-route-item ${isOn({ kind: "direct" }) ? "on" : ""}`} onClick={() => pick({ kind: "direct" })}>
              <span className="api-route-check">{isOn({ kind: "direct" }) && <Check size={12} />}</span>
              <span>{t("api.route.direct")}</span>
            </div>
            <div className="api-route-group">{t("api.route.viaSession")}</div>
            <div className="api-route-search">
              <Search size={12} />
              <input className="text-input" autoFocus placeholder={t("via.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <div className="api-route-list">
              {sorted.map((s) => {
                const r2: ApiRoute = { kind: "via", sessionId: s.id };
                return (
                  <div key={s.id} className={`api-route-item ${isOn(r2) ? "on" : ""}`} onClick={() => pick(r2)} title={`${viaName(s)}${s.group ? ` · ${s.group.split(">").join(" › ")}` : ""}\n${sshTarget(s)}`}>
                    <span className="api-route-check">{isOn(r2) && <Check size={12} />}</span>
                    <span className="api-route-name">
                      {viaName(s)}
                      {s.group && <span className="api-muted"> · {s.group.split(">").join(" › ")}</span>}
                    </span>
                    {openIds.has(s.id) && <span className="api-badge api-badge-ok">{t("api.route.paneOpen")}</span>}
                  </div>
                );
              })}
              {!sorted.length && <div className="api-route-empty">{sessions.some((s) => s.protocol === "ssh") ? t("via.noMatch") : t("via.empty")}</div>}
            </div>
            {(unsavedPanes.length > 0 || chosenPaneGone) && (
              <>
                <div className="api-route-group">{t("apiLinks.route.openPanes")}</div>
                {unsavedPanes.map((p) => {
                  const r2: ApiRoute = { kind: "pane", paneId: p.paneId };
                  return (
                    <div key={p.paneId} className={`api-route-item ${isOn(r2) ? "on" : ""}`} onClick={() => pick(r2)} title={`${sshTarget(p.session)}\n${t("apiLinks.route.paneHint")}`}>
                      <span className="api-route-check">{isOn(r2) && <Check size={12} />}</span>
                      <span className="api-route-name">
                        <TerminalSquare size={11} /> {p.name}
                        <span className="api-muted"> · {sshTarget(p.session)}</span>
                      </span>
                    </div>
                  );
                })}
                {chosenPaneGone && (
                  <div className="api-route-item on">
                    <span className="api-route-check">
                      <Check size={12} />
                    </span>
                    <span className="api-route-name api-muted">{status?.desc.kind === "pane" && status.desc.name ? `${status.desc.name} ${t("apiLinks.route.paneGone")}` : t("apiLinks.route.paneGone")}</span>
                  </div>
                )}
              </>
            )}
            {nodes.length > 0 && (
              <>
                <div className="api-route-group">{t("api.route.nodes")}</div>
                {nodes.map((n) => {
                  const r2: ApiRoute = { kind: "node", id: n.id };
                  const online = nodeStatus[n.id]?.online ?? n.online;
                  return (
                    <div key={n.id} className={`api-route-item ${isOn(r2) ? "on" : ""}`} onClick={() => pick(r2)} title={`${n.name || formatNodeId(n.id)} (${formatNodeId(n.id)})`}>
                      <span className="api-route-check">{isOn(r2) && <Check size={12} />}</span>
                      <span className="api-route-name">
                        {online ? "● " : "○ "}
                        {n.name || formatNodeId(n.id)} <span className="api-muted">({formatNodeId(n.id)})</span>
                      </span>
                    </div>
                  );
                })}
              </>
            )}
            {onSave && route.kind !== "session" && route.kind !== "pane" && (
              <div className="api-route-foot">
                <span className="api-muted">{t("api.route.temporary")}</span>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    onSave();
                    setOpen(false);
                  }}
                >
                  <Save size={12} /> {t("api.route.save")}
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
};
