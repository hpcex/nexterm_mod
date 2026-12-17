// The environments of a collection (`environments/*.yml`): list on the left, the selected one's
// variables, colour, `extends` and protection on the right. Secret variables keep only their
// name in the file; their values live in this computer's encrypted store (`api_secret_set`), or
// come from a saved credential of the credential manager (`api_secret_ref_set`: only the
// credential's id and field are kept, the value is read when a request is sent).
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Eye, EyeOff, KeyRound, Lock, Plus, Save, ShieldAlert, Trash2, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiEnvSummary, ApiSecretRef } from "../../types/api";
import type { CredentialSummary } from "../../types/domain";
import { credentialFields, type SecretRefField } from "../../utils/apiMore";
import { ValueVariants } from "./ValueVariants";
import { collectionRelative } from "../../utils/apiBody";
import { dotEnvOutside } from "../../utils/apiTrust";
import { typedValue, VALUE_TYPES, withTypedValue } from "../../utils/apiDoc";
import { isObject, list, setIn, setList, str, type Json } from "../../utils/apiJson";
import { useContextMenu } from "../ContextMenu";
import { VarIndexContext, useApiPane } from "./context";
import { ConflictBanner } from "./HttpEditor";
import { useApiDocument } from "./useApiDocument";
import { useRequestVars } from "./useRequestVars";
import { VarInput } from "./VarInput";

export const EnvironmentsTab: React.FC<{ visible: boolean; initialEnv?: string; onDirty: (dirty: boolean) => void }> = ({ visible, initialEnv, onDirty }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const openMenu = useContextMenu();
  const envs = pane.snapshot.environments;
  const [selected, setSelected] = useState<string | null>(() => envs.find((e) => e.name === (initialEnv || pane.environment))?.path ?? envs[0]?.path ?? null);
  const [dirty, setDirty] = useState(false);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const protectedSet = new Set(pane.settings.protectedEnvironments ?? []);

  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  // Another environment asked for (toolbar button with the current environment).
  useEffect(() => {
    const p = envs.find((e) => e.name === initialEnv)?.path;
    if (p && p !== selected && !dirty) setSelected(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEnv]);
  // The selected file disappeared (deleted elsewhere).
  useEffect(() => {
    if (selected && !envs.some((e) => e.path === selected)) setSelected(envs[0]?.path ?? null);
  }, [envs, selected]);

  const choose = async (path: string) => {
    if (path === selected) return;
    if (dirty) {
      const a = await pane.ask({ title: t("api.env.discardTitle"), message: t("api.env.discard"), okLabel: t("closeGuard.discard"), danger: true });
      if (!a.ok) return;
    }
    setDirty(false);
    setSelected(path);
  };

  const create = async (name: string) => {
    setCreating(false);
    if (!name.trim()) return;
    try {
      const path = await apiBackend.envCreate(pane.root, name.trim());
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
      setDirty(false);
      setSelected(path);
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const rename = async (env: ApiEnvSummary, name: string) => {
    setRenaming(null);
    if (!name.trim() || name.trim() === env.name) return;
    try {
      const path = await apiBackend.envRename(pane.root, env.path, name.trim());
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
      setSelected(path);
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const remove = async (env: ApiEnvSummary) => {
    const a = await pane.ask({ title: t("api.env.deleteTitle"), message: t("api.env.delete", { name: env.name }), okLabel: t("api.tree.delete"), danger: true });
    if (!a.ok) return;
    try {
      await apiBackend.envDelete(pane.root, env.path);
      if (protectedSet.has(env.name)) await apiBackend.saveSettings(pane.root, { ...pane.settings, protectedEnvironments: [...protectedSet].filter((n) => n !== env.name) });
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const env = envs.find((e) => e.path === selected) ?? null;
  return (
    <div className="api-env" style={{ display: visible ? "flex" : "none" }}>
      <div className="api-env-list">
        <div className="api-env-list-head">
          <span>{t("api.env.title")}</span>
          {!pane.readOnly && (
            <button type="button" className="btn-ghost btn-xs" title={t("api.env.new")} onClick={() => setCreating(true)}>
              <Plus size={13} />
            </button>
          )}
        </div>
        {envs.map((e) => (
          <div
            key={e.path}
            className={`api-env-item ${e.path === selected ? "active" : ""}`}
            onClick={() => void choose(e.path)}
            onContextMenu={(ev) => {
              ev.preventDefault();
              if (pane.readOnly) return;
              openMenu(ev, [
                { label: t("api.tree.rename"), onClick: () => setRenaming(e.path) },
                { label: t("api.tree.delete"), danger: true, onClick: () => void remove(e) },
              ]);
            }}
            title={e.error ?? e.name}
          >
            <span className="api-env-dot" style={{ background: e.color || "transparent" }} />
            {renaming === e.path ? (
              <input
                className="api-tree-rename"
                autoFocus
                defaultValue={e.name}
                onClick={(ev) => ev.stopPropagation()}
                onBlur={(ev) => !ev.target.dataset.cancel && void rename(e, ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter") (ev.target as HTMLInputElement).blur();
                  if (ev.key === "Escape") {
                    (ev.target as HTMLInputElement).dataset.cancel = "1";
                    setRenaming(null);
                  }
                }}
              />
            ) : (
              <span className={`api-env-name ${protectedSet.has(e.name) ? "api-danger" : ""}`}>{e.name}</span>
            )}
            {protectedSet.has(e.name) && <ShieldAlert size={12} className="api-danger" />}
            {e.error && <AlertTriangle size={12} className="api-danger" />}
          </div>
        ))}
        {creating && (
          <input
            className="text-input api-env-new"
            autoFocus
            placeholder={t("api.env.newName")}
            onBlur={(e) => (e.target.dataset.cancel ? setCreating(false) : void create(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                (e.target as HTMLInputElement).dataset.cancel = "1";
                setCreating(false);
              }
            }}
          />
        )}
        {!envs.length && !creating && <div className="api-empty-hint">{t("api.env.none")}</div>}
      </div>
      <div className="api-env-main">{env ? <EnvFile key={env.path} env={env} onDirty={setDirty} /> : <div className="api-empty-hint">{t("api.env.pick")}</div>}</div>
    </div>
  );
};

interface EnvRow extends Json {
  name: string;
  value?: unknown;
  secret?: boolean;
  disabled?: boolean;
}

const EnvFile: React.FC<{ env: ApiEnvSummary; onDirty: (dirty: boolean) => void }> = ({ env, onDirty }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, string | null>>({});
  const [shown, setShown] = useState<Set<number>>(new Set());
  // Secrets taken from the credential manager: saved references and unsaved changes.
  const [refs, setRefs] = useState<Record<string, ApiSecretRef>>({});
  const [pendingRefs, setPendingRefs] = useState<Record<string, ApiSecretRef | null>>({});
  const [picking, setPicking] = useState<number | null>(null);
  const [credentials, setCredentials] = useState<CredentialSummary[] | null>(null);
  const d = useApiDocument(env.path);
  const vars = useRequestVars("", null);
  const doc = d.doc ?? {};
  const envName = str(d.base?.name) || env.name;
  const rows = list<EnvRow>(doc.variables);
  const ro = pane.readOnly;
  const isProtected = (pane.settings.protectedEnvironments ?? []).includes(env.name);

  const loadSecrets = useCallback(() => {
    void apiBackend
      .secrets(pane.root, envName)
      .then(setSecrets)
      .catch(() => setSecrets({}));
  }, [pane.root, envName]);
  useEffect(loadSecrets, [loadSecrets]);
  const loadRefs = useCallback(() => {
    void apiBackend
      .secretRefs(pane.root, envName)
      .then(setRefs)
      .catch(() => setRefs({}));
  }, [pane.root, envName]);
  useEffect(loadRefs, [loadRefs]);
  useEffect(() => {
    if (picking === null || credentials) return;
    void backend
      .listCredentials()
      .then(setCredentials)
      .catch(() => setCredentials([]));
  }, [picking, credentials]);
  const refOf = (name: string): ApiSecretRef | null => (name in pendingRefs ? pendingRefs[name] : refs[name] ?? null);
  const credentialName = (id: string) => credentials?.find((c) => c.id === id)?.name;
  useEffect(() => {
    // Names of the credentials referred to.
    if (!credentials && Object.keys(refs).length) void backend.listCredentials().then(setCredentials).catch(() => setCredentials([]));
  }, [refs, credentials]);

  const dirty = d.dirty || Object.keys(pending).length > 0 || Object.keys(pendingRefs).length > 0;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const setRows = (next: EnvRow[]) => d.setDoc((x) => setList(x, ["variables"], next));
  const setRow = (i: number, row: EnvRow) => setRows(rows.map((r, j) => (j === i ? row : r)));
  const secretValue = (name: string) => (name in pending ? pending[name] ?? "" : secrets[name] ?? "");

  const toggleSecret = (i: number, on: boolean) => {
    const row = rows[i];
    if (on) {
      const v = typedValue(row.value);
      const { value: _v, ...rest } = row;
      void _v;
      const next: EnvRow = { ...rest, secret: true };
      if (v.type !== "string") next.type = v.type;
      setRow(i, next);
      setPending((p) => ({ ...p, [row.name]: v.text }));
    } else {
      const { secret: _s, type, ...rest } = row;
      void _s;
      // A credential's value never comes to this page: turning such a secret off starts empty.
      const text = refOf(row.name) ? "" : secretValue(row.name);
      setRow(i, { ...rest, value: type && type !== "string" ? { type, data: text } : text });
      setPending((p) => ({ ...p, [row.name]: null }));
      if (refOf(row.name)) setPendingRefs((p) => ({ ...p, [row.name]: null }));
    }
  };

  const renameRow = (i: number, name: string) => {
    const row = rows[i];
    if (row.secret && row.name !== name) {
      const r = refOf(row.name);
      if (r) setPendingRefs((p) => ({ ...p, [row.name]: null, [name]: r }));
      else {
        const value = secretValue(row.name);
        setPending((p) => ({ ...p, [row.name]: null, [name]: value }));
      }
    }
    setRow(i, { ...row, name });
  };

  const save = async () => {
    if (ro) return;
    if (d.dirty && !(await d.save())) return;
    try {
      for (const [name, value] of Object.entries(pending)) {
        if (name.trim()) await apiBackend.setSecret(pane.root, envName, name, value === null || value === "" ? null : value);
      }
      for (const [name, r] of Object.entries(pendingRefs)) {
        if (name.trim()) await apiBackend.setSecretRef(pane.root, envName, name, r);
      }
      setPending({});
      setPendingRefs({});
      loadSecrets();
      loadRefs();
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const toggleProtected = async (on: boolean) => {
    const list0 = (pane.settings.protectedEnvironments ?? []).filter((n) => n !== env.name);
    try {
      await apiBackend.saveSettings(pane.root, { ...pane.settings, protectedEnvironments: on ? [...list0, env.name] : list0 });
      await pane.refresh();
      apiBackend.notifyChanged(pane.root);
    } catch (e) {
      pane.toast(String(e));
    }
  };

  const others = useMemo(() => pane.snapshot.environments.filter((e) => e.path !== env.path), [pane.snapshot.environments, env.path]);
  const external = isObject(doc.externalSecrets) || Array.isArray(doc.externalSecrets);

  if (!d.doc) return d.error ? <pre className="api-raw">{d.error}</pre> : null;
  return (
    <VarIndexContext.Provider value={vars}>
      <div
        className="api-env-file"
        onKeyDownCapture={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            e.stopPropagation();
            void save();
          }
        }}
      >
        {d.conflict && <ConflictBanner kind={d.conflict} onReload={() => void d.reload()} onKeep={d.keepMine} onOverwrite={() => void d.save(true)} />}
        <div className="api-env-head">
          <span className="api-env-title">{envName}</span>
          <label className="api-form-inline" title={t("api.env.color")}>
            <input type="color" disabled={ro} value={str(doc.color) || "#808080"} onChange={(e) => d.setDoc((x) => setIn(x, ["color"], e.target.value))} />
            {str(doc.color) && !ro && (
              <button type="button" className="btn-ghost btn-xs" onClick={() => d.setDoc((x) => setIn(x, ["color"], undefined))}>
                {t("api.env.noColor")}
              </button>
            )}
          </label>
          <label className="api-form-inline">
            <span>{t("api.env.extends")}</span>
            <select className="text-input" disabled={ro} value={str(doc.extends)} onChange={(e) => d.setDoc((x) => setIn(x, ["extends"], e.target.value || undefined))}>
              <option value="">{t("api.env.extendsNone")}</option>
              {others.map((o) => (
                <option key={o.path} value={o.name}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
          <label className="checkbox-row api-form-inline" title={t("api.env.protectedHint")}>
            <input type="checkbox" disabled={ro} checked={isProtected} onChange={(e) => void toggleProtected(e.target.checked)} />
            <span className={isProtected ? "api-danger" : ""}>{t("api.env.protected")}</span>
          </label>
          <span className="api-spacer" />
          <button type="button" className="btn-primary btn-xs" disabled={ro || !dirty} onClick={() => void save()} title="Ctrl+S">
            <Save size={12} /> {t("api.url.save")}
          </button>
        </div>
        <div className="api-form-row api-env-dotenv">
          <span className="api-form-label">{t("api.env.dotEnv")}</span>
          <input className="text-input" readOnly={ro} placeholder=".env.staging" value={str(doc.dotEnvFilePath)} onChange={(e) => d.setDoc((x) => setIn(x, ["dotEnvFilePath"], e.target.value || undefined))} />
          {!ro && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() =>
                void backend.pickFile(t("api.env.dotEnv")).then((f) => f && d.setDoc((x) => setIn(x, ["dotEnvFilePath"], collectionRelative(pane.root, f))))
              }
            >
              {t("api.session.browse")}
            </button>
          )}
        </div>
        {dotEnvOutside(pane.root, str(doc.dotEnvFilePath)) && (
          <div className="api-hint">
            <ShieldAlert size={13} className="api-danger" /> {t("api.security.dotEnvOutside")}
          </div>
        )}
        {external && (
          <div className="api-hint">
            <KeyRound size={13} /> {t("api.env.externalSecrets")}
          </div>
        )}
        <div className="api-scroll">
          <table className="api-kv-table api-env-vars">
            <thead>
              <tr>
                <th className="api-kv-check" />
                <th>{t("api.kv.name")}</th>
                <th>{t("api.kv.value")}</th>
                <th className="api-env-type">{t("api.vars.type")}</th>
                <th className="api-env-secret" title={t("api.env.secretHint")}>
                  <Lock size={12} />
                </th>
                <th className="api-kv-del" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => {
                const v = typedValue(row.value);
                const type = row.secret ? str(row.type) || "string" : v.type;
                return (
                  <tr key={i} className={row.disabled ? "disabled" : ""}>
                    <td className="api-kv-check">
                      <input type="checkbox" disabled={ro} checked={!row.disabled} onChange={(e) => setRow(i, { ...row, disabled: e.target.checked ? undefined : true })} />
                    </td>
                    <td>
                      <input className="api-kv-input" spellCheck={false} readOnly={ro} value={row.name} onChange={(e) => renameRow(i, e.target.value)} />
                    </td>
                    <td className="api-kv-value">
                      {row.secret && refOf(row.name) ? (
                        <span className="api-secret-cell api-secret-ref" title={t("api.more.secretRef.hint")}>
                          <KeyRound size={12} />
                          <span className="api-break">
                            {t("api.more.secretRef.label", {
                              name: credentialName(refOf(row.name)!.credential) ?? (credentials ? t("api.more.secretRef.missing") : "…"),
                              field: t(`api.more.secretRef.f.${refOf(row.name)!.field}`),
                            })}
                          </span>
                          {!ro && (
                            <button type="button" className="btn-ghost btn-xs" title={t("api.more.secretRef.clear")} onClick={() => setPendingRefs((p) => ({ ...p, [row.name]: null }))}>
                              <X size={12} />
                            </button>
                          )}
                        </span>
                      ) : row.secret && picking === i ? (
                        <CredentialRefPicker
                          credentials={credentials}
                          onPick={(r) => {
                            setPicking(null);
                            if (!r) return;
                            setPendingRefs((p) => ({ ...p, [row.name]: r }));
                            setPending((p) => ({ ...p, [row.name]: null }));
                          }}
                        />
                      ) : row.secret ? (
                        <span className="api-secret-cell">
                          <input
                            className="api-kv-input"
                            type={shown.has(i) ? "text" : "password"}
                            readOnly={ro}
                            value={secretValue(row.name)}
                            placeholder={t("api.env.secretPlaceholder")}
                            onChange={(e) => setPending((p) => ({ ...p, [row.name]: e.target.value }))}
                          />
                          <button
                            type="button"
                            className="btn-ghost btn-xs"
                            tabIndex={-1}
                            onClick={() =>
                              setShown((s) => {
                                const n = new Set(s);
                                if (n.has(i)) n.delete(i);
                                else n.add(i);
                                return n;
                              })
                            }
                          >
                            {shown.has(i) ? <EyeOff size={12} /> : <Eye size={12} />}
                          </button>
                          {!ro && (
                            <button type="button" className="btn-ghost btn-xs" tabIndex={-1} title={t("api.more.secretRef.use")} onClick={() => setPicking(i)}>
                              <KeyRound size={12} />
                            </button>
                          )}
                        </span>
                      ) : (
                        <span className="api-value-cell">
                          <VarInput value={v.text} readOnly={ro} title={v.variants ? t("api.vars.variantsHint") : undefined} onChange={(text) => setRow(i, { ...row, value: withTypedValue(row.value, text, v.type) })} />
                          <ValueVariants value={row.value} readOnly={ro} onChange={(value) => setRow(i, { ...row, value })} />
                        </span>
                      )}
                    </td>
                    <td className="api-env-type">
                      <select
                        className="api-kv-input"
                        disabled={ro}
                        value={type}
                        onChange={(e) => (row.secret ? setRow(i, { ...row, type: e.target.value === "string" ? undefined : e.target.value }) : setRow(i, { ...row, value: withTypedValue(row.value, v.text, e.target.value) }))}
                      >
                        {VALUE_TYPES.map((x) => (
                          <option key={x} value={x}>
                            {t(`api.vars.t.${x}`)}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="api-env-secret">
                      <input type="checkbox" disabled={ro || !row.name.trim()} checked={row.secret === true} title={t("api.env.secretHint")} onChange={(e) => toggleSecret(i, e.target.checked)} />
                    </td>
                    <td className="api-kv-del">
                      {!ro && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => {
                            if (row.secret) setPending((p) => ({ ...p, [row.name]: null }));
                            if (row.secret && refOf(row.name)) setPendingRefs((p) => ({ ...p, [row.name]: null }));
                            setRows(rows.filter((_, j) => j !== i));
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!ro && (
            <div className="api-kv-tools">
              <button type="button" className="btn-ghost btn-xs" onClick={() => setRows([...rows, { name: "", value: "" }])}>
                <Plus size={12} /> {t("api.kv.add")}
              </button>
            </div>
          )}
          <div className="api-muted api-section-hint">{t("api.env.secretNote")}</div>
        </div>
      </div>
    </VarIndexContext.Provider>
  );
};

/** Picks a saved credential and which of its fields a secret variable takes. */
const CredentialRefPicker: React.FC<{ credentials: CredentialSummary[] | null; onPick: (r: ApiSecretRef | null) => void }> = ({ credentials, onPick }) => {
  const { t } = useTranslation();
  const [id, setId] = useState("");
  const chosen = credentials?.find((c) => c.id === id);
  const fields = chosen ? credentialFields(chosen) : [];
  const [field, setField] = useState<SecretRefField | "">("");
  const usable = (credentials ?? []).filter((c) => credentialFields(c).length);
  return (
    <span className="api-secret-cell api-secret-picker">
      <select className="api-kv-input" autoFocus value={id} onChange={(e) => (setId(e.target.value), setField(""))}>
        <option value="">{credentials ? (usable.length ? t("api.more.secretRef.pickCredential") : t("api.more.secretRef.none")) : "…"}</option>
        {usable.map((c) => (
          <option key={c.id} value={c.id}>
            {c.username ? `${c.name} (${c.username})` : c.name}
          </option>
        ))}
      </select>
      <select className="api-kv-input" disabled={!chosen} value={field} onChange={(e) => setField(e.target.value as SecretRefField)}>
        <option value="">{t("api.more.secretRef.pickField")}</option>
        {fields.map((f) => (
          <option key={f} value={f}>
            {t(`api.more.secretRef.f.${f}`)}
          </option>
        ))}
      </select>
      <button type="button" className="btn-primary btn-xs" disabled={!chosen || !field} onClick={() => chosen && field && onPick({ credential: chosen.id, field })}>
        {t("api.more.secretRef.apply")}
      </button>
      <button type="button" className="btn-ghost btn-xs" onClick={() => onPick(null)}>
        <X size={12} />
      </button>
    </span>
  );
};
