// Context menu items of a service in the server monitor (a listening port, a container's ports):
// debug its API, connect the database or remote desktop it is, through the monitored session.
import type { TFunction } from "i18next";
import type { MenuItem } from "./ContextMenu";
import { apiRouteOf, type ServiceLinks } from "../services/serviceLinks";
import { DB_ENGINE_LABELS, dbDefaultPort } from "../utils/dbSession";
import { LINK_DB_ENGINES, hostPort, httpUrlFor, serviceLabel, type KnownService, type ServiceEndpoint } from "../utils/serviceGuess";

export interface ServiceMenuOptions {
  t: TFunction;
  links: ServiceLinks;
  /** The monitored SSH pane. */
  paneId: string;
  /** TCP ports of the service. */
  endpoints: ServiceEndpoint[];
  /** What it was recognized as, and on which port. */
  found: { guess: KnownService; endpoint: ServiceEndpoint } | null;
  /** The container's IP, for endpoints without a host. */
  resolveHost?: () => Promise<string>;
}

/** The items, or none when the pane is not an SSH session (ADB). */
export function serviceMenuItems(o: ServiceMenuOptions): MenuItem[] {
  const { t, links } = o;
  const pv = links.paneVia(o.paneId);
  if (pv.kind === "none" || (!o.endpoints.length && !o.found)) return [];
  // API requests can go through the pane itself; databases and remote desktops need a saved session.
  const apiVia = apiRouteOf(pv);
  const via = pv.kind === "ok" ? pv.via : null;
  const title = via ? undefined : t("apiLink.saveFirst");

  /** Run with the endpoint's host, looking the container IP up first when it has none. */
  const withHost = (e: ServiceEndpoint, go: (host: string) => void) => {
    if (e.host !== null) return go(e.host);
    if (!o.resolveHost) return;
    o.resolveHost().then(go, (err) => links.error(err instanceof Error ? err.message : String(err)));
  };
  const shown = (e: ServiceEndpoint) => (e.host === null ? `${t("apiLink.containerIp")}:${e.port}` : hostPort(e.host, e.port));
  const api = (e: ServiceEndpoint) => () => withHost(e, (host) => apiVia && links.openApiDraft({ url: httpUrlFor(host, e.port) }, apiVia));
  const connect = (target: KnownService, e: ServiceEndpoint) => () =>
    withHost(e, (host) => {
      if (!via) return;
      if (target.kind === "db") links.openViaSession({ kind: "db", engine: target.engine, variant: target.variant, host, port: e.port }, via);
      else links.openViaSession({ kind: "desktop", protocol: target.protocol, host, port: e.port }, via);
    });

  const items: MenuItem[] = [];
  const apiLabel = t("apiLink.debugApiVia");
  if (o.endpoints.length === 1) {
    items.push({ label: apiLabel, onClick: api(o.endpoints[0]) });
  } else if (o.endpoints.length > 1) {
    items.push({ label: apiLabel, children: o.endpoints.map((e) => ({ label: shown(e), onClick: api(e) })) });
  }
  if (o.found) {
    const { guess, endpoint } = o.found;
    const label =
      guess.kind === "db"
        ? t("apiLink.connectDbVia", { engine: serviceLabel(guess) })
        : t("apiLink.connectDesktopVia", { protocol: serviceLabel(guess) });
    items.push({ label, disabled: !via, title, onClick: connect(guess, endpoint) });
  } else if (o.endpoints.length) {
    // Not recognized: pick the engine. On the port matching its default, else the first one.
    const pick = (engine: (typeof LINK_DB_ENGINES)[number]) =>
      o.endpoints.find((e) => e.containerPort === dbDefaultPort(engine)) ?? o.endpoints[0];
    items.push(
      via
        ? {
            label: t("apiLink.asDatabase"),
            children: LINK_DB_ENGINES.map((engine) => ({
              label: DB_ENGINE_LABELS[engine],
              onClick: connect({ kind: "db", engine }, pick(engine)),
            })),
          }
        : { label: t("apiLink.asDatabase"), disabled: true, title }
    );
  }
  return items;
}
