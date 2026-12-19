// Candidate values of a variable (OpenCollection `value: [{ title, value, selected }]`): pick the
// one in use, add one, rename or remove the selected one. The value editor next to it edits the
// selected candidate (`utils/apiDoc` `withTypedValue`).
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, X } from "lucide-react";
import { addValueVariant, nextVariantTitle, removeValueVariant, renameValueVariant, selectValueVariant, valueVariants } from "../../utils/apiMore";

export const ValueVariants: React.FC<{ value: unknown; onChange: (value: unknown) => void; readOnly?: boolean }> = ({ value, onChange, readOnly }) => {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const v = valueVariants(value);
  const add = () => onChange(addValueVariant(value, nextVariantTitle(value, t("api.more.variants.base")), t("api.more.variants.first")));
  if (!v) {
    return readOnly ? null : (
      <button type="button" className="btn-ghost btn-xs api-variant-add" title={t("api.more.variants.add")} onClick={add}>
        <Plus size={11} />
      </button>
    );
  }
  const finish = (text: string, cancel: boolean) => {
    setRenaming(false);
    if (!cancel && text.trim()) onChange(renameValueVariant(value, v.selected, text.trim()));
  };
  return (
    <span className="api-value-variants">
      {renaming ? (
        <input
          className="api-kv-input api-variant-select"
          autoFocus
          defaultValue={v.titles[v.selected]}
          onBlur={(e) => finish(e.target.value, e.target.dataset.cancel === "1")}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              (e.target as HTMLInputElement).dataset.cancel = "1";
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      ) : (
        <select className="api-kv-input api-variant-select" value={v.selected} title={`${v.titles[v.selected] ?? ""}\n${t("api.more.variants.pick")}`} onChange={(e) => onChange(selectValueVariant(value, Number(e.target.value)))}>
          {v.titles.map((title, i) => (
            <option key={i} value={i}>
              {title}
            </option>
          ))}
        </select>
      )}
      {!readOnly && !renaming && (
        <>
          <button type="button" className="btn-ghost btn-xs" title={t("api.more.variants.rename")} onClick={() => setRenaming(true)}>
            <Pencil size={11} />
          </button>
          <button type="button" className="btn-ghost btn-xs" title={t("api.more.variants.add")} onClick={add}>
            <Plus size={11} />
          </button>
          <button type="button" className="btn-ghost btn-xs" title={t("api.more.variants.remove")} onClick={() => onChange(removeValueVariant(value, v.selected))}>
            <X size={11} />
          </button>
        </>
      )}
    </span>
  );
};
