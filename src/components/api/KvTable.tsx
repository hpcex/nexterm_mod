// Name / value tables of the API pane (headers, params, form fields, variables): a checkbox to
// turn a row off (OpenCollection `disabled`), `{{var}}`-aware value inputs, an empty last row to
// add one, and a bulk-edit text mode.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListPlus, TextCursorInput, Trash2 } from "lucide-react";
import { kvToText, textToKv, type KvRow } from "../../utils/apiKv";
import { str } from "../../utils/apiJson";
import { VarInput } from "./VarInput";

export interface KvTableProps<R extends KvRow> {
  rows: R[];
  onChange: (rows: R[]) => void;
  /** Placeholders of the name / value columns. */
  namePlaceholder?: string;
  valuePlaceholder?: string;
  /** Show the description column (string descriptions only; others are kept as they are). */
  description?: boolean;
  /** Names come from elsewhere (path params): no adding, removing or renaming. */
  fixedNames?: boolean;
  /** No enable checkbox (path params). */
  noToggle?: boolean;
  /** Name suggestions (`<datalist>`). */
  suggestions?: string[];
  /** Replaces the value cell (multipart files, typed values). */
  renderValue?: (row: R, set: (row: R) => void) => React.ReactNode | null;
  /** Extra cells after the value (before delete). */
  renderExtra?: (row: R, set: (row: R) => void) => React.ReactNode;
  /** Header of the extra column. */
  extraHeader?: React.ReactNode;
  /** A new row's other fields (e.g. `{ type: "query" }`). */
  newRow?: () => Partial<R>;
  /** Offer the bulk text mode. */
  bulk?: boolean;
  readOnly?: boolean;
  /** Mask the value inputs of these rows. */
  isSecret?: (row: R) => boolean;
  emptyHint?: string;
}

let listSeq = 0;

export function KvTable<R extends KvRow>({
  rows,
  onChange,
  namePlaceholder,
  valuePlaceholder,
  description,
  fixedNames,
  noToggle,
  suggestions,
  renderValue,
  renderExtra,
  extraHeader,
  newRow,
  bulk,
  readOnly,
  isSecret,
  emptyHint,
}: KvTableProps<R>) {
  const { t } = useTranslation();
  const [bulkText, setBulkText] = useState<string | null>(null);
  const [listId] = useState(() => `api-kv-${++listSeq}`);
  /** The row just added from the empty last row: its input takes the focus. */
  const [focus, setFocus] = useState<{ i: number; f: "name" | "value" } | null>(null);
  const focused = (i: number, f: "name" | "value") => focus?.i === i && focus.f === f;

  const set = (i: number, row: R) => onChange(rows.map((r, j) => (j === i ? row : r)));
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i));
  const add = (patch: Partial<R>, f?: "name" | "value") => {
    if (f) setFocus({ i: rows.length, f });
    onChange([...rows, { name: "", value: "", ...(newRow?.() ?? {}), ...patch } as R]);
  };

  if (bulkText !== null) {
    return (
      <div className="api-kv api-kv-bulk">
        <textarea
          className="text-input api-kv-bulk-text"
          spellCheck={false}
          value={bulkText}
          placeholder={t("api.kv.bulkHint")}
          readOnly={readOnly}
          onChange={(e) => setBulkText(e.target.value)}
        />
        <div className="api-kv-tools">
          <button
            type="button"
            className="btn-primary btn-xs"
            disabled={readOnly}
            onClick={() => {
              onChange(textToKv(bulkText, rows).map((r) => ({ ...(newRow?.() ?? {}), ...r }) as R));
              setBulkText(null);
            }}
          >
            {t("api.kv.applyBulk")}
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setBulkText(null)}>
            {t("api.kv.keyValue")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="api-kv">
      <table className="api-kv-table">
        <thead>
          <tr>
            {!noToggle && <th className="api-kv-check" />}
            <th>{t("api.kv.name")}</th>
            <th>{t("api.kv.value")}</th>
            {description && <th className="api-kv-desc">{t("api.kv.description")}</th>}
            {extraHeader !== undefined && <th className="api-kv-extra">{extraHeader}</th>}
            <th className="api-kv-del" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => {
            const custom = renderValue?.(row, (r) => set(i, r));
            const desc = row.description;
            return (
              <tr key={i} className={row.disabled ? "disabled" : ""}>
                {!noToggle && (
                  <td className="api-kv-check">
                    <input type="checkbox" checked={!row.disabled} disabled={readOnly} onChange={(e) => set(i, { ...row, disabled: e.target.checked ? undefined : true })} />
                  </td>
                )}
                <td className="api-kv-name">
                  {fixedNames ? (
                    <span className="api-kv-fixed">{row.name}</span>
                  ) : (
                    <input
                      className="api-kv-input"
                      list={suggestions ? listId : undefined}
                      spellCheck={false}
                      value={row.name}
                      placeholder={namePlaceholder}
                      readOnly={readOnly}
                      autoFocus={focused(i, "name")}
                      onFocus={(e) => {
                        if (!focused(i, "name")) return;
                        setFocus(null);
                        e.target.setSelectionRange(e.target.value.length, e.target.value.length);
                      }}
                      onChange={(e) => set(i, { ...row, name: e.target.value })}
                    />
                  )}
                </td>
                <td className="api-kv-value">
                  {custom ?? (
                    <VarInput
                      value={str(row.value)}
                      secret={isSecret?.(row)}
                      placeholder={valuePlaceholder}
                      readOnly={readOnly}
                      autoFocus={focused(i, "value")}
                      onChange={(v) => set(i, { ...row, value: v })}
                    />
                  )}
                </td>
                {description && (
                  <td className="api-kv-desc">
                    {typeof desc === "object" && desc !== null ? (
                      <span className="api-kv-fixed">{str((desc as Record<string, unknown>).content)}</span>
                    ) : (
                      <input className="api-kv-input" value={str(desc)} readOnly={readOnly} onChange={(e) => set(i, { ...row, description: e.target.value || undefined })} />
                    )}
                  </td>
                )}
                {extraHeader !== undefined && <td className="api-kv-extra">{renderExtra?.(row, (r) => set(i, r))}</td>}
                <td className="api-kv-del">
                  {!fixedNames && !readOnly && (
                    <button type="button" className="btn-ghost btn-xs" title={t("api.kv.remove")} onClick={() => remove(i)}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
          {!fixedNames && !readOnly && (
            <tr className="api-kv-new">
              {!noToggle && <td className="api-kv-check" />}
              <td className="api-kv-name">
                <input className="api-kv-input" list={suggestions ? listId : undefined} value="" placeholder={namePlaceholder ?? t("api.kv.addName")} onChange={(e) => add({ name: e.target.value } as Partial<R>, "name")} />
              </td>
              <td className="api-kv-value">
                <input className="api-kv-input" value="" placeholder={valuePlaceholder ?? t("api.kv.value")} onChange={(e) => add({ value: e.target.value } as Partial<R>, "value")} />
              </td>
              {description && <td className="api-kv-desc" />}
              {extraHeader !== undefined && <td />}
              <td />
            </tr>
          )}
        </tbody>
      </table>
      {!rows.length && fixedNames && emptyHint && <div className="api-empty-hint">{emptyHint}</div>}
      {suggestions && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
      {(bulk || !fixedNames) && !readOnly && (
        <div className="api-kv-tools">
          {!fixedNames && (
            <button type="button" className="btn-ghost btn-xs" onClick={() => add({})}>
              <ListPlus size={12} /> {t("api.kv.add")}
            </button>
          )}
          {bulk && (
            <button type="button" className="btn-ghost btn-xs" onClick={() => setBulkText(kvToText(rows))}>
              <TextCursorInput size={12} /> {t("api.kv.bulk")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
