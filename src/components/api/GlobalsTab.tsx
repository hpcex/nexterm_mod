// Global variables (Nexterm's own, shared by every collection) and the collection's runtime
// variables (set by scripts and post-response variables while Nexterm runs).
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Save, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiVariable } from "../../types/api";
import { sameJson } from "../../utils/apiJson";
import type { KvRow } from "../../utils/apiKv";
import { varValueText } from "../../utils/apiVars";
import { useApiPane } from "./context";
import { VariablesTable } from "./HttpEditor";

export const GlobalsTab: React.FC<{ visible: boolean; onDirty: (dirty: boolean) => void }> = ({ visible, onDirty }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [base, setBase] = useState<ApiVariable[] | null>(null);
  const [rows, setRows] = useState<KvRow[]>([]);
  const [runtime, setRuntime] = useState<Record<string, unknown>>({});

  const load = useCallback(() => {
    void apiBackend
      .globals()
      .then((g) => {
        setBase(g);
        setRows(g.map((v) => ({ ...v, value: v.value as string }) as KvRow));
      })
      .catch((e) => pane.toast(String(e)));
  }, [pane]);
  const loadRuntime = useCallback(() => {
    void apiBackend
      .runtimeVars(pane.root)
      .then(setRuntime)
      .catch(() => setRuntime({}));
  }, [pane.root]);
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (visible) loadRuntime();
  }, [visible, loadRuntime]);

  const dirty = useMemo(() => base !== null && !sameJson(base, rows), [base, rows]);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const save = async () => {
    try {
      await apiBackend.setGlobals(rows.filter((r) => r.name.trim()) as unknown as ApiVariable[]);
      load();
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const setRuntimeVars = async (next: Record<string, unknown>) => {
    try {
      await apiBackend.setRuntimeVars(pane.root, next);
      setRuntime(next);
    } catch (e) {
      pane.toast(String(e));
    }
  };

  return (
    <div
      className="api-page"
      style={{ display: visible ? "flex" : "none" }}
      onKeyDownCapture={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          void save();
        }
      }}
    >
      <div className="api-page-head">
        <span className="api-page-title">{t("api.globals.title")}</span>
        <span className="api-muted">{t("api.globals.hint")}</span>
        <span className="api-spacer" />
        <button type="button" className="btn-primary btn-xs" disabled={!dirty} onClick={() => void save()} title="Ctrl+S">
          <Save size={12} /> {t("api.url.save")}
        </button>
      </div>
      <div className="api-scroll">
        <VariablesTable rows={rows} onChange={setRows} />
        <div className="api-page-head api-page-sub">
          <span className="api-page-title">{t("api.runtime.title")}</span>
          <span className="api-muted">{t("api.runtime.hint")}</span>
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-xs" onClick={loadRuntime} title={t("api.tree.refresh")}>
            <RefreshCw size={12} />
          </button>
          <button type="button" className="btn-ghost btn-xs" disabled={!Object.keys(runtime).length} onClick={() => void setRuntimeVars({})}>
            <Trash2 size={12} /> {t("api.runtime.clear")}
          </button>
        </div>
        {Object.keys(runtime).length ? (
          <table className="api-table">
            <tbody>
              {Object.entries(runtime).map(([k, v]) => (
                <tr key={k}>
                  <td className="api-table-key">{k}</td>
                  <td className="api-break mono">{varValueText(v)}</td>
                  <td className="api-kv-del">
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => {
                        const { [k]: _gone, ...rest } = runtime;
                        void _gone;
                        void setRuntimeVars(rest);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="api-empty-hint">{t("api.runtime.none")}</div>
        )}
      </div>
    </div>
  );
};
