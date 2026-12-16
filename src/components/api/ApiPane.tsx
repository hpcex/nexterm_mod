// API workbench pane (protocol "api", Issue #34): one OpenCollection collection with its
// requests, environments and responses. The engine is the Rust crate `nexterm-api`; commands are
// in `services/apiBackend.ts`.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Loader2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { TerminalLeafNode } from "../../types/domain";
import type { ApiOpenInfo } from "../../types/api";
import type { PaneExtras } from "../TerminalPane";
import { AiControlBanner } from "../AiControlBanner";
import "../../styles/db.css";
import "../../styles/api.css";

export interface ApiPaneProps {
  leaf: TerminalLeafNode;
  visible: boolean;
  isActive: boolean;
  extras: PaneExtras;
  onActivate: (paneId: string) => void;
  onReconnectPane: (paneId: string) => void;
}

export const ApiPane: React.FC<ApiPaneProps> = ({ leaf, visible, isActive, extras, onActivate, onReconnectPane }) => {
  const { t } = useTranslation();
  const paneId = leaf.paneId;
  const [info, setInfo] = useState<ApiOpenInfo | null>(null);
  const [error, setError] = useState("");
  const aiControl = extras.aiControls[paneId];

  // Open (again on every reconnect).
  useEffect(() => {
    let alive = true;
    setError("");
    void apiBackend
      .open(paneId, leaf.session)
      .then((i) => alive && setInfo(i))
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, leaf.reconnectCount]);

  // Closing the tab closes the pane's side of the collection.
  useEffect(() => () => apiBackend.close(paneId), [paneId]);

  return (
    <div
      className={`db-pane api-pane ${aiControl?.mode === "active" ? "pane-ai-held" : ""}`}
      tabIndex={-1}
      onMouseDown={() => onActivate(paneId)}
      data-active={isActive || undefined}
      style={{ display: visible ? "flex" : "none" }}
    >
      {aiControl && <AiControlBanner control={aiControl} onControl={(mode) => extras.onAiControl(leaf, mode)} />}
      <div className="db-pane-body api-pane-body">
        {error ? (
          <div className="api-pane-error">
            <AlertTriangle size={18} />
            <span>{error}</span>
            <button type="button" className="btn btn-sm" onClick={() => onReconnectPane(paneId)}>
              {t("pane.reconnect")}
            </button>
          </div>
        ) : !info ? (
          <div className="api-pane-loading">
            <Loader2 size={16} className="spin" /> {t("api.opening")}
          </div>
        ) : (
          <div className="api-pane-placeholder">{info.snapshot.name}</div>
        )}
      </div>
    </div>
  );
};
