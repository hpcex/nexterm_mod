// The cookie jar of a collection (kept on this computer, `api_cookies`): by domain, with delete
// and clear.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Search, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiCookie } from "../../types/api";
import { useApiPane } from "./context";

export const CookiesTab: React.FC<{ visible: boolean }> = ({ visible }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [cookies, setCookies] = useState<ApiCookie[]>([]);
  const [query, setQuery] = useState("");

  const load = useCallback(() => {
    void apiBackend
      .cookies(pane.root)
      .then(setCookies)
      .catch((e) => pane.toast(String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.root]);
  useEffect(() => {
    if (visible) load();
  }, [visible, load]);

  const run = async (f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      pane.toast(String(e));
    }
    load();
  };

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const m = new Map<string, ApiCookie[]>();
    for (const c of cookies) {
      if (q && !`${c.domain} ${c.name} ${c.value}`.toLowerCase().includes(q)) continue;
      m.set(c.domain, [...(m.get(c.domain) ?? []), c]);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [cookies, query]);

  const expires = (c: ApiCookie) => (c.expires ? new Date(c.expires * 1000).toLocaleString() : t("api.cookies.session"));

  return (
    <div className="api-page" style={{ display: visible ? "flex" : "none" }}>
      <div className="api-page-head">
        <span className="api-page-title">{t("api.cookies.title")}</span>
        <div className="api-tree-search api-cookie-search">
          <Search size={12} />
          <input className="text-input" placeholder={t("api.cookies.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <span className="api-spacer" />
        <button type="button" className="btn-ghost btn-xs" onClick={load} title={t("api.tree.refresh")}>
          <RefreshCw size={12} />
        </button>
        <button
          type="button"
          className="btn-ghost btn-xs"
          disabled={!cookies.length}
          onClick={() =>
            void pane.ask({ title: t("api.cookies.clearAll"), message: t("api.cookies.clearAllMsg"), okLabel: t("api.cookies.clearAll"), danger: true }).then((a) => a.ok && void run(() => apiBackend.clearCookies(pane.root)))
          }
        >
          <Trash2 size={12} /> {t("api.cookies.clearAll")}
        </button>
      </div>
      <div className="api-scroll">
        {!groups.length && <div className="api-empty-hint">{t("api.cookies.none")}</div>}
        {groups.map(([domain, list]) => (
          <div key={domain} className="api-cookie-group">
            <div className="api-cookie-domain">
              <strong>{domain}</strong>
              <span className="api-count">{list.length}</span>
              <span className="api-spacer" />
              <button type="button" className="btn-ghost btn-xs" onClick={() => void run(() => apiBackend.clearCookies(pane.root, domain))}>
                <Trash2 size={12} /> {t("api.cookies.clearDomain")}
              </button>
            </div>
            <table className="api-table">
              <thead>
                <tr>
                  <th>{t("api.cookies.name")}</th>
                  <th>{t("api.cookies.value")}</th>
                  <th>{t("api.cookies.path")}</th>
                  <th>{t("api.cookies.expires")}</th>
                  <th>{t("api.cookies.flags")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((c) => (
                  <tr key={`${c.path}\u0000${c.name}`}>
                    <td className="api-table-key">{c.name}</td>
                    <td className="api-break mono">{c.value}</td>
                    <td>{c.path}</td>
                    <td>{expires(c)}</td>
                    <td>{[c.hostOnly && "HostOnly", c.secure && "Secure", c.httpOnly && "HttpOnly", c.sameSite && `SameSite=${c.sameSite}`].filter(Boolean).join(" ")}</td>
                    <td className="api-kv-del">
                      <button type="button" className="btn-ghost btn-xs" title={t("api.kv.remove")} onClick={() => void run(() => apiBackend.deleteCookie(pane.root, c.domain, c.path, c.name))}>
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </div>
  );
};
