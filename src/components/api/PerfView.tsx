// The Performance tab of a response, the at-a-glance view next to the detailed Timeline: request
// id, protocol, when it went out and how long it took; a waterfall of its phases (DNS, connect,
// TLS, upload, waiting, download, other) on one time axis, for the final round trip or each one
// (redirects, authentication, token requests); and the traffic: what was uploaded and downloaded,
// headers and bodies, compressed and decompressed. `PerfWaterfallView` also draws the connection
// of WebSocket and gRPC calls.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Copy } from "lucide-react";
import { backend } from "../../services/backend";
import type { ApiRunSummary } from "../../types/api";
import { formatClock, formatPerfMs, mainHops, perfTraffic, perfWaterfall, protocolText, validScope, type PerfBar, type PerfScope, type PerfWaterfall } from "../../utils/apiPerf";
import { formatBytes, statusClass } from "../../utils/apiResponse";
import { routeText } from "../../utils/apiRoute";
import "../../styles/api-perf.css";

/** What the handshake phase of a connection waterfall is. */
export type HandshakeKind = "upgrade" | "h2";

const Row: React.FC<{ label: string; hint?: string; bar: PerfBar; other?: boolean }> = ({ label, hint, bar, other }) => (
  <div className="api-perf-row" title={hint}>
    <span className="api-perf-label">{label}</span>
    <span className="api-perf-track">
      <span className={`api-perf-bar ${other ? "api-perf-bar-other" : ""}`} style={{ left: `${Math.min(bar.left, 100)}%`, width: `max(${Math.min(bar.width, 100)}%, 2px)` }} />
    </span>
    <span className="api-perf-ms">{formatPerfMs(bar.ms)}</span>
  </div>
);

/**
 * The phases of a waterfall, one row each, then "other" and the total. `heads`: a line above each
 * group (the round trips of "all").
 */
export const PerfWaterfallView: React.FC<{ wf: PerfWaterfall; totalLabel: string; handshake?: HandshakeKind; heads?: (hop: number) => React.ReactNode }> = ({ wf, totalLabel, handshake, heads }) => {
  const { t } = useTranslation();
  const label = (bar: PerfBar, tunnel: boolean): [string, string] => {
    const key = bar.phase === "connect" && tunnel ? "connectTunnel" : bar.phase === "handshake" && handshake ? handshake : bar.phase;
    return [t(`apiPerf.phase.${key}`), t(`apiPerf.phaseHint.${key}`)];
  };
  return (
    <div className="api-perf-wf">
      {wf.groups.map((g) => (
        <React.Fragment key={g.hop}>
          {heads?.(g.hop)}
          {g.reused && <div className="api-perf-note">{t("apiPerf.reusedNote")}</div>}
          {g.bars.map((b) => {
            const [text, hint] = label(b, g.tunnel);
            return <Row key={b.phase} label={text} hint={hint} bar={b} />;
          })}
        </React.Fragment>
      ))}
      {wf.other && <Row label={t("apiPerf.phase.other")} hint={t("apiPerf.phaseHint.other")} bar={wf.other} other />}
      <div className="api-perf-sep" />
      <div className="api-perf-row api-perf-total">
        <span className="api-perf-label">{totalLabel}</span>
        <span />
        <span className="api-perf-ms">{formatPerfMs(wf.totalMs)}</span>
      </div>
    </div>
  );
};

/** A size, or N/A where nothing was measured. */
const Size: React.FC<{ n: number | undefined }> = ({ n }) => {
  const { t } = useTranslation();
  return n === undefined ? (
    <span className="api-muted" title={t("apiPerf.naHint")}>
      {t("apiPerf.na")}
    </span>
  ) : (
    <span title={`${n.toLocaleString()} B`}>{formatBytes(n)}</span>
  );
};

const TrafficRow: React.FC<{ label: string; n: number | undefined; sub?: boolean }> = ({ label, n, sub }) => (
  <div className={`api-perf-trow ${sub ? "api-perf-sub" : ""}`}>
    <span className="api-perf-label">{label}</span>
    <span className="api-perf-size">
      <Size n={n} />
    </span>
  </div>
);

export const PerfView: React.FC<{ summary: ApiRunSummary; requestId?: string }> = ({ summary, requestId }) => {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<PerfScope | null>(null);
  const [copied, setCopied] = useState(false);
  const timeline = summary.timeline;
  if (!timeline.length) return <div className="api-empty-hint">{t("apiPerf.empty")}</div>;
  const scope = validScope(timeline, picked);
  const main = mainHops(timeline);
  const focusIndex = scope === "all" ? (main[main.length - 1] ?? 0) : scope;
  const focus = timeline[focusIndex];
  const wf = perfWaterfall(timeline, scope, summary.totalMs);
  const traffic = perfTraffic(summary, scope);
  const id = summary.requestId || requestId;
  const startedAt = scope === "all" ? (summary.startedAt ?? timeline[main[0]]?.startedAt) : focus.startedAt;
  const hopName = (i: number) => {
    const ex = timeline[i];
    if (ex.tokenRequest) return t("apiPerf.tokenHop", { n: timeline.slice(0, i + 1).filter((x) => x.tokenRequest).length });
    return t("apiPerf.hop", { n: main.indexOf(i) + 1 });
  };
  const copyId = () => {
    if (!id) return;
    void backend.writeClipboard(id);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  const grouped = scope === "all" && wf.groups.length > 1;

  return (
    <div className="api-perf">
      {summary.aborted && (
        <div className="api-warn-strip">
          <AlertTriangle size={13} />
          <span>{t("apiPerf.aborted")}</span>
        </div>
      )}
      <div className="api-perf-info">
        <span className="api-perf-key">{t("apiPerf.requestId")}</span>
        <span className="api-perf-id">
          {id ? (
            <>
              <span className="mono api-break" title={id}>
                {id}
              </span>
              <button type="button" className="btn-ghost btn-xs" title={copied ? t("apiPerf.copied") : t("apiPerf.copy")} onClick={copyId}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </>
          ) : (
            "—"
          )}
        </span>
        <span className="api-perf-key">{t("apiPerf.protocol")}</span>
        <span>{protocolText(focus) || "—"}</span>
        <span className="api-perf-key">{t("apiPerf.requestTime")}</span>
        <span className="mono">{formatClock(startedAt) || "—"}</span>
        <span className="api-perf-key">{t("apiPerf.totalTime")}</span>
        <span className="mono" title={t("apiPerf.totalTimeHint")}>
          {formatPerfMs(summary.totalMs)}
        </span>
        <span className="api-perf-key">{t("apiPerf.route")}</span>
        <span>{routeText(t, focus.route) || "—"}</span>
        <span className="api-perf-key">{t("apiPerf.remote")}</span>
        <span className="mono api-break">{focus.remoteAddr || "—"}</span>
        <span className="api-perf-key">{t("apiPerf.connection")}</span>
        <span>{focus.reusedConnection ? t("apiPerf.reusedConnection") : t("apiPerf.newConnection")}</span>
      </div>
      {timeline.length > 1 && (
        <div className="api-perf-hops" role="tablist" aria-label={t("apiPerf.hops")}>
          {main.length > 0 && (
            <button type="button" className={`btn-ghost btn-xs ${scope === "all" ? "active" : ""}`} onClick={() => setPicked("all")}>
              {t("apiPerf.allHops", { count: main.length })}
            </button>
          )}
          {timeline.map((ex, i) => (
            <button
              key={i}
              type="button"
              className={`btn-ghost btn-xs ${scope === i ? "active" : ""}`}
              title={`${ex.method} ${ex.url}`}
              onClick={() => setPicked(i)}
            >
              {hopName(i)}
              <span className={`api-status api-status-${statusClass(ex.status)}`}>{ex.status || "—"}</span>
              {ex.followedBy && <span className="api-muted">{t(`apiPerf.followed.${ex.followedBy}`)}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="api-perf-section">{t("apiPerf.timing")}</div>
      <PerfWaterfallView
        wf={wf}
        totalLabel={scope === "all" ? t("apiPerf.totalTime") : t("apiPerf.hopTotal")}
        heads={
          grouped
            ? (hop) => {
                const ex = timeline[hop];
                return (
                  <div className="api-perf-group">
                    <span>{hopName(hop)}</span>
                    <span className={`api-status api-status-${statusClass(ex.status)}`}>{ex.status || "—"}</span>
                    <span className="mono api-break">
                      {ex.method} {ex.url}
                    </span>
                  </div>
                );
              }
            : undefined
        }
      />
      <div className="api-perf-section">
        <span>{t("apiPerf.traffic")}</span>
        <span className="api-perf-section-total">
          {t("apiPerf.trafficTotal", { size: traffic.total === undefined ? t("apiPerf.na") : formatBytes(traffic.total) })}
        </span>
      </div>
      <div className="api-perf-traffic">
        <TrafficRow label={t("apiPerf.upload")} n={traffic.upload.total} />
        <TrafficRow label={t("apiPerf.header")} n={traffic.upload.header} sub />
        <TrafficRow label={t("apiPerf.requestBody")} n={traffic.upload.body} sub />
        <TrafficRow label={t("apiPerf.download")} n={traffic.download.total} />
        <TrafficRow label={t("apiPerf.header")} n={traffic.download.header} sub />
        <TrafficRow label={t("apiPerf.bodyCompressed")} n={traffic.download.bodyCompressed} sub />
        <TrafficRow label={t("apiPerf.bodyDecoded")} n={traffic.download.bodyDecoded} sub />
      </div>
      <div className="api-muted api-perf-hint">{t("apiPerf.trafficHint")}</div>
    </div>
  );
};
