// The method picker of gRPC requests: services and methods from server reflection or the
// request's .proto files, with a search, the source choice, a refresh and the warnings of the
// last load. Like the route picker it is a popover on a button.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, ChevronDown, Loader2, RotateCw, Search } from "lucide-react";
import type { ApiGrpcDescription, ApiGrpcMethod } from "../../types/api";
import { filterMethods, methodCount, methodKey, shortMethod } from "../../utils/apiGrpc";
import "../../styles/api-streams.css";

export type GrpcSource = "reflection" | "proto";

export interface GrpcMethodPickerProps {
  /** The saved method (`/pkg.Service/Method`). */
  method: string;
  desc: ApiGrpcDescription | null;
  loading: boolean;
  /** The last load failed. */
  error: string;
  source: GrpcSource;
  onSource: (s: GrpcSource) => void;
  onRefresh: () => void;
  onPick: (m: ApiGrpcMethod) => void;
  readOnly?: boolean;
}

export const GrpcMethodPicker: React.FC<GrpcMethodPickerProps> = ({ method, desc, loading, error, source, onSource, onRefresh, onPick, readOnly }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => filterMethods(desc, query), [desc, query]);
  const current = methodKey(method);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (pop.current?.contains(e.target as Node) || button.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  // Opening with nothing loaded loads the methods.
  const toggle = () => {
    if (!open && !desc && !loading) onRefresh();
    setOpen((o) => !o);
  };
  const r = button.current?.getBoundingClientRect();

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`api-route-btn api-grpc-method ${error ? "failed" : ""}`}
        title={error ? `${method || t("api.grpc.selectMethod")}\n${error}` : method || t("api.grpc.selectMethod")}
        onClick={toggle}
      >
        {loading && <Loader2 size={12} className="spin" />}
        <span className={`api-route-label ${method ? "" : "api-muted"}`}>{method ? shortMethod(method) : t("api.grpc.selectMethod")}</span>
        <ChevronDown size={11} />
      </button>
      {open &&
        r &&
        createPortal(
          <div ref={pop} className="api-route-pop api-grpc-pop" style={{ left: Math.max(4, Math.min(r.left, window.innerWidth - 424)), top: r.bottom + 4 }}>
            <div className="api-grpc-pop-head">
              <div className="api-seg">
                {(["reflection", "proto"] as const).map((s) => (
                  <button key={s} type="button" className={`btn-ghost btn-xs ${source === s ? "active" : ""}`} onClick={() => onSource(s)}>
                    {t(`api.grpc.source.${s}`)}
                  </button>
                ))}
              </div>
              <span className="api-spacer" />
              {desc && <span className="api-muted">{t("api.grpc.methodCount", { count: methodCount(desc) })}</span>}
              <button type="button" className="btn-ghost btn-xs" title={t("api.grpc.refresh")} disabled={loading} onClick={onRefresh}>
                {loading ? <Loader2 size={12} className="spin" /> : <RotateCw size={12} />}
              </button>
            </div>
            <div className="api-route-search">
              <Search size={12} />
              <input className="text-input" autoFocus placeholder={t("api.grpc.searchMethod")} value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            {error && (
              <div className="api-grpc-pop-error">
                <AlertTriangle size={12} />
                <span className="api-break">{error}</span>
              </div>
            )}
            {desc && desc.warnings.length > 0 && (
              <div className="api-grpc-pop-warn" title={desc.warnings.join("\n")}>
                <AlertTriangle size={12} />
                <span>{desc.warnings.length === 1 ? desc.warnings[0] : t("api.grpc.warnings", { count: desc.warnings.length, first: desc.warnings[0] })}</span>
              </div>
            )}
            <div className="api-route-list api-grpc-list">
              {loading && !desc && <div className="api-route-empty">{t("api.grpc.loading")}</div>}
              {!loading && !desc && !error && <div className="api-route-empty">{t("api.grpc.notLoaded")}</div>}
              {desc && !groups.length && <div className="api-route-empty">{methodCount(desc) ? t("api.grpc.noMatch") : t("api.grpc.noMethods")}</div>}
              {groups.map((g) => (
                <React.Fragment key={g.name}>
                  <div className="api-grpc-service" title={[g.name, desc?.services.find((s) => s.name === g.name)?.description].filter(Boolean).join("\n")}>
                    {g.name}
                  </div>
                  {g.methods.map((m) => {
                    const on = methodKey(m.path) === current;
                    return (
                      <div
                        key={m.path}
                        className={`api-route-item ${on ? "on" : ""} ${readOnly ? "disabled" : ""}`}
                        title={[m.fullName, `${m.inputType} → ${m.outputType}`, m.description].filter(Boolean).join("\n")}
                        onClick={() => {
                          if (readOnly) return;
                          onPick(m);
                          setOpen(false);
                        }}
                      >
                        <span className="api-route-check">{on && <Check size={12} />}</span>
                        <span className="api-route-name">{m.name}</span>
                        <span className={`api-badge api-grpc-kind api-grpc-kind-${m.kind}`}>{t(`api.grpc.kind.${m.kind}`)}</span>
                      </div>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
            {desc && (
              <div className="api-route-foot">
                <span className="api-muted">{t(`api.grpc.loadedFrom.${desc.source}`)}</span>
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
};
