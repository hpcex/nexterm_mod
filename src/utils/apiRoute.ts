// Pure helpers of an API pane's route (Issue #34, "网络路由与端口转发"): how a route reads in the
// UI's language (the backend sends names only), its state, and the SSH session it goes through
// (port forward rules, "run in terminal").
import type { TFunction } from "i18next";
import type { ApiRoute, ApiRouteDesc, ApiRouteStatus } from "../types/api";
import type { SessionConfig, TunnelConfig, ViaRoute } from "../types/domain";
import { formatNodeId } from "./nodes";
import { sessionRoute } from "./apiSession";
import { viaName } from "./viaSession";

/** "prod-bastion (reusing pane “prod-bastion”)" / "prod-bastion (background login)". Text from an older backend is shown as is. */
export function viaRouteText(t: TFunction, r: ViaRoute | string | null | undefined): string {
  if (!r) return "";
  if (typeof r === "string") return r;
  return r.pane ? t("apiLinks.route.viaPane", { name: r.name, pane: r.pane }) : t("apiLinks.route.viaBackground", { name: r.name });
}

/**
 * A route description; `sessions` name a saved session the backend has not reached yet, `panes`
 * an SSH pane the backend knows no name for.
 */
export function routeDescText(
  t: TFunction,
  d: ApiRouteDesc,
  sessions: Pick<SessionConfig, "id" | "label" | "host" | "port" | "username">[] = [],
  panes: Pick<SshPaneRef, "paneId" | "name">[] = []
): string {
  switch (d.kind) {
    case "via": {
      if (d.route) return t("api.route.viaName", { name: viaRouteText(t, d.route) });
      const s = sessions.find((x) => x.id === d.sessionId);
      return t("api.route.viaName", { name: s ? viaName(s) : t("api.route.missing") });
    }
    case "pane":
      return t("apiLinks.route.pane", { name: d.name || panes.find((p) => p.paneId === d.paneId)?.name || d.paneId });
    case "jump":
      return t("api.route.jump", { host: `${d.host}:${d.port}` });
    case "node":
      return t("api.route.node", { id: formatNodeId(d.id) });
    case "proxy":
      return t("api.route.proxy", { kind: d.type.toUpperCase(), host: `${d.host}:${d.port}` });
    case "collectionProxy":
      if (d.bypassed) return t("apiProxy.route.collectionBypassed", { over: t("api.route.direct") });
      return t("apiLinks.route.collectionProxy", { host: `${d.host}:${d.port}` });
    case "requestProxy": {
      const over = routeDescText(t, d.over ?? { kind: "direct" }, sessions, panes);
      if (d.bypassed) return t("apiProxy.route.requestBypassed", { over });
      const args = { kind: d.type.toUpperCase(), host: `${d.host}:${d.port}`, over };
      return d.over ? t("apiProxy.route.requestOver", args) : t("apiProxy.route.request", args);
    }
    case "noProxy":
      return t("apiProxy.route.noProxy", { over: routeDescText(t, d.over ?? { kind: "direct" }, sessions, panes) });
    case "proxyIgnored":
      return t("apiProxy.route.ignored", { over: routeDescText(t, d.over ?? { kind: "direct" }, sessions, panes) });
    default:
      return t("api.route.direct");
  }
}

const DESC_KINDS = new Set(["direct", "via", "pane", "jump", "node", "proxy", "collectionProxy", "requestProxy", "noProxy", "proxyIgnored"]);

/** The structured description in a timeline's route (JSON), else null (plain text of an older entry). */
export function parseRouteDesc(raw: string | null | undefined): ApiRouteDesc | null {
  const text = (raw ?? "").trim();
  if (!text.startsWith("{")) return null;
  try {
    const v = JSON.parse(text) as ApiRouteDesc;
    return v && typeof v === "object" && DESC_KINDS.has(v.kind) ? v : null;
  } catch {
    return null;
  }
}

/** The route of a timeline / connection info entry, in the UI's language. */
export function routeText(t: TFunction, raw: string | null | undefined): string {
  const d = parseRouteDesc(raw);
  return d ? routeDescText(t, d) : (raw ?? "");
}

/** The second part of the route picker's label: "connecting…", "background login…", "failed". */
export function routeStateText(t: TFunction, status: ApiRouteStatus | null | undefined, openSessionIds: string[] = []): string {
  if (!status) return "";
  switch (status.state) {
    case "connecting":
      // Through a saved session: its open pane's connection is reused, else it logs in.
      if (status.desc.kind === "via") return openSessionIds.includes(status.desc.sessionId) ? t("apiLinks.state.reusing") : t("apiLinks.state.loggingIn");
      return t("apiLinks.state.connecting");
    case "connected":
      return t("apiLinks.state.connected");
    case "failed":
      return t("apiLinks.state.failed");
    default:
      return "";
  }
}

/** An open SSH pane of the window (a quick connection when its session is not saved). */
export interface SshPaneRef {
  paneId: string;
  name: string;
  session: SessionConfig;
}

/** The SSH connection a route goes through. */
export type RouteSsh =
  /** A saved SSH session; `paneId`: one of its connected panes in this window. */
  | { kind: "session"; session: SessionConfig; paneId?: string }
  /** An open SSH pane whose session is not saved. */
  | { kind: "pane"; pane: SshPaneRef }
  /** Not through an SSH session: why (the node, for a terminal on it). */
  | { kind: "none"; reason: "direct" | "node" | "jump" | "proxy" | "missing" | "paneGone"; node?: string };

/** What SSH session or pane `route` (the pane's route over `session`'s own) goes through. */
export function routeSsh(route: ApiRoute, session: Pick<SessionConfig, "via" | "jumpHost" | "node" | "proxy">, saved: SessionConfig[], panes: SshPaneRef[]): RouteSsh {
  const bySession = (id: string): RouteSsh => {
    const s = saved.find((x) => x.id === id && x.protocol === "ssh");
    if (!s) return { kind: "none", reason: "missing" };
    return { kind: "session", session: s, paneId: panes.find((p) => p.session.id === id)?.paneId };
  };
  switch (route.kind) {
    case "pane": {
      const pane = panes.find((p) => p.paneId === route.paneId);
      if (!pane) return { kind: "none", reason: "paneGone" };
      return saved.some((s) => s.id === pane.session.id && s.protocol === "ssh") ? { kind: "session", session: saved.find((s) => s.id === pane.session.id)!, paneId: pane.paneId } : { kind: "pane", pane };
    }
    case "via":
      return bySession(route.sessionId);
    case "direct":
      return { kind: "none", reason: "direct" };
    case "node":
      return { kind: "none", reason: "node", node: route.id };
    default: {
      const own = sessionRoute(session, saved);
      if (own.kind === "via") return bySession(own.sessionId);
      if (own.kind === "node") return { kind: "none", reason: "node", node: own.id };
      return { kind: "none", reason: own.kind };
    }
  }
}

/** Why there is no saved SSH session to keep a port forward rule in. */
export type RuleBlocker = "saveFirst" | Extract<RouteSsh, { kind: "none" }>["reason"];

/** Why a route has no SSH session to save a port forward rule to (null: it has one). */
export function ruleBlocker(r: RouteSsh): RuleBlocker | null {
  if (r.kind === "session") return null;
  if (r.kind === "pane") return "saveFirst";
  return r.reason;
}

/** `host:port` (`[::1]:80` for IPv6) → its parts. */
export function splitTarget(target: string): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(target.trim()) ?? /^([^:]+):(\d+)$/.exec(target.trim());
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1], port } : null;
}

const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443, ws: 80, wss: 443, grpc: 80, grpcs: 443 };

/** `host:port` a request URL connects to (`grpc://h:50051`, `wss://h/x`, `h:50051`), or null. */
export function urlTarget(url: string): string | null {
  const raw = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1]?.toLowerCase();
  try {
    const u = new URL(scheme ? raw.replace(/^[a-z][a-z0-9+.-]*:/i, "http:") : `http://${raw}`);
    const port = u.port ? Number(u.port) : DEFAULT_PORTS[scheme ?? ""];
    if (!u.hostname || !port) return null;
    return `${u.hostname}:${port}`;
  } catch {
    return null;
  }
}

/**
 * The local forward rule ("ssh -L") that makes `target` (as the SSH server sees it) reachable on
 * this computer: listening on 127.0.0.1 at the same port, the usual convention.
 */
export function forwardRule(target: string, name = ""): TunnelConfig | null {
  const t = splitTarget(target);
  if (!t) return null;
  return { name, kind: "local", listenHost: "127.0.0.1", listenPort: t.port, targetHost: t.host, targetPort: t.port, enabled: true };
}

/** A local rule to the same target is already saved. */
export function hasForwardRule(tunnels: TunnelConfig[] | undefined, rule: TunnelConfig): boolean {
  return (tunnels ?? []).some((x) => x.kind === "local" && x.targetHost === rule.targetHost && x.targetPort === rule.targetPort);
}
