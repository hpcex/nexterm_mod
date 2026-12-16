// Markdown docs of a request, folder or the collection: edit or preview (rendered with the
// escaping renderer of the file preview, so a collection cannot inject markup).
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { renderMarkdown } from "../../utils/markdownLite";
import { backend } from "../../services/backend";
import { CodeEditor } from "./CodeEditor";

export const DocsEditor: React.FC<{ value: string; onChange: (text: string) => void; readOnly?: boolean }> = ({ value, onChange, readOnly }) => {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(() => !value.trim() && !readOnly);
  const html = useMemo(() => (editing ? "" : renderMarkdown(value)), [editing, value]);
  return (
    <div className="api-docs">
      <div className="api-seg api-docs-bar">
        <button type="button" className={`btn-ghost btn-xs ${!editing ? "active" : ""}`} onClick={() => setEditing(false)}>
          {t("api.docs.preview")}
        </button>
        <button type="button" className={`btn-ghost btn-xs ${editing ? "active" : ""}`} disabled={readOnly} onClick={() => setEditing(true)}>
          {t("api.docs.edit")}
        </button>
      </div>
      {editing ? (
        <CodeEditor className="api-docs-code" language="markdown" lineNumbers={false} value={value} onChange={onChange} placeholder={t("api.docs.placeholder")} />
      ) : value.trim() ? (
        // renderMarkdown escapes everything first and keeps only http(s) / mailto links.
        <div
          className="api-docs-view preview-markdown"
          onClick={(e) => {
            const a = (e.target as HTMLElement).closest("a");
            if (!a) return;
            e.preventDefault();
            void backend.openExternal(a.href);
          }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <div className="api-empty-hint">{t("api.docs.empty")}</div>
      )}
    </div>
  );
};
