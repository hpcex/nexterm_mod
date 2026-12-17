// A request's own proxy (`nexterm.json` `requestProxies`, `utils/apiProxy.ts`): the "Proxy"
// section of a request's Settings tab (HTTP, GraphQL, gRPC, WebSocket), and the small mark of
// requests that have one on their tab and tree row. Saved to nexterm.json at once (like the
// request's certificate check), not with the request file.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Unplug, Waypoints } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiNextermSettings, ApiRequestProxy, ApiRouteDesc } from "../../types/api";
import { PROXY_PROTOCOLS } from "../../utils/apiMore";
import { connectionForm, connectionFromForm, connectionProblems, plainPassword, requestProxyOf, withRequestProxy, type ConnectionForm, type RequestProxyMode } from "../../utils/apiProxy";
import { routeDescText } from "../../utils/apiRoute";
import { useApiPane } from "./context";
import "../../styles/api-proxy.css";

const VAR_EXAMPLE = "{{proxyPassword}}";

/**
 * `unsaved`: a new request not saved yet. Its proxy is kept in `nexterm.json` by path, so it can
 * only be set once the request has one (like the request's TLS setting).
 */
export const RequestProxySettings: React.FC<{ path: string; readOnly?: boolean; unsaved?: boolean }> = ({ path, readOnly, unsaved }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const ro = Boolean(readOnly || pane.readOnly || !path || unsaved);
  const saved = requestProxyOf(pane.settings.requestProxies, path);
  const mode: RequestProxyMode = saved?.mode ?? "inherit";
  const savedConfig = saved?.mode === "custom" ? saved.config : undefined;
  const savedKey = JSON.stringify(savedConfig ?? null);
  const [form, setForm] = useState<ConnectionForm>(() => connectionForm(savedConfig));
  // The file changed (another tab, a git pull): show what it holds now. Switching to another mode
  // keeps the fields, should the user come back to "custom".
  useEffect(() => {
    if (savedConfig) setForm(connectionForm(savedConfig));
  }, [savedKey, path]); // eslint-disable-line react-hooks/exhaustive-deps

  // What "inherit" is in this pane, and the route a proxy of its own is reached through.
  const [inherited, setInherited] = useState<ApiRouteDesc | null>(null);
  useEffect(() => {
    let live = true;
    apiBackend
      .proxyInherit(pane.paneId)
      .then((d) => live && setInherited(d))
      .catch(() => live && setInherited(null));
    return () => {
      live = false;
    };
  }, [pane.paneId, pane.routeLabel, pane.trusted, pane.diskVersion]);
  const route: ApiRouteDesc | null = inherited?.kind === "collectionProxy" ? { kind: "direct" } : inherited;
  const routeName = (d: ApiRouteDesc | null) => (d ? routeDescText(t, d) : "—");

  const save = async (value: ApiRequestProxy | null) => {
    try {
      await apiBackend.saveSettings(pane.root, { ...pane.settings, requestProxies: withRequestProxy(pane.settings.requestProxies, path, value) });
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
    } catch (e) {
      pane.toast(String(e));
    }
  };
  const setMode = (m: RequestProxyMode) => void save(m === "inherit" ? null : m === "direct" ? { mode: "direct" } : { mode: "custom", config: connectionFromForm(form) });
  /** Text fields save when they lose focus; selects and the checkbox at once. */
  const commit = (next: ConnectionForm) => {
    setForm(next);
    const config = connectionFromForm(next);
    // Compared in the form's own key order (the file's may differ).
    if (mode === "custom" && JSON.stringify(config) !== JSON.stringify(connectionFromForm(connectionForm(savedConfig)))) void save({ mode: "custom", config });
  };
  const edit = (patch: Partial<ConnectionForm>) => setForm((f) => ({ ...f, ...patch }));
  const blur = () => commit(form);
  const problems = mode === "custom" ? connectionProblems(form) : [];

  return (
    <section className="api-proxy" aria-label={t("apiProxy.title")}>
      <div className="api-proxy-title">{t("apiProxy.title")}</div>
      <div className="api-proxy-row">
        <span className="api-proxy-label">{t("apiProxy.mode")}</span>
        <select className="text-input api-proxy-select" disabled={ro} value={mode} onChange={(e) => setMode(e.target.value as RequestProxyMode)}>
          <option value="inherit">{t("apiProxy.inherit")}</option>
          <option value="direct">{t("apiProxy.direct")}</option>
          <option value="custom">{t("apiProxy.custom")}</option>
        </select>
      </div>
      {!path && <div className="api-proxy-help">{t("apiProxy.saveFirst")}</div>}
      {mode === "inherit" && path && <div className="api-proxy-help">{t("apiProxy.inheritNow", { route: routeName(inherited) })}</div>}
      {mode === "direct" && <div className="api-proxy-help">{t("apiProxy.directHint", { route: routeName(route) })}</div>}
      {mode === "custom" && (
        <>
          {!pane.trusted && (
            <div className="api-proxy-warn">
              <AlertTriangle size={12} />
              <span>{t("apiProxy.untrusted")}</span>
            </div>
          )}
          <div className="api-proxy-row">
            <span className="api-proxy-label">{t("apiProxy.protocol")}</span>
            <select className="text-input api-proxy-select" disabled={ro} value={form.protocol} onChange={(e) => commit({ ...form, protocol: e.target.value })}>
              {!(PROXY_PROTOCOLS as readonly string[]).includes(form.protocol) && <option value={form.protocol}>{form.protocol}</option>}
              {PROXY_PROTOCOLS.map((p) => (
                <option key={p} value={p}>
                  {p.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
          <div className="api-proxy-row">
            <span className="api-proxy-label">{t("apiProxy.host")}</span>
            <span className="api-proxy-fields">
              <input
                className={`text-input api-proxy-host ${problems.includes("host") ? "api-proxy-bad" : ""}`}
                readOnly={ro}
                placeholder="proxy.example.com"
                aria-label={t("apiProxy.host")}
                title={problems.includes("host") ? t("apiProxy.problem.host") : undefined}
                value={form.hostname}
                onChange={(e) => edit({ hostname: e.target.value })}
                onBlur={blur}
              />
              <input
                className={`text-input api-proxy-port ${problems.includes("port") ? "api-proxy-bad" : ""}`}
                readOnly={ro}
                placeholder="8080"
                aria-label={t("apiProxy.host")}
                title={problems.includes("port") ? t("apiProxy.problem.port") : undefined}
                value={form.port}
                onChange={(e) => edit({ port: e.target.value })}
                onBlur={blur}
              />
            </span>
          </div>
          <label className="checkbox-row api-proxy-check">
            <input type="checkbox" disabled={ro} checked={form.authOn} onChange={(e) => commit({ ...form, authOn: e.target.checked })} />
            <span>{t("apiProxy.auth")}</span>
          </label>
          {form.authOn && (
            <div className="api-proxy-row">
              <span className="api-proxy-label">{t("apiProxy.user")}</span>
              <span className="api-proxy-fields">
                <input className="text-input api-proxy-grow" readOnly={ro} aria-label={t("apiProxy.user")} value={form.username} onChange={(e) => edit({ username: e.target.value })} onBlur={blur} />
                <input
                  className="text-input api-proxy-grow"
                  type={plainPassword(form) ? "password" : "text"}
                  readOnly={ro}
                  placeholder={t("apiProxy.password")}
                  aria-label={t("apiProxy.password")}
                  value={form.password}
                  onChange={(e) => edit({ password: e.target.value })}
                  onBlur={blur}
                />
              </span>
            </div>
          )}
          <div className="api-proxy-row">
            <span className="api-proxy-label">{t("apiProxy.bypass")}</span>
            <input
              className="text-input api-proxy-grow"
              readOnly={ro}
              placeholder="localhost, *.corp.example"
              aria-label={t("apiProxy.bypass")}
              title={t("apiProxy.bypassHint")}
              value={form.bypassProxy}
              onChange={(e) => edit({ bypassProxy: e.target.value })}
              onBlur={blur}
            />
          </div>
          {problems.length > 0 && <div className="api-proxy-help api-danger">{problems.map((p) => t(`apiProxy.problem.${p}`)).join(t("api.security.listSep"))}</div>}
          {plainPassword(form) ? (
            <div className="api-proxy-warn">
              <AlertTriangle size={12} />
              <span>{t("apiProxy.passwordNote", { example: VAR_EXAMPLE })}</span>
            </div>
          ) : (
            <div className="api-proxy-help">{t("apiProxy.varsHint", { example: VAR_EXAMPLE })}</div>
          )}
          {form.protocol === "https" && <div className="api-proxy-help">{t("apiProxy.httpsNote")}</div>}
          <div className="api-proxy-help">{t("apiProxy.customHint", { route: routeName(route) })}</div>
        </>
      )}
      <div className="api-proxy-help">{unsaved ? t("apiUx.unsaved.tlsAfterSave") : t("apiProxy.hint")}</div>
    </section>
  );
};

/** The mark of a request with a proxy setting of its own (tabs, tree rows). */
export const RequestProxyMark: React.FC<{ settings: ApiNextermSettings | undefined; path: string }> = ({ settings, path }) => {
  const { t } = useTranslation();
  const p = requestProxyOf(settings?.requestProxies, path);
  if (!p) return null;
  if (p.mode === "direct") {
    return (
      <span className="api-proxy-mark" title={t("apiProxy.mark.direct")} aria-label={t("apiProxy.mark.direct")}>
        <Unplug size={10} />
      </span>
    );
  }
  const host = [p.config.hostname, p.config.port].filter((x) => x !== undefined && x !== "").join(":");
  return (
    <span className="api-proxy-mark" title={t("apiProxy.mark.custom", { host })} aria-label={t("apiProxy.mark.custom", { host })}>
      <Waypoints size={10} />
    </span>
  );
};
