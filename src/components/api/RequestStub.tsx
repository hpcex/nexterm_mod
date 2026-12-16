// Placeholder body shared by the request editors that are not built yet (GraphQL, gRPC,
// WebSocket): the request file read-only, so the tab is useful until the real editor lands.
import React from "react";
import { useTranslation } from "react-i18next";
import { Construction, Loader2 } from "lucide-react";
import { JsonView } from "../JsonView";
import type { RequestEditorProps } from "./context";
import { useApiDocument } from "./useApiDocument";

export const RequestStub: React.FC<RequestEditorProps & { title: string }> = ({ path, visible, onDirty, title }) => {
  const { t } = useTranslation();
  const d = useApiDocument(path, onDirty);
  return (
    <div className="api-editor api-stub" style={{ display: visible ? "flex" : "none" }}>
      <div className="api-stub-head">
        <Construction size={16} />
        <strong>{title}</strong>
        <span className="api-muted">{t("api.stub.soon")}</span>
      </div>
      <div className="api-scroll">{d.doc ? <JsonView value={d.doc} className="api-json-tree" /> : d.error ? <pre className="api-raw">{d.error}</pre> : <Loader2 size={14} className="spin" />}</div>
    </div>
  );
};
