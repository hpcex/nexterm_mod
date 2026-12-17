// Requests sent from API panes on this computer (`api_history_*`, never synced; secret values are
// masked by the backend): a list by day with filter, and the chosen request and its response,
// which can be reopened, copied as cURL or exported as HAR.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download, ExternalLink, Loader2, RefreshCw, Search, Settings2, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiHistoryDetail, ApiHistoryEntry } from "../../types/api";
import { base64Bytes, dayKey, filterHistory, historyToHar } from "../../utils/apiPaneOps";
import { formatMs, statusClass } from "../../utils/apiResponse";
import { methodClass } from "../../utils/apiSession";
import { HISTORY_LIMIT_RANGE, historyLimit } from "../../utils/apiMore";
import { findNode } from "../../utils/apiTree";
import { useApiPane } from "./context";
import { snippet } from "./exportAdapter";
import { ResponseView } from "./ResponseView";

export const HistoryTab: React.FC<{ visible: boolean }> = ({ visible }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [scope, setScope] = useState<"collection" | "all">("collection");
  const [entries, setEntries] = useState<ApiHistoryEntry[] | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApiHistoryDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState("");
  // App settings (this computer): record history at all, and how many requests to keep.
  const [prefs, setPrefs] = useState<{ on: boolean; limit: number } | null>(null);
  const [showPrefs, setShowPrefs] = useState(false);
  useEffect(() => {
    if (!showPrefs) return;
    void backend
      .loadInitialState()
      .then((s) => setPrefs({ on: s.settings.apiHistory !== false, limit: historyLimit(s.settings.apiHistoryLimit) }))
      .catch((e) => pane.toast(String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPrefs]);
  const savePrefs = async (next: { on: boolean; limit: number }) => {
    setPrefs(next);
    try {
      const s = (await backend.loadInitialState()).settings;
      await backend.saveSettings({ ...s, apiHistory: next.on, apiHistoryLimit: historyLimit(next.limit) });
      await backend.emitSettingsChanged();
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const load = useCallback(async () => {
    try {
      setEntries(await apiBackend.historyList(scope === "collection" ? pane.collectionKey : undefined));
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, [scope, pane.collectionKey]);

  // Requests are recorded as they are sent: read the list again whenever the tab is shown.
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);

  useEffect(() => {
    setDetail(null);
    if (!selected) return;
    let live = true;
    setLoadingDetail(true);
    void apiBackend
      .historyGet(selected)
      .then((d) => live && setDetail(d))
      .catch((e) => live && pane.toast(String(e)))
      .finally(() => live && setLoadingDetail(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const shown = useMemo(() => filterHistory(entries ?? [], query), [entries, query]);
  const body = useMemo(() => (detail?.body ? base64Bytes(detail.body) : detail ? new Uint8Array(0) : null), [detail]);
  const today = dayKey(Date.now());
  const yesterday = dayKey(Date.now() - 86400000);

  const remove = async (id: string) => {
    await apiBackend.historyDelete(id).catch((e) => pane.toast(String(e)));
    if (selected === id) setSelected(null);
    void load();
  };

  const clear = async () => {
    const a = await pane.ask({
      title: t("api.history.clearTitle"),
      message: scope === "collection" ? t("api.history.clearCollection") : t("api.history.clearAll"),
      okLabel: t("api.history.clear"),
      danger: true,
    });
    if (!a.ok) return;
    await apiBackend.historyClear(scope === "collection" ? pane.collectionKey : undefined).catch((e) => pane.toast(String(e)));
    setSelected(null);
    void load();
  };

  const exportHar = async () => {
    const list = shown.slice(0, 500);
    if (!list.length) return;
    const path = await backend.pickSavePath(t("api.history.exportHar"), "requests.har", [{ name: "HAR", extensions: ["har"] }]);
    if (!path) return;
    try {
      const details = await Promise.all(list.map((e) => apiBackend.historyGet(e.id).catch(() => null)));
      const har = details.map((d) => (d ? historyToHar(d) : null)).filter((x): x is NonNullable<typeof x> => Boolean(x));
      const { exportHar: toHar } = await import("../../utils/apiExport");
      await backend.writeTextFile(path, (await toHar(har)).text);
      pane.toast(t("api.history.exported", { count: har.length }));
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const copyCurl = async () => {
    if (!detail?.summary.request) return;
    await backend.writeClipboard(await snippet("curl", detail.summary.request));
    pane.toast(t("api.code.copied"));
  };

  const entry = detail?.entry;
  const reopenable = Boolean(entry && entry.root === pane.root && findNode(pane.snapshot.tree, entry.path));

  let lastDay = "";
  return (
    <div className="api-history" style={{ display: visible ? "flex" : "none" }}>
      <div className="api-history-list">
        <div className="api-history-tools">
          <div className="api-seg">
            <button type="button" className={`btn-ghost btn-xs ${scope === "collection" ? "active" : ""}`} onClick={() => setScope("collection")}>
              {t("api.history.thisCollection")}
            </button>
            <button type="button" className={`btn-ghost btn-xs ${scope === "all" ? "active" : ""}`} onClick={() => setScope("all")}>
              {t("api.history.all")}
            </button>
          </div>
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-xs" title={t("api.tree.refresh")} onClick={() => void load()}>
            <RefreshCw size={12} />
          </button>
          <button type="button" className="btn-ghost btn-xs" title={t("api.history.exportHar")} disabled={!shown.length} onClick={() => void exportHar()}>
            <Download size={12} />
          </button>
          <button type="button" className="btn-ghost btn-xs" title={t("api.history.clear")} disabled={!entries?.length} onClick={() => void clear()}>
            <Trash2 size={12} />
          </button>
          <button type="button" className={`btn-ghost btn-xs ${showPrefs ? "active" : ""}`} title={t("api.more.history.settings")} onClick={() => setShowPrefs((s) => !s)}>
            <Settings2 size={12} />
          </button>
        </div>
        {showPrefs && (
          <div className="api-history-prefs">
            {!prefs ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <>
                <label className="checkbox-row">
                  <input type="checkbox" checked={prefs.on} onChange={(e) => void savePrefs({ ...prefs, on: e.target.checked })} />
                  <span>{t("api.more.history.record")}</span>
                </label>
                <div className="api-form-row">
                  <span className="api-form-label">{t("api.more.history.keep")}</span>
                  <input
                    className="text-input api-num"
                    type="number"
                    min={HISTORY_LIMIT_RANGE[0]}
                    max={HISTORY_LIMIT_RANGE[1]}
                    disabled={!prefs.on}
                    key={prefs.limit}
                    defaultValue={prefs.limit}
                    onBlur={(e) => {
                      const n = historyLimit(Number(e.target.value));
                      if (n !== prefs.limit) void savePrefs({ ...prefs, limit: n });
                      else e.target.value = String(n);
                    }}
                  />
                </div>
                <div className="api-muted api-section-hint">{t("api.more.history.hint", { min: HISTORY_LIMIT_RANGE[0], max: HISTORY_LIMIT_RANGE[1] })}</div>
              </>
            )}
          </div>
        )}
        <div className="api-tree-search api-history-search">
          <Search size={12} />
          <input className="text-input" placeholder={t("api.history.filter")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="api-history-rows">
          {error && <div className="api-empty-hint api-danger">{error}</div>}
          {!entries && !error && <Loader2 size={14} className="spin" />}
          {entries && !shown.length && <div className="api-empty-hint">{entries.length ? t("api.tree.noMatch") : t("api.history.empty")}</div>}
          {shown.map((e) => {
            const day = dayKey(e.time);
            const head = day !== lastDay;
            lastDay = day;
            return (
              <React.Fragment key={e.id}>
                {head && <div className="api-history-day">{day === today ? t("api.history.today") : day === yesterday ? t("api.history.yesterday") : day}</div>}
                <div className={`api-history-row ${selected === e.id ? "active" : ""}`} onClick={() => setSelected(e.id)} title={e.name && e.name !== e.url ? `${e.name}\n${e.url}` : e.url}>
                  <span className={`api-tree-method api-m-${methodClass(e.method)}`}>{e.method.toUpperCase()}</span>
                  <span className="api-history-name">
                    <span>{e.name || e.url}</span>
                    <span className="api-muted api-history-url">{e.url}</span>
                  </span>
                  {e.status !== undefined ? (
                    <span className={`api-status api-status-${statusClass(e.status)}`}>{e.status}</span>
                  ) : (
                    <span className="api-status api-status-none" title={e.error}>
                      ERR
                    </span>
                  )}
                  <span className="api-muted api-history-time">{new Date(e.time).toLocaleTimeString()}</span>
                </div>
              </React.Fragment>
            );
          })}
        </div>
        <div className="api-muted api-history-note">{t("api.history.note")}</div>
      </div>
      <div className="api-history-detail">
        {!selected && <div className="api-placeholder db-placeholder">{t("api.history.pick")}</div>}
        {selected && loadingDetail && (
          <div className="api-resp-center api-resp">
            <Loader2 size={16} className="spin" />
          </div>
        )}
        {selected && !loadingDetail && !detail && <div className="api-empty-hint">{t("api.history.gone")}</div>}
        {detail && entry && (
          <>
            <div className="api-urlbar api-history-head">
              <span className={`api-tree-method api-m-${methodClass(entry.method)}`}>{entry.method.toUpperCase()}</span>
              <span className="api-history-head-url api-break">{detail.summary.request?.url ?? entry.url}</span>
              <span className="api-muted">
                {new Date(entry.time).toLocaleString()} · {formatMs(entry.totalMs)}
              </span>
              <span className="api-spacer" />
              {reopenable && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    const node = findNode(pane.snapshot.tree, entry.path);
                    if (node) pane.openTab({ kind: "request", path: node.path, itemKind: node.kind });
                  }}
                >
                  <ExternalLink size={12} /> {t("api.history.openRequest")}
                </button>
              )}
              {detail.summary.request && (
                <button type="button" className="btn-ghost btn-xs" title={t("api.code.copyCurl")} onClick={() => void copyCurl()}>
                  <Copy size={12} />
                </button>
              )}
              <button type="button" className="btn-ghost btn-xs" title={t("api.history.delete")} onClick={() => void remove(entry.id)}>
                <Trash2 size={12} />
              </button>
            </div>
            {detail.summary.request && detail.summary.request.headers.length > 0 && (
              <details className="api-history-req">
                <summary>{t("api.history.requestHeaders", { count: detail.summary.request.headers.length })}</summary>
                <table className="api-table">
                  <tbody>
                    {detail.summary.request.headers.map((h, i) => (
                      <tr key={i}>
                        <td className="api-table-key">{h.name}</td>
                        <td className="api-break">{h.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {detail.summary.request.body.kind === "text" && <pre className="api-raw">{detail.summary.request.body.text}</pre>}
              </details>
            )}
            <div className="api-resp-pane">
              <ResponseView
                result={{ summary: detail.summary, spilled: false, charset: detail.charset ? { name: detail.charset } : undefined }}
                sending={false}
                onCancel={() => undefined}
                body={body}
                bodyTruncated={detail.bodyTruncated}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
};
