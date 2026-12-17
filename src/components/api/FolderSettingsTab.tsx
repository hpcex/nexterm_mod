// Settings of the collection (`opencollection.yml` + Nexterm's `nexterm.json`) and of a folder
// (`<folder>/folder.yml`): request defaults (headers, auth, variables, scripts) inherited by the
// requests inside, docs; for the collection also client certificates, TLS and the .proto files
// of gRPC requests.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileSearch, FolderSearch, Plus, Save, ShieldAlert, Trash2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import { authKind, inheritedAuth, type AuthKind, type AuthLevel } from "../../utils/apiAuth";
import { collectionRelative } from "../../utils/apiBody";
import { getIn, isObject, list, setIn, setList, str, type Json } from "../../utils/apiJson";
import { COMMON_HEADERS, type KvRow } from "../../utils/apiKv";
import { findNode, folderChain } from "../../utils/apiTree";
import { PROXY_PROTOCOLS, proxyForm, proxyFromForm, type ProxyForm } from "../../utils/apiMore";
import { AuthEditor } from "./AuthEditor";
import { VarIndexContext, useApiPane } from "./context";
import { DocsEditor } from "./DocsEditor";
import { ConflictBanner, VariablesTable } from "./HttpEditor";
import { KvTable } from "./KvTable";
import { ScriptsEditor } from "./ScriptsEditor";
import { TrustSection } from "./TrustPanel";
import { useApiDocument } from "./useApiDocument";
import { useRequestVars } from "./useRequestVars";

type Section = "overview" | "headers" | "auth" | "vars" | "scripts" | "certs" | "tls" | "proxy" | "grpc" | "docs";

export interface FolderSettingsTabProps {
  /** The collection's settings, or a folder's. */
  mode: "collection" | "folder";
  /** Folder path (folder mode). */
  path?: string;
  visible: boolean;
  onDirty: (dirty: boolean) => void;
}

/** Settings an untrusted collection has that are not applied yet. */
const UntrustedSettings: React.FC = () => {
  const { t } = useTranslation();
  return (
    <div className="api-hint">
      <ShieldAlert size={13} className="api-danger" /> {t("api.security.settingsIgnored")}
    </div>
  );
};

export const FolderSettingsTab: React.FC<FolderSettingsTabProps> = ({ mode, path = "", visible, onDirty }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const folder = mode === "folder";
  const file = folder ? `${path}/folder.yml` : "opencollection.yml";
  const name = folder ? findNode(pane.snapshot.tree, path)?.name ?? path.split("/").pop() ?? path : pane.snapshot.name;
  // A folder without folder.yml: saving creates one that still inherits the collection's auth.
  const d = useApiDocument(file, onDirty, folder ? { fallback: { info: { name, type: "folder" }, request: { auth: "inherit" } } } : undefined);
  const vars = useRequestVars("", null);
  const [section, setSection] = useState<Section>("overview");
  const ro = pane.readOnly;
  const doc = d.doc ?? {};
  const request: Json = isObject(doc.request) ? doc.request : {};
  const setReq = (key: string, value: unknown) => d.setDoc((x) => setIn(x, ["request", key], value));
  const setReqList = (key: string, value: unknown[] | undefined) => d.setDoc((x) => setList(x, ["request", key], value));

  const [inherited, setInherited] = useState<{ from: string; kind: AuthKind } | null>(null);
  const authNow = authKind(request.auth);
  useEffect(() => {
    if (!folder || section !== "auth" || authNow !== "inherit") return;
    let live = true;
    void (async () => {
      const rootFile = await apiBackend.read(pane.root, "opencollection.yml").catch(() => null);
      const levels: AuthLevel[] = [{ kind: "collection", path: "", name: "", auth: getIn(rootFile?.json, ["request", "auth"]) }];
      for (const f of folderChain(path)) {
        const ff = await apiBackend.read(pane.root, `${f}/folder.yml`).catch(() => null);
        levels.push({ kind: "folder", path: f, name: findNode(pane.snapshot.tree, f)?.name ?? f, auth: getIn(ff?.json, ["request", "auth"]), hasFile: Boolean(ff) });
      }
      const r = inheritedAuth(levels);
      if (live) setInherited({ from: r.from?.kind === "folder" ? t("api.auth.fromFolder", { name: r.from.name }) : t("api.auth.fromCollection"), kind: authKind(r.auth) });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, section, authNow, path, pane.diskVersion]);

  const sections: Section[] = folder ? ["overview", "headers", "auth", "vars", "scripts", "docs"] : ["overview", "headers", "auth", "vars", "scripts", "certs", "tls", "proxy", "grpc", "docs"];
  const certs = list(getIn(doc, ["config", "clientCertificates"]));
  const protoFiles = list(getIn(doc, ["config", "protobuf", "protoFiles"]));
  const importPaths = list(getIn(doc, ["config", "protobuf", "importPaths"]));
  const setProto = (key: "protoFiles" | "importPaths", next: Json[]) => d.setDoc((x) => setList(x, ["config", "protobuf", key], next));
  const setCerts = (next: Json[]) => d.setDoc((x) => setList(x, ["config", "clientCertificates"], next));
  const settings = pane.settings;
  const proxy = proxyForm(getIn(doc, ["config", "proxy"]));
  const hasProxy = getIn(doc, ["config", "proxy"]) !== undefined;
  const setProxy = (patch: Partial<ProxyForm>) => d.setDoc((x) => setIn(x, ["config", "proxy"], proxyFromForm({ ...proxyForm(getIn(x, ["config", "proxy"])), ...patch })));

  const saveNexterm = async (patch: Record<string, unknown>) => {
    try {
      await apiBackend.saveSettings(pane.root, { ...settings, ...patch });
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
    } catch (e) {
      pane.toast(String(e));
    }
  };
  const pick = async (title: string) => {
    const f = await backend.pickFile(title);
    return f ? collectionRelative(pane.root, f) : null;
  };

  if (!d.doc) return <div className="api-page" style={{ display: visible ? "flex" : "none" }}>{d.error && <pre className="api-raw">{d.error}</pre>}</div>;

  return (
    <VarIndexContext.Provider value={vars}>
      <div
        className="api-page"
        style={{ display: visible ? "flex" : "none" }}
        onKeyDownCapture={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            e.stopPropagation();
            if (!ro) void d.save();
          }
        }}
      >
        {d.conflict && <ConflictBanner kind={d.conflict} onReload={() => void d.reload()} onKeep={d.keepMine} onOverwrite={() => void d.save(true)} />}
        <div className="api-page-head">
          <span className="api-page-title">{folder ? t("api.folder.title", { name }) : t("api.collection.title", { name })}</span>
          <span className="api-spacer" />
          <button type="button" className="btn-primary btn-xs" disabled={ro || !d.dirty} onClick={() => void d.save()} title="Ctrl+S">
            <Save size={12} /> {t("api.url.save")}
          </button>
        </div>
        <div className="api-subtabs">
          {sections.map((s) => (
            <button key={s} type="button" className={`api-subtab ${section === s ? "active" : ""}`} onClick={() => setSection(s)}>
              {t(`api.collection.s.${s}`)}
            </button>
          ))}
        </div>
        <div className="api-req-body">
          {section === "overview" && (
            <div className="api-scroll api-settings">
              {!folder && (
                <div className="api-form-row">
                  <span className="api-form-label">{t("api.collection.name")}</span>
                  <input className="text-input" readOnly={ro} value={str(getIn(doc, ["info", "name"]))} onChange={(e) => d.setDoc((x) => setIn(x, ["info", "name"], e.target.value))} />
                </div>
              )}
              <div className="api-form-row">
                <span className="api-form-label">{t("api.collection.location")}</span>
                <span className="api-break mono">{folder ? `${pane.root}\\${path.replace(/\//g, "\\")}` : pane.root}</span>
              </div>
              {!folder && (
                <div className="api-form-row">
                  <span className="api-form-label">{t("api.collection.version")}</span>
                  <span className="mono">{str(doc.opencollection) || "—"}</span>
                </div>
              )}
              {folder && (
                <div className="api-form-row">
                  <span className="api-form-label">{t("api.settings.tags")}</span>
                  <input
                    className="text-input"
                    readOnly={ro}
                    key={list<string>(getIn(doc, ["info", "tags"])).join(",")}
                    defaultValue={list<string>(getIn(doc, ["info", "tags"])).join(", ")}
                    onBlur={(e) => d.setDoc((x) => setList(x, ["info", "tags"], e.target.value.split(",").map((s) => s.trim()).filter(Boolean)))}
                  />
                </div>
              )}
              <div className="api-muted api-section-hint">{folder ? t("api.folder.hint") : t("api.collection.hint")}</div>
              {!folder && !pane.managed && <TrustSection />}
            </div>
          )}
          {section === "headers" && (
            <div className="api-scroll">
              <KvTable rows={list<KvRow>(request.headers)} onChange={(rows) => setReqList("headers", rows)} suggestions={COMMON_HEADERS} description bulk readOnly={ro} />
            </div>
          )}
          {section === "auth" && (
            <div className="api-scroll">
              <AuthEditor auth={request.auth} onChange={(a) => setReq("auth", a)} allowInherit={folder} inherited={inherited} readOnly={ro} filePath={file} />
            </div>
          )}
          {section === "vars" && (
            <div className="api-scroll">
              <VariablesTable rows={list<KvRow>(request.variables)} onChange={(rows) => setReqList("variables", rows)} readOnly={ro} />
            </div>
          )}
          {section === "scripts" && <ScriptsEditor scripts={request.scripts} onChange={(s) => setReqList("scripts", s)} readOnly={ro} />}
          {section === "docs" && <DocsEditor value={str(doc.docs)} onChange={(text) => d.setDoc((x) => setIn(x, ["docs"], text.trim() ? text : undefined))} readOnly={ro} />}
          {section === "certs" && (
            <div className="api-scroll api-certs">
              {!pane.trusted && certs.length > 0 && <UntrustedSettings />}
              <div className="api-muted api-section-hint">{t("api.certs.hint")}</div>
              {certs.map((c, i) => {
                const set = (patch: Json) => setCerts(certs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                const pkcs = str(c.type) === "pkcs12";
                const fileField = (key: string, label: string) => (
                  <div className="api-form-row">
                    <span className="api-form-label">{label}</span>
                    <input className="text-input" readOnly={ro} value={str(c[key])} onChange={(e) => set({ [key]: e.target.value })} />
                    {!ro && (
                      <button type="button" className="btn-ghost btn-xs" onClick={() => void pick(label).then((f) => f && set({ [key]: f }))}>
                        <FileSearch size={12} />
                      </button>
                    )}
                  </div>
                );
                return (
                  <div key={i} className={`api-cert ${c.disabled ? "disabled" : ""}`}>
                    <div className="api-form-row">
                      <input type="checkbox" disabled={ro} checked={c.disabled !== true} onChange={(e) => set({ disabled: e.target.checked ? undefined : true })} />
                      <span className="api-form-label">{t("api.certs.domain")}</span>
                      <input className="text-input" readOnly={ro} placeholder="*.example.com" value={str(c.domain)} onChange={(e) => set({ domain: e.target.value })} />
                      <select className="text-input api-num" disabled={ro} value={pkcs ? "pkcs12" : "pem"} onChange={(e) => set({ type: e.target.value })}>
                        <option value="pem">PEM</option>
                        <option value="pkcs12">PKCS#12</option>
                      </select>
                      {!ro && (
                        <button type="button" className="btn-ghost btn-xs" onClick={() => setCerts(certs.filter((_, j) => j !== i))}>
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                    {pkcs ? fileField("pkcs12FilePath", t("api.certs.pfx")) : (
                      <>
                        {fileField("certificateFilePath", t("api.certs.cert"))}
                        {fileField("privateKeyFilePath", t("api.certs.key"))}
                      </>
                    )}
                    <div className="api-form-row">
                      <span className="api-form-label">{t("api.certs.passphrase")}</span>
                      <input className="text-input" type="password" readOnly={ro} value={str(c.passphrase)} onChange={(e) => set({ passphrase: e.target.value || undefined })} />
                    </div>
                  </div>
                );
              })}
              {!ro && (
                <button type="button" className="btn-ghost btn-xs" onClick={() => setCerts([...certs, { domain: "", type: "pem", certificateFilePath: "", privateKeyFilePath: "" }])}>
                  <Plus size={12} /> {t("api.certs.add")}
                </button>
              )}
            </div>
          )}
          {section === "proxy" && (
            <div className="api-scroll api-settings">
              <div className="api-muted api-section-hint">{t("api.more.proxy.hint")}</div>
              <div className="api-form-row">
                <span className="api-form-label">{t("api.more.proxy.mode")}</span>
                <select className="text-input" disabled={ro} value={proxy.mode} onChange={(e) => setProxy({ mode: e.target.value as ProxyForm["mode"] })}>
                  <option value="inherit">{t("api.more.proxy.inherit")}</option>
                  <option value="on">{t("api.more.proxy.on")}</option>
                  <option value="off">{t("api.more.proxy.off")}</option>
                </select>
                {hasProxy && !ro && (
                  <button type="button" className="btn-ghost btn-xs" title={t("api.more.proxy.remove")} onClick={() => d.setDoc((x) => setIn(x, ["config", "proxy"], undefined))}>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
              {proxy.mode === "on" && (
                <>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.more.proxy.protocol")}</span>
                    <select className="text-input api-num" disabled={ro} value={proxy.protocol} onChange={(e) => setProxy({ protocol: e.target.value })}>
                      {!(PROXY_PROTOCOLS as readonly string[]).includes(proxy.protocol) && <option value={proxy.protocol}>{proxy.protocol}</option>}
                      {PROXY_PROTOCOLS.map((p) => (
                        <option key={p} value={p}>
                          {p.toUpperCase()}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.more.proxy.host")}</span>
                    <input className="text-input" readOnly={ro} placeholder="proxy.example.com" value={proxy.hostname} onChange={(e) => setProxy({ hostname: e.target.value })} />
                    <input className="text-input api-num" readOnly={ro} placeholder="8080" inputMode="numeric" value={proxy.port} onChange={(e) => setProxy({ port: e.target.value.replace(/\D/g, "") })} />
                  </div>
                  <label className="checkbox-row">
                    <input type="checkbox" disabled={ro} checked={proxy.authOn} onChange={(e) => setProxy({ authOn: e.target.checked })} />
                    <span>{t("api.more.proxy.auth")}</span>
                  </label>
                  {proxy.authOn && (
                    <div className="api-form-row">
                      <span className="api-form-label">{t("api.more.proxy.user")}</span>
                      <input className="text-input" readOnly={ro} value={proxy.username} onChange={(e) => setProxy({ username: e.target.value })} />
                      <input className="text-input" type="password" readOnly={ro} placeholder={t("api.more.proxy.password")} value={proxy.password} onChange={(e) => setProxy({ password: e.target.value })} />
                    </div>
                  )}
                  <div className="api-form-row">
                    <span className="api-form-label">{t("api.more.proxy.bypass")}</span>
                    <input className="text-input" readOnly={ro} placeholder="localhost, *.corp.example" value={proxy.bypassProxy} onChange={(e) => setProxy({ bypassProxy: e.target.value })} />
                  </div>
                  {proxy.authOn && proxy.password && <div className="api-muted api-section-hint">{t("api.more.proxy.passwordNote")}</div>}
                </>
              )}
            </div>
          )}
          {section === "grpc" && (
            <div className="api-scroll api-settings">
              <div className="api-muted api-section-hint">{t("api.collection.protoHint")}</div>
              {(
                [
                  ["protoFiles", protoFiles, t("api.collection.protoFiles"), false],
                  ["importPaths", importPaths, t("api.collection.importPaths"), true],
                ] as const
              ).map(([key, rows, title, dir]) => (
                <React.Fragment key={key}>
                  <div className="api-section-title">{title}</div>
                  {rows.map((r, i) => (
                    <div key={i} className={`api-form-row ${r.disabled ? "disabled" : ""}`}>
                      <input type="checkbox" disabled={ro} checked={r.disabled !== true} onChange={(e) => setProto(key, rows.map((x, j) => (j === i ? { ...x, disabled: e.target.checked ? undefined : true } : x)))} />
                      <input className="text-input" readOnly={ro} value={str(r.path)} onChange={(e) => setProto(key, rows.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)))} />
                      {!ro && (
                        <button type="button" className="btn-ghost btn-xs" onClick={() => setProto(key, rows.filter((_, j) => j !== i))}>
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                  {!ro && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() =>
                        void (dir ? backend.pickDirectory(title).then((p) => (p ? collectionRelative(pane.root, p) : null)) : pick(title)).then(
                          (p) => p && setProto(key, [...rows, dir ? { path: p } : { type: "file", path: p }])
                        )
                      }
                    >
                      {dir ? <FolderSearch size={12} /> : <Plus size={12} />} {dir ? t("api.collection.addImportPath") : t("api.collection.addProto")}
                    </button>
                  )}
                </React.Fragment>
              ))}
            </div>
          )}
          {section === "tls" && (
            <div className="api-scroll api-settings">
              {!pane.trusted && (settings.insecureTls || settings.caCertificate) && <UntrustedSettings />}
              <div className="api-muted api-section-hint">{t("api.tls.hint")}</div>
              <label className="checkbox-row">
                <input type="checkbox" disabled={ro} checked={settings.insecureTls === true} onChange={(e) => void saveNexterm({ insecureTls: e.target.checked || undefined })} />
                <span className={settings.insecureTls ? "api-danger" : ""}>{t("api.tls.insecure")}</span>
                {settings.insecureTls && <ShieldAlert size={13} className="api-danger" />}
              </label>
              <div className="api-form-row">
                <span className="api-form-label">{t("api.tls.ca")}</span>
                <span className="api-break mono">{settings.caCertificate || t("api.tls.caNone")}</span>
                {!ro && (
                  <>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => void pick(t("api.tls.ca")).then((f) => f && void saveNexterm({ caCertificate: f }))}>
                      <FileSearch size={12} /> {t("api.session.browse")}
                    </button>
                    {settings.caCertificate && (
                      <button type="button" className="btn-ghost btn-xs" onClick={() => void saveNexterm({ caCertificate: undefined })}>
                        <Trash2 size={12} />
                      </button>
                    )}
                  </>
                )}
              </div>
              <label className="checkbox-row">
                <input type="checkbox" disabled={ro} checked={settings.reuseConnections === true} onChange={(e) => void saveNexterm({ reuseConnections: e.target.checked || undefined })} />
                <span>{t("api.more.reuse.label")}</span>
              </label>
              <div className="api-muted api-section-hint">{t("api.more.reuse.hint")}</div>
              <div className="api-section-title">{t("api.tls.protected")}</div>
              <div className="api-muted api-section-hint">{t("api.env.protectedHint")}</div>
              {pane.snapshot.environments.map((e) => {
                const on = (settings.protectedEnvironments ?? []).includes(e.name);
                return (
                  <label key={e.path} className="checkbox-row">
                    <input
                      type="checkbox"
                      disabled={ro}
                      checked={on}
                      onChange={(ev) => {
                        const rest = (settings.protectedEnvironments ?? []).filter((n) => n !== e.name);
                        void saveNexterm({ protectedEnvironments: ev.target.checked ? [...rest, e.name] : rest });
                      }}
                    />
                    <span className={on ? "api-danger" : ""}>{e.name}</span>
                  </label>
                );
              })}
              <div className="api-muted api-section-hint">{t("api.tls.shared")}</div>
            </div>
          )}
        </div>
      </div>
    </VarIndexContext.Provider>
  );
};
