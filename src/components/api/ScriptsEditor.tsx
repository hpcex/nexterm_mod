// Scripts of a request, folder or the collection (`runtime.scripts` / `request.scripts`): one
// JavaScript editor per phase, Bruno's `bru` / `req` / `res` API.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { list, str, type Json } from "../../utils/apiJson";
import { SCRIPT_PHASES as PHASES, withScript } from "../../utils/apiDoc";
import { CodeEditor } from "./CodeEditor";

export interface ScriptsEditorProps {
  scripts: unknown;
  onChange: (scripts: Json[] | undefined) => void;
  readOnly?: boolean;
}

export const ScriptsEditor: React.FC<ScriptsEditorProps> = ({ scripts, onChange, readOnly }) => {
  const { t } = useTranslation();
  const all = list(scripts);
  const extra = all.map((s) => str(s.type)).filter((x) => x && !(PHASES as readonly string[]).includes(x));
  const phases = [...PHASES, ...extra];
  const [phase, setPhase] = useState<string>(() => phases.find((p) => all.some((s) => s.type === p && str(s.code).trim())) ?? "before-request");
  const code = str(all.find((s) => s.type === phase)?.code);

  return (
    <div className="api-scripts">
      <div className="api-seg api-scripts-phases">
        {phases.map((p) => {
          const has = all.some((s) => s.type === p && str(s.code).trim());
          return (
            <button key={p} type="button" className={`btn-ghost btn-xs ${p === phase ? "active" : ""}`} onClick={() => setPhase(p)}>
              {t(`api.script.${p}`, { defaultValue: p })}
              {has && <span className="api-dot" />}
            </button>
          );
        })}
        <span className="api-scripts-hint">{t(`api.script.hint.${phase}`, { defaultValue: "" })}</span>
      </div>
      <CodeEditor
        key={phase}
        className="api-scripts-code"
        language="javascript"
        value={code}
        readOnly={readOnly}
        placeholder={t("api.script.placeholder")}
        onChange={(text) => {
          const next = withScript(all, phase, text);
          onChange(next.length ? next : undefined);
        }}
      />
    </div>
  );
};
