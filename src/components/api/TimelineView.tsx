// The Timeline tab of a response: every exchange on the wire (redirect and authentication hops),
// with the request line, headers sent and received, route, address, HTTP version, TLS
// certificate and the phases of its time.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Lock, ShieldAlert } from "lucide-react";
import type { ApiExchange } from "../../types/api";
import { formatBytes, formatMs, statusClass, timingBars } from "../../utils/apiResponse";
import { ignoredTlsKeys } from "../../utils/apiTrust";
import { routeText } from "../../utils/apiRoute";

const HeaderList: React.FC<{ headers: [string, string][] }> = ({ headers }) => (
  <div className="api-tl-headers">
    {headers.map(([k, v], i) => (
      <div key={i} className="api-tl-header">
        <span className="api-tl-hname">{k}:</span> <span className="api-tl-hvalue">{v}</span>
      </div>
    ))}
  </div>
);

const Exchange: React.FC<{ ex: ApiExchange; index: number; count: number; open: boolean }> = ({ ex, index, count, open: initiallyOpen }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(initiallyOpen);
  const bars = timingBars(ex.timings);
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
        <span className="api-muted">{formatMs(ex.timings.totalMs)}</span>
        {ex.followedBy && <span className="api-badge">{t(`api.timeline.followed.${ex.followedBy}`)}</span>}
      </div>
      <div className="api-tl-bar" title={bars.map((b) => `${t(`api.timeline.phase.${b.phase}`)} ${formatMs(b.ms)}`).join("\n")}>
        {bars.map((b) => (
          <span key={b.phase} className={`api-tl-seg api-tl-${b.phase}`} style={{ left: `${b.left}%`, width: `max(${b.width}%, 1px)` }} />
        ))}
      </div>
      {open && (
        <div className="api-tl-body">
          <div className="api-tl-grid">
            <span>{t("api.timeline.version")}</span>
            <span>{ex.httpVersion || "—"}</span>
            <span>{t("api.timeline.route")}</span>
            <span>{routeText(t, ex.route) || "—"}</span>
            <span>{t("api.timeline.remote")}</span>
            <span>{ex.remoteAddr || "—"}</span>
            <span>{t("api.timeline.connection")}</span>
            <span>{ex.reusedConnection ? t("api.timeline.reused") : t("api.timeline.new")}</span>
            <span>{t("api.timeline.sentBody")}</span>
            <span>{formatBytes(ex.requestBodySize)}</span>
          </div>
          <div className="api-tl-phases">
            {bars.map((b) => (
              <div key={b.phase} className="api-tl-phase">
                <span className={`api-tl-swatch api-tl-${b.phase}`} />
                <span>{t(`api.timeline.phase.${b.phase}`)}</span>
                <span className="api-muted">{formatMs(b.ms)}</span>
              </div>
            ))}
            <div className="api-tl-phase api-tl-total">
              <span />
              <span>{t("api.timeline.total")}</span>
              <span>{formatMs(ex.timings.totalMs)}</span>
            </div>
          </div>
          {ex.tls && (
            <div className="api-tl-tls">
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
          <HeaderList headers={ex.requestHeaders} />
          <div className="api-tl-section">{t("api.timeline.responseHeaders")}</div>
          <div className="api-tl-line mono">
            {ex.httpVersion} {ex.status} {ex.statusText}
          </div>
          <HeaderList headers={ex.responseHeaders} />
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
