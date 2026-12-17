// Scripts of a request, folder or the collection (`runtime.scripts` / `request.scripts`): one
// JavaScript editor per phase, Bruno's `bru` / `req` / `res` API. gRPC requests pass their four
// hooks as `types` (`bru.grpc.*`); script entries of other types stay untouched.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { list, str, type Json } from "../../utils/apiJson";
import { SCRIPT_PHASES, withScript } from "../../utils/apiDoc";
import { CodeEditor } from "./CodeEditor";

export interface ScriptsEditorProps {
  scripts: unknown;
  onChange: (scripts: Json[] | undefined) => void;
  readOnly?: boolean;
  /** The script types edited here (HTTP's phases by default). */
  types?: readonly string[];
  /** Also offer the file's script types that are not in `types` (HTTP: yes). */
  showOthers?: boolean;
  /** Button label and hint of a type (default: `api.script.<type>` / `api.script.hint.<type>`). */
  label?: (type: string) => string;
  hint?: (type: string) => string;
  /** Shown above the editors (a notice). */
  notice?: React.ReactNode;
  /** The empty editor's placeholder (default: Bruno's `bru` / `req` / `res`). */
  placeholder?: string;
}

export const ScriptsEditor: React.FC<ScriptsEditorProps> = ({ scripts, onChange, readOnly, types = SCRIPT_PHASES, showOthers = true, label, hint, notice, placeholder }) => {
  const { t } = useTranslation();
  const all = list(scripts);
  const extra = showOthers ? all.map((s) => str(s.type)).filter((x) => x && !types.includes(x)) : [];
  const phases = [...types, ...extra];
  const [phase, setPhase] = useState<string>(() => phases.find((p) => all.some((s) => s.type === p && str(s.code).trim())) ?? types[0]);
  const code = str(all.find((s) => s.type === phase)?.code);
  const labelOf = label ?? ((p: string) => t(`api.script.${p}`, { defaultValue: p }));
  const hintOf = hint ?? ((p: string) => t(`api.script.hint.${p}`, { defaultValue: "" }));

  return (
    <div className="api-scripts">
      {notice}
      <div className="api-seg api-scripts-phases">
        {phases.map((p) => {
          const has = all.some((s) => s.type === p && str(s.code).trim());
          return (
            <button key={p} type="button" className={`btn-ghost btn-xs ${p === phase ? "active" : ""}`} onClick={() => setPhase(p)}>
              {labelOf(p)}
              {has && <span className="api-dot" />}
            </button>
          );
        })}
        <span className="api-scripts-hint">{hintOf(phase)}</span>
      </div>
      <CodeEditor
        key={phase}
        className="api-scripts-code"
        language="javascript"
        value={code}
        readOnly={readOnly}
        placeholder={placeholder ?? t("api.script.placeholder")}
        onChange={(text) => {
          const next = withScript(all, phase, text);
          onChange(next.length ? next : undefined);
        }}
      />
    </div>
  );
};
