// The "请求过程" (exchanges) tab of a response: every exchange on the wire (redirect and
// authentication hops, OAuth 2 token requests) with the request line and headers sent, the status
// line and headers received (`HeadersView`) and its TLS certificate. Times, traffic, protocol,
// route and connection reuse are on the Performance tab (`PerfView`), not repeated here.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Lock, ShieldAlert } from "lucide-react";
import type { ApiExchange } from "../../types/api";
import { statusClass } from "../../utils/apiResponse";
import { ignoredTlsKeys } from "../../utils/apiTrust";
import { HeadersView } from "./HeadersView";

const Exchange: React.FC<{ ex: ApiExchange; index: number; count: number; open: boolean }> = ({ ex, index, count, open: initiallyOpen }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(initiallyOpen);
  const cert = ex.tls?.certificate;
  const ignored = ignoredTlsKeys(ex.tls?.ignored);
  return (
    <div className="api-tl-ex">
      <div className="api-tl-head" onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {count > 1 && <span className="api-tl-index">{index + 1}</span>}
        <span className="api-tl-method">{ex.method}</span>
        <span className="api-tl-url" title={ex.url}>
          {ex.url}
        </span>
        <span className={`api-status api-status-${statusClass(ex.status)}`}>{ex.status || "—"}</span>
        {ex.tokenRequest && <span className="api-badge">{t("apiPerf.followed.token")}</span>}
        {ex.followedBy && <span className="api-badge">{t(`api.timeline.followed.${ex.followedBy}`)}</span>}
      </div>
      {open && (
        <div className="api-tl-body">
          {ex.tls && (
            <div className="api-tl-tlsinfo">
              <div className="api-tl-section">
                {ex.tls.insecure ? <ShieldAlert size={12} className="api-danger" /> : <Lock size={12} />} TLS
                {ex.tls.alpn && <span className="api-badge">ALPN {ex.tls.alpn}</span>}
                {ex.tls.insecure && <span className="api-badge api-badge-danger">{t("api.timeline.insecure")}</span>}
              </div>
              {ignored.length > 0 && (
                <div className="api-hint">
                  <ShieldAlert size={12} className="api-danger" />
                  {t("api.security.ignoredTls", { list: ignored.map((k) => t(`api.security.feature.${k}`, { detail: "" }).trim()).join(t("api.security.listSep")) })}
                </div>
              )}
              {cert && (
                <div className="api-tl-grid">
                  <span>{t("api.timeline.subject")}</span>
                  <span>{cert.subject}</span>
                  <span>{t("api.timeline.issuer")}</span>
                  <span>{cert.issuer}</span>
                  <span>{t("api.timeline.valid")}</span>
                  <span>
                    {cert.notBefore} — {cert.notAfter}
                  </span>
                  {cert.dnsNames.length > 0 && (
                    <>
                      <span>{t("api.timeline.names")}</span>
                      <span>{cert.dnsNames.join(", ")}</span>
                    </>
                  )}
                  <span>{t("api.timeline.serial")}</span>
                  <span className="mono">{cert.serial}</span>
                  <span>SHA-256</span>
                  <span className="mono api-break">{cert.sha256}</span>
                </div>
              )}
            </div>
          )}
          <div className="api-tl-section">{t("api.timeline.requestHeaders")}</div>
          <div className="api-tl-line mono">
            {ex.method} {ex.url} {ex.httpVersion}
          </div>
          <HeadersView headers={ex.requestHeaders} compact />
          <div className="api-tl-section">{t("api.timeline.responseHeaders")}</div>
          <div className="api-tl-line mono">
            {ex.httpVersion} {ex.status} {ex.statusText}
          </div>
          <HeadersView headers={ex.responseHeaders} compact />
        </div>
      )}
    </div>
  );
};

export const TimelineView: React.FC<{ timeline: ApiExchange[] }> = ({ timeline }) => {
  const { t } = useTranslation();
  if (!timeline.length) return <div className="api-empty-hint">{t("api.timeline.empty")}</div>;
  return (
    <div className="api-tl">
      {timeline.map((ex, i) => (
        <Exchange key={i} ex={ex} index={i} count={timeline.length} open={i === timeline.length - 1} />
      ))}
    </div>
  );
};
