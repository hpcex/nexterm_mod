// The Auth sub-tab of requests, folders and the collection: a kind picker and the kind's form
// (`utils/apiAuth.ts` maps it to the OpenCollection fields).
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Info } from "lucide-react";
import { AUTH_KINDS, authFields, authForKind, authKind, type AuthField, type AuthKind } from "../../utils/apiAuth";
import { isObject } from "../../utils/apiJson";
import { isNtlmWindowsLogon, withNtlmWindowsLogon } from "../../utils/apiTrust";
import type { ApiRequestSettings } from "../../types/api";
import { OAuth2Panel } from "./OAuth2Panel";
import { VarInput } from "./VarInput";

export interface AuthEditorProps {
  auth: unknown;
  onChange: (auth: unknown) => void;
  /** Requests and folders can inherit; the collection cannot. */
  allowInherit: boolean;
  /** Where an inherited auth comes from ("collection" or a folder name) and its kind. */
  inherited?: { from: string; kind: AuthKind } | null;
  readOnly?: boolean;
  /** The file the auth is in (request, `folder.yml`, `opencollection.yml`): OAuth 2 gets token buttons. */
  filePath?: string;
  /** The request with its unsaved edits (a new request has no file yet). */
  fileItem?: Record<string, unknown>;
  /** An unsaved request's own settings (its token requests take its proxy). */
  fileSettings?: ApiRequestSettings;
}

export const AuthEditor: React.FC<AuthEditorProps> = ({ auth, onChange, allowInherit, inherited, readOnly, filePath, fileItem, fileSettings }) => {
  const { t } = useTranslation();
  const kind = authKind(auth);
  const obj = isObject(auth) ? auth : {};
  // NTLM with no user name and password signs in as the Windows logon (SSPI); unticking shows the
  // (still empty) account fields.
  const [ntlmManual, setNtlmManual] = useState(false);
  useEffect(() => setNtlmManual(false), [filePath]);
  const ntlmLogon = kind === "ntlm" && isNtlmWindowsLogon(auth);
  const windowsLogon = ntlmLogon && !ntlmManual;
  const fields = windowsLogon ? [] : authFields(auth).filter((f) => !f.when || f.when(obj));
  const kinds = AUTH_KINDS.filter((k) => allowInherit || k !== "inherit");

  const optionLabel = (v: string) => {
    const key = `api.auth.opt.${v}`;
    const s = t(key);
    return s === key ? v : s;
  };

  const field = (f: AuthField) => {
    const v = f.get(obj);
    const set = (x: string | boolean) => onChange(f.set(obj, x));
    switch (f.kind) {
      case "bool":
        return (
          <label className="checkbox-row api-auth-bool">
            <input type="checkbox" checked={v === true} disabled={readOnly} onChange={(e) => set(e.target.checked)} />
            <span>{t(`api.auth.f.${f.key}`)}</span>
          </label>
        );
      case "select":
        return (
          <select className="text-input" value={String(v)} disabled={readOnly} onChange={(e) => set(e.target.value)}>
            {!f.options?.some((o) => o.value === v) && <option value={String(v)}>{String(v) || "—"}</option>}
            {f.options?.map((o) => (
              <option key={o.value} value={o.value}>
                {optionLabel(o.value)}
              </option>
            ))}
          </select>
        );
      case "textarea":
        return <textarea className="text-input api-auth-textarea" spellCheck={false} value={String(v)} readOnly={readOnly} onChange={(e) => set(e.target.value)} />;
      case "number":
        return <input className="text-input" type="number" value={String(v)} readOnly={readOnly} onChange={(e) => set(e.target.value)} />;
      default:
        return <VarInput value={String(v)} secret={f.kind === "secret"} readOnly={readOnly} onChange={set} />;
    }
  };

  return (
    <div className="api-auth">
      <div className="api-form-row">
        <span className="api-form-label">{t("api.auth.kind")}</span>
        <select className="text-input api-auth-kind" value={kind} disabled={readOnly} onChange={(e) => onChange(authForKind(e.target.value as AuthKind, auth))}>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {t(`api.auth.k.${k}`)}
            </option>
          ))}
        </select>
      </div>
      {kind === "inherit" && (
        <div className="api-hint">
          <Info size={13} />
          {inherited
            ? inherited.kind === "none"
              ? t("api.auth.inheritNone", { from: inherited.from })
              : t("api.auth.inheritFrom", { from: inherited.from, kind: t(`api.auth.k.${inherited.kind}`) })
            : t("api.auth.inheritHint")}
        </div>
      )}
      {kind === "none" && <div className="api-hint">{t("api.auth.noneHint")}</div>}
      {kind === "ntlm" && (
        <div className="api-form-row">
          <span className="api-form-label" />
          <label className="checkbox-row api-auth-bool">
            <input
              type="checkbox"
              checked={windowsLogon}
              disabled={readOnly}
              onChange={(e) => {
                setNtlmManual(!e.target.checked);
                if (e.target.checked) onChange(withNtlmWindowsLogon(obj, true));
              }}
            />
            <span>{t("api.security.ntlm.windowsLogon")}</span>
          </label>
        </div>
      )}
      {windowsLogon && (
        <div className="api-hint">
          <Info size={13} />
          {t("api.security.ntlm.windowsLogonHint")}
        </div>
      )}
      {fields.map((f) =>
        f.kind === "bool" ? (
          <div key={f.key} className="api-form-row">
            <span className="api-form-label" />
            {field(f)}
          </div>
        ) : (
          <div key={f.key} className="api-form-row">
            <span className="api-form-label">{t(`api.auth.f.${f.key}`)}</span>
            <div className="api-form-value">{field(f)}</div>
          </div>
        )
      )}
      {ntlmLogon && !windowsLogon && <div className="api-muted api-section-hint">{t("api.security.ntlm.emptyMeansLogon")}</div>}
      {kind === "oauth2" && filePath !== undefined && <OAuth2Panel auth={obj} path={filePath} item={fileItem} requestSettings={fileSettings} />}
    </div>
  );
};
