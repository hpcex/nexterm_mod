// Collection trust (`src-tauri/src/api/trust.rs`): the strip at the top of a pane whose
// collection needs trust, and the Trust part of the collection settings (state, what it turns on,
// trust / revoke).
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiTrustState } from "../../types/api";
import { trustFeatures } from "../../utils/apiTrust";
import { useApiPane } from "./context";

const FeatureBadges: React.FC<{ trust: ApiTrustState }> = ({ trust }) => {
  const { t } = useTranslation();
  return (
    <>
      {trustFeatures(trust.features).map((f) => (
        <span key={f.key} className="api-badge" title={f.detail}>
          {t(`api.security.feature.${f.key}`, { detail: f.detail ?? "" }).trim()}
        </span>
      ))}
    </>
  );
};

/** The strip of a pane whose collection is not trusted but has something that needs trust. */
export const TrustBanner: React.FC<{ trust: ApiTrustState; onTrust: () => void }> = ({ trust, onTrust }) => {
  const { t } = useTranslation();
  if (trust.trusted || trust.managed || !trust.needsTrust) return null;
  return (
    <div className="api-warn-strip api-trust-strip" title={t("api.security.untrustedHint")}>
      <ShieldAlert size={13} />
      <span>{t("api.security.banner")}</span>
      <FeatureBadges trust={trust} />
      <button type="button" className="btn-primary btn-xs" onClick={onTrust}>
        {t("api.security.trust")}
      </button>
    </div>
  );
};

/** The Trust part of the collection settings. */
export const TrustSection: React.FC = () => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [trust, setTrust] = useState<ApiTrustState | null>(null);
  useEffect(() => {
    let live = true;
    void apiBackend
      .trust(pane.root)
      .then((s) => live && setTrust(s))
      .catch(() => live && setTrust(null));
    return () => {
      live = false;
    };
  }, [pane.root, pane.diskVersion]);
  if (!trust) return null;
  const set = async (on: boolean) => {
    try {
      await apiBackend.setTrust(pane.root, on);
      setTrust({ ...trust, trusted: on });
      // Every pane of the collection (this one too) reads the trust state again.
      apiBackend.notifyChanged(pane.root);
    } catch (e) {
      pane.toast(String(e));
    }
  };
  const trusted = trust.managed || trust.trusted;
  return (
    <>
      <div className="api-section-title">{t("api.security.section")}</div>
      <div className="api-form-row">
        {trusted ? <ShieldCheck size={13} className="api-ok" /> : <ShieldAlert size={13} className="api-danger" />}
        <span>{trust.managed ? t("api.security.managed") : trust.trusted ? t("api.security.trusted") : t("api.security.untrusted")}</span>
        {!trust.managed &&
          (trust.trusted ? (
            <button type="button" className="btn-ghost btn-xs" title={t("api.security.revokeHint")} onClick={() => void set(false)}>
              {t("api.security.revoke")}
            </button>
          ) : (
            <button type="button" className="btn-primary btn-xs" onClick={() => void set(true)}>
              {t("api.security.trust")}
            </button>
          ))}
      </div>
      {trust.needsTrust ? (
        <div className="api-form-row api-trust-features">
          <span className="api-muted">{trusted ? t("api.security.enabled") : t("api.security.enables")}</span>
          <FeatureBadges trust={trust} />
        </div>
      ) : (
        <div className="api-muted api-section-hint">{t("api.security.nothing")}</div>
      )}
      {!trusted && <div className="api-muted api-section-hint">{t("api.security.untrustedHint")}</div>}
    </>
  );
};
