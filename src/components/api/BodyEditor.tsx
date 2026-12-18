// The Body sub-tab of HTTP requests: every OpenCollection body type, and body variants (several
// candidate bodies, the selected one is sent). File paths inside the collection are stored
// relative to its root, so the collection can be moved or shared through git.
import React, { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePlus2, Plus, Wand2, X } from "lucide-react";
import { backend } from "../../services/backend";
import {
  activeBody,
  addVariant,
  BODY_MODES,
  bodyMode,
  bodyVariants,
  collectionRelative,
  defaultContentType,
  prettyJson,
  removeVariant,
  selectedVariant,
  selectVariant,
  switchBodyMode,
  withActiveBody,
  type BodyMode,
} from "../../utils/apiBody";
import { list, str, type Json } from "../../utils/apiJson";
import type { KvRow } from "../../utils/apiKv";
import { CodeEditor } from "./CodeEditor";
import { KvTable } from "./KvTable";
import { useApiPane, useVarIndex } from "./context";

export interface BodyEditorProps {
  body: unknown;
  onChange: (body: unknown) => void;
  readOnly?: boolean;
}

export const BodyEditor: React.FC<BodyEditorProps> = ({ body, onChange, readOnly }) => {
  const { t } = useTranslation();
  const { root } = useApiPane();
  const vars = useVarIndex();
  const stash = useRef<Partial<Record<BodyMode, Json>>>({});
  const [renaming, setRenaming] = useState<number | null>(null);
  const radioName = `api-binary-${useId()}`;
  const variants = bodyVariants(body);
  const active = activeBody(body);
  const mode = bodyMode(active);
  const setActive = (b: Json | undefined) => onChange(withActiveBody(body, b));

  const pickFiles = async (multiple: boolean): Promise<string[]> => {
    const files = multiple ? await backend.pickFiles(t("api.body.pickFile")) : [await backend.pickFile(t("api.body.pickFile"))].filter((f): f is string => Boolean(f));
    return files.map((f) => collectionRelative(root, f));
  };

  const setMode = (m: BodyMode) => {
    const r = switchBodyMode(active, m, stash.current);
    stash.current = r.stash;
    setActive(r.body);
  };

  const variantBar = (
    <div className="api-variants">
      {variants?.map((v, i) => (
        <span key={i} className={`api-variant ${i === selectedVariant(variants) ? "active" : ""}`} onClick={() => onChange(selectVariant(variants, i))} onDoubleClick={() => !readOnly && setRenaming(i)}>
          {renaming === i ? (
            <input
              className="api-variant-name"
              autoFocus
              defaultValue={v.title}
              onClick={(e) => e.stopPropagation()}
              onBlur={(e) => {
                if (e.target.dataset.cancel) return;
                const title = e.target.value.trim();
                if (title) onChange(variants.map((x, j) => (j === i ? { ...x, title } : x)));
                setRenaming(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") {
                  (e.target as HTMLInputElement).dataset.cancel = "1";
                  setRenaming(null);
                }
              }}
            />
          ) : (
            str(v.title) || t("api.body.variant", { n: i + 1 })
          )}
          {!readOnly && (
            <button type="button" className="api-variant-x" title={t("api.body.removeVariant")} onClick={(e) => (e.stopPropagation(), onChange(removeVariant(variants, i)))}>
              <X size={10} />
            </button>
          )}
        </span>
      ))}
      {!readOnly && (
        <button type="button" className="btn-ghost btn-xs" title={t("api.body.addVariantHint")} onClick={() => onChange(addVariant(body, t("api.body.variant", { n: (variants?.length ?? 1) + 1 })))}>
          <Plus size={12} /> {t("api.body.addVariant")}
        </button>
      )}
    </div>
  );

  const rawLanguage = mode === "json" ? "json" : mode === "xml" ? "xml" : "text";

  return (
    <div className="api-body">
      <div className="api-body-bar">
        <select className="text-input api-body-mode" value={mode} disabled={readOnly} onChange={(e) => setMode(e.target.value as BodyMode)}>
          {BODY_MODES.map((m) => (
            <option key={m} value={m}>
              {t(`api.body.mode.${m}`)}
            </option>
          ))}
        </select>
        {mode === "json" && !readOnly && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.body.prettify")} onClick={() => setActive({ ...active!, data: prettyJson(str(active?.data)) })}>
            <Wand2 size={12} /> {t("api.body.prettify")}
          </button>
        )}
        {defaultContentType(mode) && <span className="api-muted">{t("api.body.contentType", { type: defaultContentType(mode) })}</span>}
        <span className="api-spacer" />
        {(variants || mode !== "none") && variantBar}
      </div>
      {mode === "none" && <div className="api-empty-hint">{t("api.body.none")}</div>}
      {(mode === "json" || mode === "xml" || mode === "text" || mode === "sparql") && (
        <CodeEditor
          className="api-body-code"
          language={rawLanguage}
          value={str(active?.data)}
          readOnly={readOnly}
          vars={vars}
          onChange={(text) => setActive({ ...(active ?? { type: mode }), data: text })}
        />
      )}
      {mode === "form-urlencoded" && (
        <div className="api-scroll">
          <KvTable rows={list<KvRow>(active?.data)} onChange={(rows) => setActive({ ...active!, data: rows })} description bulk readOnly={readOnly} />
        </div>
      )}
      {mode === "multipart-form" && (
        <div className="api-scroll">
          <KvTable
            rows={list<KvRow>(active?.data)}
            newRow={() => ({ type: "text" })}
            onChange={(rows) => setActive({ ...active!, data: rows })}
            readOnly={readOnly}
            description
            extraHeader={t("api.body.partType")}
            renderExtra={(row, set) => (
              <span className="api-part-type">
                <select
                  className="api-kv-input"
                  value={str(row.type) || "text"}
                  disabled={readOnly}
                  onChange={(e) => set({ ...row, type: e.target.value, value: e.target.value === "file" ? [] : "" } as KvRow)}
                >
                  <option value="text">{t("api.body.partText")}</option>
                  <option value="file">{t("api.body.partFile")}</option>
                </select>
                <input className="api-kv-input" placeholder="Content-Type" value={str(row.contentType)} readOnly={readOnly} onChange={(e) => set({ ...row, contentType: e.target.value || undefined })} />
              </span>
            )}
            renderValue={(row, set) => {
              if (str(row.type) !== "file") return null;
              const files = Array.isArray(row.value) ? (row.value as string[]) : str(row.value) ? [str(row.value)] : [];
              return (
                <span className="api-files">
                  {files.map((f, i) => (
                    <span key={i} className="api-file-chip" title={f}>
                      {f.split(/[\\/]/).pop()}
                      {!readOnly && (
                        <button type="button" onClick={() => set({ ...row, value: files.filter((_, j) => j !== i) } as unknown as KvRow)}>
                          <X size={10} />
                        </button>
                      )}
                    </span>
                  ))}
                  {!readOnly && (
                    <button type="button" className="btn-ghost btn-xs" onClick={() => void pickFiles(true).then((add) => add.length && set({ ...row, value: [...files, ...add] } as unknown as KvRow))}>
                      <FilePlus2 size={12} /> {t("api.body.chooseFiles")}
                    </button>
                  )}
                </span>
              );
            }}
          />
        </div>
      )}
      {mode === "file" && (
        <div className="api-scroll api-binary">
          <div className="api-muted">{t("api.body.fileHint")}</div>
          {list(active?.data).map((f, i, all) => (
            <div key={i} className="api-binary-row">
              <input type="radio" name={radioName} checked={f.selected === true} disabled={readOnly} onChange={() => setActive({ ...active!, data: all.map((x, j) => ({ ...x, selected: j === i })) })} />
              <span className="api-file-chip" title={str(f.filePath)}>
                {str(f.filePath) || "—"}
              </span>
              <input
                className="text-input api-binary-ct"
                placeholder="Content-Type"
                value={str(f.contentType)}
                readOnly={readOnly}
                onChange={(e) => setActive({ ...active!, data: all.map((x, j) => (j === i ? { ...x, contentType: e.target.value } : x)) })}
              />
              {!readOnly && (
                <button type="button" className="btn-ghost btn-xs" onClick={() => setActive({ ...active!, data: all.filter((_, j) => j !== i) })}>
                  <X size={12} />
                </button>
              )}
            </div>
          ))}
          {!readOnly && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() =>
                void pickFiles(false).then(([file]) => {
                  if (!file) return;
                  const old = list(active?.data).map((x) => ({ ...x, selected: false }));
                  setActive({ ...active!, data: [...old, { filePath: file, contentType: "", selected: true }] });
                })
              }
            >
              <FilePlus2 size={12} /> {t("api.body.chooseFile")}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
