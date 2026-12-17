import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Link } from "lucide-react";
import { backend } from "../services/backend";
import type { DbConfig, DbTlsMode, ProxyConfig } from "../types/domain";
import { PasswordInput } from "./PasswordInput";
import { DB_ENGINE_LABELS, DB_VARIANTS, dbDefaultPort, parseDbUrl, type ParsedDbUrl } from "../utils/dbSession";

interface Props {
  cfg: DbConfig;
  onCfg: (patch: Partial<DbConfig>) => void;
  host: string;
  port: number;
  onHost: (host: string) => void;
  onPort: (port: number) => void;
  /** Login fields (with the credential picker) rendered by the session form. */
  login: React.ReactNode;
  /** A pasted connection URL filled in host / port / login. */
  onUrl: (p: ParsedDbUrl) => void;
}

const TLS_MODES: DbTlsMode[] = ["", "disable", "prefer", "require", "verify-ca", "verify-full"];

/** SOCKS / HTTP proxy for a database session (ProxyCommand is not offered). */
export const DbProxyFields: React.FC<{ proxy: ProxyConfig; onChange: (p: ProxyConfig) => void }> = ({ proxy, onChange }) => {
  const { t } = useTranslation();
  const set = (patch: Partial<ProxyConfig>) => onChange({ ...proxy, ...patch });
  const off = proxy.kind === "none";
  return (
    <>
      <div className="form-grid-3">
        <label className="field">
          <span>{t("adv.proxy")}</span>
          <select className="text-input" value={proxy.kind === "command" ? "none" : proxy.kind} onChange={(e) => set({ kind: e.target.value as ProxyConfig["kind"] })}>
            <option value="none">{t("adv.proxyNone")}</option>
            <option value="socks5">SOCKS5</option>
            <option value="socks4">SOCKS4</option>
            <option value="http">HTTP</option>
          </select>
        </label>
        <label className="field">
          <span>{t("adv.proxyHost")}</span>
          <input className="text-input" disabled={off} value={proxy.host} placeholder="127.0.0.1" onChange={(e) => set({ host: e.target.value })} />
        </label>
        <label className="field">
          <span>{t("sessionModal.port")}</span>
          <input type="number" className="text-input" disabled={off} value={proxy.port} min={1} max={65535} onChange={(e) => set({ port: Number(e.target.value) })} />
        </label>
      </div>
      {!off && proxy.kind !== "socks4" && (
        <div className="form-grid-2">
          <label className="field">
            <span>{t("sessionModal.username")}</span>
            <input className="text-input" value={proxy.username ?? ""} onChange={(e) => set({ username: e.target.value })} />
          </label>
          <label className="field">
            <span>{t("sessionModal.pwdLabel")}</span>
            <PasswordInput value={proxy.password ?? ""} onChange={(password) => set({ password })} />
          </label>
        </div>
      )}
    </>
  );
};

/** The connection part of the session form for database sessions. */
export const DbSessionFields: React.FC<Props> = ({ cfg, onCfg, host, port, onHost, onPort, login, onUrl }) => {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  const opt = (k: string) => (cfg.options?.[k] as string | number | boolean | undefined) ?? "";
  const setOpt = (k: string, v: unknown) => {
    const next = { ...(cfg.options ?? {}) };
    if (v === "" || v === undefined || v === null || v === false) delete next[k];
    else next[k] = v;
    onCfg({ options: Object.keys(next).length ? next : null });
  };
  const tls = cfg.tls ?? { mode: "" as DbTlsMode, caFile: "", clientCert: "", clientKey: "" };
  const setTls = (patch: Partial<typeof tls>) => {
    const next = { ...tls, ...patch };
    onCfg({ tls: next.mode || next.caFile || next.clientCert || next.clientKey ? next : null });
  };

  const pickVariant = (variant: string) => {
    const oldDefault = dbDefaultPort(cfg.engine, cfg.variant);
    onCfg({ variant });
    if (!port || port === oldDefault) onPort(dbDefaultPort(cfg.engine, variant));
  };

  const pickFile = async (key: "file" | "caFile" | "clientCert" | "clientKey") => {
    const extensions = key === "file" ? ["db", "sqlite", "sqlite3", "db3"] : ["pem", "crt", "cer", "key"];
    const p = await backend.pickFile(t("db.form.pickFile"), extensions);
    if (!p) return;
    if (key === "file") onCfg({ file: p });
    else setTls({ [key]: p });
  };

  const applyUrl = () => {
    const p = parseDbUrl(url);
    if (!p) return;
    onUrl(p);
    setUrl("");
  };

  const sqlite = cfg.engine === "sqlite";
  const variants = DB_VARIANTS[cfg.engine] ?? [];
  const mongoUri = typeof cfg.options?.uri === "string" ? (cfg.options.uri as string) : "";

  return (
    <>
      <div className="form-grid-2">
        {variants.length > 0 ? (
          <label className="field" title={t("db.form.variantTip")}>
            <span>{t("db.form.variant")}</span>
            <select className="text-input" value={cfg.variant} onChange={(e) => pickVariant(e.target.value)}>
              <option value="">{DB_ENGINE_LABELS[cfg.engine]}</option>
              {variants.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="field">
            <span>{t("db.form.url")}</span>
            <div className="input-with-btn">
              <input className="text-input" value={url} placeholder={t("db.form.urlPlaceholder")} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), applyUrl())} />
              <button type="button" className="btn-secondary" disabled={!parseDbUrl(url)} onClick={applyUrl} title={t("db.form.applyUrl")}>
                <Link size={14} />
              </button>
            </div>
          </label>
        )}
      </div>

      {sqlite ? (
        <>
          <label className="field">
            <span>{t("db.form.file")}</span>
            <div className="input-with-btn">
              <input className="text-input" value={cfg.file} placeholder="C:\data\app.db" onChange={(e) => onCfg({ file: e.target.value })} required />
              <button type="button" className="btn-secondary" onClick={() => void pickFile("file")}>
                <FolderOpen size={14} />
              </button>
            </div>
          </label>
          <label className="checkbox-row">
            <input type="checkbox" checked={opt("create") === true} onChange={(e) => setOpt("create", e.target.checked)} />
            <span>{t("db.form.create")}</span>
          </label>
        </>
      ) : (
        <>
          {variants.length > 0 && (
            <label className="field">
              <span>{t("db.form.url")}</span>
              <div className="input-with-btn">
                <input className="text-input" value={url} placeholder={t("db.form.urlPlaceholder")} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), applyUrl())} />
                <button type="button" className="btn-secondary" disabled={!parseDbUrl(url)} onClick={applyUrl} title={t("db.form.applyUrl")}>
                  <Link size={14} />
                </button>
              </div>
            </label>
          )}
          {cfg.engine === "mongodb" && (
            <label className="field" title={t("db.form.mongoUriTip")}>
              <span>{t("db.form.mongoUri")}</span>
              <input className="text-input" value={mongoUri} placeholder="mongodb+srv://cluster0.example.net/?retryWrites=true" onChange={(e) => setOpt("uri", e.target.value.replace(/^([a-z+]+:\/\/[^:/@]+):[^@/]*@/i, "$1@"))} />
            </label>
          )}
          {!mongoUri && (
            <div className="form-grid-3">
              <label className="field col-span-2">
                <span>{t("sessionModal.host")}</span>
                <input className="text-input" value={host} placeholder={cfg.engine === "mongodb" ? "db1.example.com,db2.example.com" : "127.0.0.1"} onChange={(e) => onHost(e.target.value)} required />
              </label>
              <label className="field">
                <span>{t("sessionModal.port")}</span>
                <input type="number" className="text-input" value={port} min={1} max={65535} onChange={(e) => onPort(Number(e.target.value))} required />
              </label>
            </div>
          )}
          {login}
          <div className="form-grid-2">
            {cfg.engine === "redis" ? (
              <label className="field">
                <span>{t("db.form.redisDb")}</span>
                <input type="number" className="text-input" min={0} value={opt("db") === "" ? 0 : Number(opt("db"))} onChange={(e) => setOpt("db", Number(e.target.value) || 0)} />
              </label>
            ) : (
              <label className="field">
                <span>{t("db.form.database")}</span>
                <input className="text-input" value={cfg.database} placeholder={t("db.form.databasePlaceholder")} onChange={(e) => onCfg({ database: e.target.value })} />
              </label>
            )}
            {cfg.engine === "mongodb" && (
              <label className="field">
                <span>{t("db.form.authSource")}</span>
                <input className="text-input" value={String(opt("authSource"))} placeholder="admin" onChange={(e) => setOpt("authSource", e.target.value.trim())} />
              </label>
            )}
            {cfg.engine === "sqlserver" && (
              <label className="field">
                <span>{t("db.form.mssqlAuth")}</span>
                <select className="text-input" value={String(opt("auth") || "sql")} onChange={(e) => setOpt("auth", e.target.value === "sql" ? "" : e.target.value)}>
                  <option value="sql">{t("db.form.mssqlSql")}</option>
                  <option value="windows">{t("db.form.mssqlWindows")}</option>
                </select>
              </label>
            )}
            {cfg.engine === "clickhouse" && (
              <label className="checkbox-row">
                <input type="checkbox" checked={opt("https") === true} onChange={(e) => setOpt("https", e.target.checked)} />
                <span>HTTPS</span>
              </label>
            )}
          </div>
          {cfg.engine === "mongodb" && !mongoUri && (
            <div className="form-grid-2">
              <label className="field">
                <span>{t("db.form.replicaSet")}</span>
                <input className="text-input" value={String(opt("replicaSet"))} onChange={(e) => setOpt("replicaSet", e.target.value.trim())} />
              </label>
              <label className="checkbox-row" title={t("db.form.directTip")}>
                <input type="checkbox" checked={opt("directConnection") === true} onChange={(e) => setOpt("directConnection", e.target.checked)} />
                <span>{t("db.form.direct")}</span>
              </label>
            </div>
          )}
          <div className="form-grid-2">
            <label className="field" title={t("db.form.tlsTip")}>
              <span>{t("db.form.tls")}</span>
              <select className="text-input" value={tls.mode} onChange={(e) => setTls({ mode: e.target.value as DbTlsMode })}>
                {TLS_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t(`db.form.tlsMode.${m || "default"}`)}
                  </option>
                ))}
              </select>
            </label>
            {tls.mode && tls.mode !== "disable" && (
              <label className="field">
                <span>{t("db.form.caFile")}</span>
                <div className="input-with-btn">
                  <input className="text-input" value={tls.caFile} placeholder={t("db.form.caFilePlaceholder")} onChange={(e) => setTls({ caFile: e.target.value })} />
                  <button type="button" className="btn-secondary" onClick={() => void pickFile("caFile")}>
                    <FolderOpen size={14} />
                  </button>
                </div>
              </label>
            )}
          </div>
          {tls.mode && tls.mode !== "disable" && cfg.engine !== "clickhouse" && cfg.engine !== "sqlserver" && (
            <div className="form-grid-2">
              <label className="field">
                <span>{t("db.form.clientCert")}</span>
                <div className="input-with-btn">
                  <input className="text-input" value={tls.clientCert} onChange={(e) => setTls({ clientCert: e.target.value })} />
                  <button type="button" className="btn-secondary" onClick={() => void pickFile("clientCert")}>
                    <FolderOpen size={14} />
                  </button>
                </div>
              </label>
              {cfg.engine !== "mongodb" && (
                <label className="field">
                  <span>{t("db.form.clientKey")}</span>
                  <div className="input-with-btn">
                    <input className="text-input" value={tls.clientKey} onChange={(e) => setTls({ clientKey: e.target.value })} />
                    <button type="button" className="btn-secondary" onClick={() => void pickFile("clientKey")}>
                      <FolderOpen size={14} />
                    </button>
                  </div>
                </label>
              )}
            </div>
          )}
        </>
      )}
      <div className="form-grid-2">
        <label className="checkbox-row" title={t("db.form.readOnlyTip")}>
          <input type="checkbox" checked={cfg.readOnly} onChange={(e) => onCfg({ readOnly: e.target.checked })} />
          <span>{t("db.form.readOnly")}</span>
        </label>
        {cfg.engine !== "redis" && cfg.engine !== "mongodb" && (
          <label className="field field-inline" title={t("db.form.queryTimeoutTip")}>
            <span>{t("db.form.queryTimeout")}</span>
            <input type="number" className="text-input" min={0} value={opt("queryTimeout") === "" ? 0 : Number(opt("queryTimeout"))} onChange={(e) => setOpt("queryTimeout", Number(e.target.value) || 0)} />
          </label>
        )}
      </div>
    </>
  );
};
