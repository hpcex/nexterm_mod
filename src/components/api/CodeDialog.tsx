// "Generate code": the request as it would be sent (`api_prepare`: variables resolved, auth
// applied) as a curl / PowerShell / Python / JS / Go snippet (`exportAdapter.ts`).
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Copy, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiRequestView } from "../../types/api";
import { SNIPPET_KINDS, snippet, type SnippetKind } from "./exportAdapter";
import { useApiPane } from "./context";

const KIND_KEY = "nexterm.api.snippetKind";

export const CodeDialog: React.FC<{ path: string; item?: Record<string, unknown>; onClose: () => void }> = ({ path, item, onClose }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [kind, setKind] = useState<SnippetKind>(() => (SNIPPET_KINDS as string[]).includes(localStorage.getItem(KIND_KEY) ?? "") ? (localStorage.getItem(KIND_KEY) as SnippetKind) : "curl");
  const [req, setReq] = useState<ApiRequestView | null>(null);
  const [unresolved, setUnresolved] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    void apiBackend
      .prepare({ root: pane.root, path, item, environment: pane.environment || undefined })
      .then((p) => {
        setReq(p.request);
        setUnresolved(p.unresolved);
      })
      .catch((e) => setError(String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    if (!req) return;
    let live = true;
    void snippet(kind, req)
      .then((c) => live && setCode(c))
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [kind, req]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel api-code-dialog">
        <div className="modal-header">
          <h3>{t("api.code.title")}</h3>
          <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          <div className="api-seg">
            {SNIPPET_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                className={`btn-ghost btn-xs ${k === kind ? "active" : ""}`}
                onClick={() => {
                  setKind(k);
                  localStorage.setItem(KIND_KEY, k);
                }}
              >
                {t(`api.code.kind.${k}`)}
              </button>
            ))}
          </div>
          {unresolved.length > 0 && (
            <div className="api-warn-strip">
              <AlertTriangle size={13} />
              <span>{t("api.resp.unresolved", { names: unresolved.join(", ") })}</span>
            </div>
          )}
          {error ? <pre className="api-raw api-danger">{error}</pre> : <pre className="api-raw api-code-snippet">{code}</pre>}
        </div>
        <div className="modal-footer">
          <span className="api-muted">{t("api.code.secretNote")}</span>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={!code}
            onClick={() =>
              void backend.writeClipboard(code).then(() => {
                pane.toast(t("api.code.copied"));
                onClose();
              })
            }
          >
            <Copy size={12} /> {t("api.code.copy")}
          </button>
        </div>
      </div>
    </div>
  );
};
