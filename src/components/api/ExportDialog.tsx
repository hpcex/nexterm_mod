// Export the current session or a folder. File-based formats keep variable references intact.
import React, { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Loader2, Upload, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiTreeNode } from "../../types/api";
import type { CollectionExportFormat } from "../../utils/apiExport";
import type { ImportedSecret } from "../../utils/apiImport/types";
import { collectionData, folderPaths, historyToHar } from "../../utils/apiPaneOps";
import { findNode } from "../../utils/apiTree";
import { useApiPane } from "./context";

type Format = CollectionExportFormat | "har";
const FORMATS: Format[] = ["postman", "reqable", "http", "opencollection", "har"];

export const ExportDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const formatGroup = useId();
  const [format, setFormat] = useState<Format>("postman");
  const [scope, setScope] = useState("");
  const [secrets, setSecrets] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState("");
  const folders = useMemo(() => folderPaths(pane.snapshot.tree), [pane.snapshot.tree]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose, busy]);

  const clearFeedback = () => {
    setError("");
    setWarnings([]);
  };

  const exportHar = async () => {
    const entries = (await apiBackend.historyList(pane.collectionKey)).filter((e) => !scope || e.path.startsWith(`${scope}/`)).slice(0, 1000);
    if (!entries.length) throw new Error(t("api.export.noHistory"));
    const details = await Promise.all(entries.map((e) => apiBackend.historyGet(e.id).catch(() => null)));
    const har = details.map((d) => (d ? historyToHar(d) : null)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    const { exportHar: toHar } = await import("../../utils/apiExport");
    const file = await toHar(har);
    const path = await backend.pickSavePath(t("api.export.title"), file.name, [{ name: "HAR", extensions: ["har"] }]);
    if (!path) return false;
    await backend.writeTextFile(path, file.text);
    return true;
  };

  const run = async () => {
    setBusy(true);
    clearFeedback();
    try {
      if (format === "har") {
        if (await exportHar()) {
          pane.toast(t("api.export.done"));
          onClose();
        }
        return;
      }
      const node: ApiTreeNode | null = scope ? findNode(pane.snapshot.tree, scope) : pane.snapshot.tree;
      if (!node) throw new Error(scope);
      const { data, skipped } = await collectionData(
        scope ? node.name : pane.snapshot.name,
        node,
        format === "reqable" ? [] : pane.snapshot.environments,
        async (path) => (await apiBackend.read(pane.root, path)).json
      );
      let secretValues: ImportedSecret[] | undefined;
      if (format === "postman" && secrets) {
        secretValues = [];
        for (const env of pane.snapshot.environments) {
          const values = await apiBackend.secrets(pane.root, env.name).catch(() => ({}) as Record<string, string>);
          for (const [name, value] of Object.entries(values)) secretValues.push({ environment: env.name, name, value: String(value) });
        }
      }
      const { exportCollection } = await import("../../utils/apiExport");
      const out = await exportCollection(format, data, { secrets: secretValues });
      if (out.files.length === 1) {
        const f = out.files[0];
        const ext = f.name.split(".").pop() ?? "txt";
        const path = await backend.pickSavePath(t("api.export.title"), f.name, [{ name: ext.toUpperCase(), extensions: [ext] }]);
        if (!path) return;
        await backend.writeTextFile(path, f.text);
      } else {
        // The collection and one file per environment: into a folder.
        const dir = await backend.pickDirectory(t("api.export.pickFolder"));
        if (!dir) return;
        for (const f of out.files) await backend.writeTextFile(`${dir.replace(/[\\/]+$/, "")}\\${f.name}`, f.text);
      }
      const all = [...skipped.map((p) => t("api.export.skipped", { path: p })), ...out.warnings];
      if (all.length) setWarnings(all);
      else onClose();
      pane.toast(t("api.export.done"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal-panel api-export-dialog">
        <div className="modal-header">
          <h3>{t("api.export.title")}</h3>
          <button type="button" className="btn-ghost btn-xs" onClick={onClose} disabled={busy}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          <div className="api-form-row">
            <span className="api-form-label">{t("api.export.scope")}</span>
            <select className="text-input" value={scope} disabled={busy} onChange={(e) => { setScope(e.target.value); clearFeedback(); }}>
              <option value="">{t("api.runner.wholeCollection", { name: pane.snapshot.name })}</option>
              {folders.map((f) => (
                <option key={f.path} value={f.path}>
                  {"  ".repeat(f.depth + 1)}
                  {f.name}
                </option>
              ))}
            </select>
          </div>
          {FORMATS.map((f) => (
            <label key={f} className="radio-row api-export-format">
              <input type="radio" name={formatGroup} disabled={busy} checked={format === f} onChange={() => { setFormat(f); clearFeedback(); }} />
              <span>
                <strong>{t(`api.export.f.${f}`)}</strong>
                <span className="api-muted"> — {t(`api.export.d.${f}`)}</span>
              </span>
            </label>
          ))}
          {format === "postman" && pane.snapshot.environments.length > 0 && (
            <label className="checkbox-row api-export-secrets">
              <input type="checkbox" checked={secrets} onChange={(e) => setSecrets(e.target.checked)} />
              <span>{t("api.export.secrets")}</span>
            </label>
          )}
          {warnings.length > 0 && (
            <details className="api-import-warnings" open>
              <summary>
                <AlertTriangle size={12} /> {t("api.import.warnings", { count: warnings.length })}
              </summary>
              <ul>
                {warnings.slice(0, 200).map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </details>
          )}
          {error && <pre className="api-raw api-danger">{error}</pre>}
        </div>
        <div className="modal-footer">
          <span className="api-muted">{t(format === "reqable" ? "api.export.reqableNote" : "api.export.note")}</span>
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-sm" onClick={onClose} disabled={busy}>
            {warnings.length ? t("api.export.close") : t("api.import.cancel")}
          </button>
          <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void run()}>
            {busy ? <Loader2 size={12} className="spin" /> : <Upload size={12} />} {t("api.export.export")}
          </button>
        </div>
      </div>
    </div>
  );
};
