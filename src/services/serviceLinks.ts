// Opening an API draft, a database or a remote desktop "through this session" from the server
// monitor, the port forward panel, the terminal, the session tree and quick connect. App builds
// one `ServiceLinks` with `makeServiceLinks` and hands it to those places.
import type { TFunction } from "i18next";
import type { DbEngine, SessionConfig } from "../types/domain";
import { DEFAULT_DB } from "../utils/dbSession";
import { viaName } from "../utils/viaSession";
import { itemUrl } from "../utils/apiLinks";
import { importText } from "../utils/apiImport";
import { hostPort, serviceLabel } from "../utils/serviceGuess";
import { draftLabel, draftSession, queueApiDraft, type ApiDraft } from "./apiDrafts";

/** A saved SSH session other sessions go through (`SessionConfig.via`). */
export interface ViaRef {
  id: string;
  name: string;
}

/**
 * An open SSH pane whose session is not saved: API requests go through the pane itself (the API
 * pane's route `{ kind: "pane" }`); databases and remote desktops need a saved session.
 */
export interface PaneRef {
  paneId: string;
  name: string;
}

/** What API drafts go through: a saved SSH session, or an open SSH pane. */
export type RouteRef = ViaRef | PaneRef;

export const isPaneRef = (r: RouteRef | null | undefined): r is PaneRef => Boolean(r && "paneId" in r);

/** What a pane offers "… through this session" with. */
export type PaneVia =
  | { kind: "ok"; via: ViaRef }
  /** An SSH pane whose session is not saved: API drafts go through the pane, nothing else can. */
  | { kind: "unsaved"; pane: PaneRef }
  /** Not an SSH pane. */
  | { kind: "none" };

/** What an API draft from a pane goes through (`null`: not an SSH pane). */
export const apiRouteOf = (pv: PaneVia): RouteRef | null => (pv.kind === "ok" ? pv.via : pv.kind === "unsaved" ? pv.pane : null);

/** A database or remote desktop server, as seen from the SSH server it is reached through. */
export type ViaSessionTarget =
  | { kind: "db"; engine: DbEngine; variant?: string; host: string; port: number }
  | { kind: "desktop"; protocol: "rdp" | "vnc"; host: string; port: number };

export interface OpenOptions {
  /** Remote node the request goes through (quick connect's ` @node`). */
  node?: string | null;
  /** Open beside the active group instead of as a tab in it. */
  split?: boolean;
}

export interface ServiceLinks {
  /** The saved SSH session a pane runs. */
  paneVia: (paneId: string) => PaneVia;
  /** A new tab with an API draft (direct, or through `via`: a saved session or an open SSH pane); returns its pane id. */
  openApiDraft: (draft: ApiDraft, via?: RouteRef | null, options?: OpenOptions) => string;
  /** Import a curl / grpcurl / websocat command and open it as a draft (errors become a toast). */
  openApiCommand: (command: string, via?: RouteRef | null, options?: OpenOptions) => Promise<void>;
  /** An unsaved database / remote desktop session through `via`, in a new tab; returns its pane id. */
  openViaSession: (target: ViaSessionTarget, via: ViaRef) => string;
  /** Show an error from an entry point (e.g. a container's IP could not be read). */
  error: (message: string) => void;
}

/** The saved SSH session a pane runs: `unsaved` (the pane itself) for a quick connection, `none` for other panes. */
export function paneViaOf(session: SessionConfig | null | undefined, saved: SessionConfig[], paneId: string): PaneVia {
  if (!session || session.protocol !== "ssh") return { kind: "none" };
  const s = saved.find((x) => x.id === session.id && x.protocol === "ssh");
  return s ? { kind: "ok", via: { id: s.id, name: viaName(s) } } : { kind: "unsaved", pane: { paneId, name: viaName(session) } };
}

const QUICK_GROUP = "Quick Connect";

/** Fields every quick session needs. */
const quickBase = (id: string, label: string): SessionConfig => ({
  id,
  label,
  group: QUICK_GROUP,
  protocol: "api",
  host: "",
  port: 0,
  username: "",
  authType: "none",
  term: "xterm-256color",
  keepAliveSecs: 0,
});

/** "API · host:port", with " (via name)" when it goes through a session or pane. */
export function apiTabLabel(t: TFunction, draft: ApiDraft, via?: RouteRef | null): string {
  const base = draftLabel({ url: draft.url ?? itemUrl(draft.item) });
  return via ? t("apiLink.tabVia", { base, name: via.name }) : base;
}

/** The quick API session a draft opens in (the drafts collection); through an open SSH pane, `api.pane` names it. */
export function apiDraftSession(t: TFunction, id: string, draft: ApiDraft, via?: RouteRef | null, node?: string | null): SessionConfig {
  const pane = isPaneRef(via) ? via : null;
  const saved = via && !isPaneRef(via) ? via : undefined;
  const session = draftSession(id, draft, quickBase(id, ""), saved);
  return { ...session, label: apiTabLabel(t, draft, via), ...(pane ? { api: { drafts: true, pane: pane.paneId } } : {}), ...(node && !via ? { node } : {}) };
}

/** A new API session (to save from the session editor) going through the saved SSH session `via`, in its group. */
export function apiSessionVia(id: string, via: SessionConfig): SessionConfig {
  return { ...quickBase(id, `API · ${viaName(via)}`), group: via.group, via: via.id, api: {} };
}

/**
 * An unsaved database / remote desktop session to `target` through `via`. No login is filled in:
 * the pane asks for it when the server needs one.
 */
export function viaTargetSession(t: TFunction, id: string, target: ViaSessionTarget, via: ViaRef): SessionConfig {
  const what = target.kind === "db" ? serviceLabel({ kind: "db", engine: target.engine, variant: target.variant }) : target.protocol.toUpperCase();
  const label = t("apiLink.tabVia", { base: `${what} ${hostPort(target.host, target.port)}`, name: via.name });
  const base = { ...quickBase(id, label), host: target.host, port: target.port, via: via.id };
  if (target.kind === "db") {
    return {
      ...base,
      protocol: "database",
      authType: "password",
      keepAliveSecs: 60,
      db: { ...DEFAULT_DB, engine: target.engine, variant: target.variant ?? "" },
    };
  }
  return { ...base, protocol: target.protocol };
}

export interface ServiceLinkDeps {
  t: TFunction;
  /** Saved sessions (now). */
  sessions: () => SessionConfig[];
  /** The session a pane runs (now). */
  paneSession: (paneId: string) => SessionConfig | null;
  /** Open a session in a new tab, or a split; returns the pane id. */
  open: (session: SessionConfig, split?: boolean) => string;
  newId: (prefix: string) => string;
  toast: (message: string) => void;
}

export function makeServiceLinks(d: ServiceLinkDeps): ServiceLinks {
  const openApiDraft = (draft: ApiDraft, via?: RouteRef | null, options: OpenOptions = {}) => {
    const session = apiDraftSession(d.t, d.newId("api"), draft, via, options.node);
    queueApiDraft(session.id, draft);
    return d.open(session, options.split);
  };
  return {
    paneVia: (paneId) => paneViaOf(d.paneSession(paneId), d.sessions(), paneId),
    openApiDraft,
    openApiCommand: async (command, via, options) => {
      try {
        const res = await importText(command);
        if (res.kind !== "request") throw new Error(d.t("apiLink.notACommand"));
        openApiDraft({ item: res.item.json, name: res.item.name }, via, options);
        if (res.warnings.length) d.toast(res.warnings.join("\n"));
      } catch (e) {
        d.toast(d.t("apiLink.importFailed", { error: e instanceof Error ? e.message : String(e) }));
      }
    },
    openViaSession: (target, via) => d.open(viaTargetSession(d.t, d.newId(target.kind === "db" ? "db" : target.protocol), target, via)),
    error: d.toast,
  };
}
