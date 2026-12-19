import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Braces, X } from "lucide-react";
import type { QuickCommand } from "../types/domain";
import { quickPayload, type QuickVariable } from "../utils/quickCommands";

export interface QuickVarsRequest {
  command: QuickCommand;
  /** Variables to ask for, in order. */
  asked: QuickVariable[];
  /** Values already known (built-ins from the terminal). */
  known: Record<string, string>;
  /** Starting values of the asked ones (last used, else the default). */
  initial: Record<string, string>;
}

/** Fill in a quick command's variables before it is sent; Enter = send, Esc = cancel. */
export const QuickVarsDialog: React.FC<{
  request: QuickVarsRequest;
  onSend: (values: Record<string, string>) => void;
  onCancel: () => void;
}> = ({ request, onSend, onCancel }) => {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<string, string>>(request.initial);
  const firstRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    firstRef.current?.focus();
    firstRef.current?.select();
  }, []);

  const all = { ...request.known, ...values };
  // Shown as one line per line break; Enter shown as ⏎.
  const preview = quickPayload(request.command, all).replace(/\r/g, "⏎\n").replace(/\n$/, "");
  const send = () => onSend(values);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <div className="modal-panel confirm-panel quick-vars-panel" role="dialog">
        <div className="modal-header">
          <h3>
            <Braces size={16} /> {request.command.label || t("quickVars.title")}
          </h3>
          <button type="button" className="icon-btn" onClick={onCancel}>
            <X size={16} />
          </button>
        </div>
        <form
          className="modal-body quick-var-panel-body"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {request.asked.map((v, i) => (
            <label key={v.name} className="field">
              <span>{v.builtin ? t(`quickVars.builtin.${v.builtin}`) : v.name}</span>
              <input
                ref={i === 0 ? firstRef : undefined}
                className="text-input mono"
                spellCheck={false}
                value={values[v.name] ?? ""}
                placeholder={v.defaultValue}
                onChange={(e) => setValues((prev) => ({ ...prev, [v.name]: e.target.value }))}
              />
            </label>
          ))}
          <div className="quick-var-label">{t("quickVars.preview")}</div>
          <pre className="confirm-detail mono quick-var-preview">{preview}</pre>
          <div className="modal-footer">
            <button type="button" className="btn-ghost" onClick={onCancel}>
              {t("confirm.cancel")}
            </button>
            <button type="submit" className="btn-primary">
              {t("quickVars.send")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
