// "Get access token / Refresh / Clear" of an OAuth 2 auth form (request, folder or collection),
// and the token the backend has cached for it (`api_oauth2_list`, per collection on this
// computer). Authorization code and implicit flows open a sign-in window in the backend.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, KeyRound, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import { oauth2CacheKey, tokenFacts } from "../../utils/apiAuth";
import type { Json } from "../../utils/apiJson";
import type { ApiRequestSettings } from "../../types/api";
import { lookupVar } from "../../utils/apiVars";
import { JsonView } from "../JsonView";
import { useApiPane, useVarIndex } from "./context";

type Token = { url: string; credentialsId: string; credentials: Record<string, unknown> };

/** `requestSettings`: an unsaved request's own settings (its token goes out the way the request does). */
export const OAuth2Panel: React.FC<{ auth: Json; path: string; item?: Json; requestSettings?: ApiRequestSettings }> = ({ auth, path, item, requestSettings }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const vars = useVarIndex();
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [busy, setBusy] = useState<"fetch" | "refresh" | "clear" | null>(null);
  const [error, setError] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const key = useMemo(() => oauth2CacheKey(auth, (n) => lookupVar(vars, n)), [auth, vars]);

  const load = useCallback(() => {
    void apiBackend
      .oauth2List(pane.root)
      .then(setTokens)
      .catch(() => setTokens([]));
  }, [pane.root]);
  useEffect(load, [load]);

  // The token of this form; when its URL has secret variables, the only one with its id.
  const mine = useMemo(() => {
    const list = tokens ?? [];
    if (key.url !== null) return list.find((x) => x.url === key.url && x.credentialsId === key.credentialsId) ?? null;
    const same = list.filter((x) => x.credentialsId === key.credentialsId);
    return same.length === 1 ? same[0] : null;
  }, [tokens, key]);
  const facts = mine ? tokenFacts(mine.credentials) : null;
  const expired = facts?.expiresAt !== undefined && facts.expiresAt < Date.now();

  const act = async (action: "fetch" | "refresh" | "clear") => {
    setBusy(action);
    setError("");
    try {
      await apiBackend.oauth2(pane.paneId, { root: pane.root, path, item, environment: pane.environment || undefined, requestSettings, auth, action });
      if (action !== "clear") pane.toast(t("api.oauth.got"));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
      load();
    }
  };

  return (
    <div className="api-oauth">
      <div className="api-oauth-actions">
        <button type="button" className="btn-primary btn-xs" disabled={Boolean(busy)} onClick={() => void act("fetch")}>
          {busy === "fetch" ? <Loader2 size={12} className="spin" /> : <KeyRound size={12} />} {t("api.oauth.fetch")}
        </button>
        <button type="button" className="btn-ghost btn-xs" disabled={Boolean(busy) || !facts?.refresh} title={facts && !facts.refresh ? t("api.oauth.noRefresh") : undefined} onClick={() => void act("refresh")}>
          {busy === "refresh" ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} {t("api.oauth.refresh")}
        </button>
        <button type="button" className="btn-ghost btn-xs" disabled={Boolean(busy) || !mine} onClick={() => void act("clear")}>
          <Trash2 size={12} /> {t("api.oauth.clear")}
        </button>
      </div>
      {error && <pre className="api-raw api-danger api-oauth-error">{error}</pre>}
      {tokens === null ? (
        <Loader2 size={12} className="spin" />
      ) : mine && facts ? (
        <div className="api-oauth-token">
          <div className="api-form-row">
            <span className="api-form-label">{t("api.oauth.token")}</span>
            <code className="api-oauth-value" title={facts.accessToken}>
              {facts.accessToken ? `${facts.accessToken.slice(0, 24)}${facts.accessToken.length > 24 ? "…" : ""}` : "—"}
            </code>
            {facts.accessToken && (
              <button type="button" className="btn-ghost btn-xs" title={t("api.oauth.copy")} onClick={() => void backend.writeClipboard(facts.accessToken).then(() => pane.toast(t("api.code.copied")))}>
                <Copy size={12} />
              </button>
            )}
          </div>
          <div className="api-form-row">
            <span className="api-form-label" />
            <span className="api-muted">
              {[
                facts.tokenType,
                facts.expiresAt !== undefined ? (expired ? t("api.oauth.expired") : t("api.oauth.expires", { time: new Date(facts.expiresAt).toLocaleString() })) : t("api.oauth.noExpiry"),
                facts.refresh ? t("api.oauth.hasRefresh") : "",
                facts.idToken ? "id_token" : "",
                facts.scope ? `scope: ${facts.scope}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <button type="button" className="btn-ghost btn-xs" onClick={() => setShowRaw((v) => !v)}>
              {showRaw ? t("api.examples.hide") : t("api.examples.show")}
            </button>
          </div>
          {showRaw && <JsonView value={mine.credentials} className="api-json-tree" />}
        </div>
      ) : (
        <div className="api-muted api-oauth-none">{t("api.oauth.none")}</div>
      )}
      <div className="api-muted">{t("api.oauth.note")}</div>
    </div>
  );
};
