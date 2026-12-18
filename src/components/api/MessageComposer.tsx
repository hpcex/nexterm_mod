// The message composer of WebSocket and gRPC requests: the saved messages as chips (the selected
// one is in the editor; double-click renames), the message type (text / JSON / XML / binary) and
// the editor. Binary messages are saved as Base64 and can be typed as Base64 or hex.
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CompletionSource } from "@codemirror/autocomplete";
import { AlertTriangle, Plus, Wand2, X } from "lucide-react";
import { prettyJson } from "../../utils/apiBody";
import {
  addMessage,
  base64ToBytes,
  base64ToHexText,
  binaryToBase64,
  convertMessageData,
  jsonProblem,
  removeMessage,
  renameMessage,
  selectedIndex,
  selectMessage,
  updateSelected,
  type BinaryFormat,
  type MessageType,
  type MessageVariant,
} from "../../utils/apiMessages";
import { formatBytes } from "../../utils/apiResponse";
import { CodeEditor } from "./CodeEditor";
import { useVarIndex } from "./context";
import "../../styles/api-streams.css";

export interface MessageComposerProps {
  variants: MessageVariant[];
  onChange: (next: MessageVariant[]) => void;
  /** Types offered; with one there is no type picker (gRPC: JSON). */
  types: readonly MessageType[];
  /** Type of the first message when there is none yet. */
  defaultType: MessageType;
  readOnly?: boolean;
  /** Buttons at the right end of the bar (send ...). */
  actions?: React.ReactNode;
  /** Controls after the type picker (generate example, message type names ...). */
  extra?: React.ReactNode;
  placeholder?: string;
  /** The binary input cannot be converted (the message must not be sent): the reason, or null. */
  onBinaryError?: (error: string | null) => void;
  /** Completion of JSON messages (gRPC: fields of the input type). */
  completion?: CompletionSource;
}

export const MessageComposer: React.FC<MessageComposerProps> = ({ variants, onChange, types, defaultType, readOnly, actions, extra, placeholder, onBinaryError, completion }) => {
  const { t } = useTranslation();
  const vars = useVarIndex();
  const [renaming, setRenaming] = useState<number | null>(null);
  const index = selectedIndex(variants);
  const current = variants[index] ?? { title: "", selected: true, type: defaultType, data: "" };
  const titleOf = (n: number) => t("api.msg.variant", { n });
  const set = (patch: Partial<Omit<MessageVariant, "selected">>) => onChange(updateSelected(variants, patch, defaultType));
  const problem = current.type === "json" ? jsonProblem(current.data) : null;

  // Only binary messages can be unsendable as typed.
  useEffect(() => {
    if (current.type !== "binary") onBinaryError?.(null);
  }, [current.type, onBinaryError]);

  const chips = variants.length > 1 || (variants.length === 1 && variants[0].title) ? variants : [];
  return (
    <div className="api-msg-composer">
      <div className="api-body-bar api-msg-bar">
        {types.length > 1 && (
          <select
            className="text-input api-msg-type"
            value={current.type}
            disabled={readOnly}
            onChange={(e) => {
              const type = e.target.value as MessageType;
              set({ type, data: convertMessageData(current, type) });
            }}
          >
            {types.map((ty) => (
              <option key={ty} value={ty}>
                {t(`api.msg.type.${ty}`)}
              </option>
            ))}
          </select>
        )}
        {current.type === "json" && !readOnly && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.msg.prettify")} disabled={!current.data.trim()} onClick={() => set({ data: prettyJson(current.data) })}>
            <Wand2 size={12} /> {t("api.msg.prettify")}
          </button>
        )}
        {extra}
        {problem && (
          <span className="api-msg-problem" title={problem}>
            <AlertTriangle size={12} /> {t("api.msg.badJson")}
          </span>
        )}
        <span className="api-spacer" />
        {actions}
      </div>
      <div className="api-variants api-msg-variants">
        {chips.map((v, i) => (
          <span
            key={i}
            className={`api-variant ${i === index ? "active" : ""}`}
            title={readOnly ? undefined : t("api.msg.renameHint")}
            onClick={() => i !== index && onChange(selectMessage(variants, i))}
            onDoubleClick={() => !readOnly && setRenaming(i)}
          >
            {renaming === i ? (
              <input
                className="api-variant-name"
                autoFocus
                defaultValue={v.title}
                onClick={(e) => e.stopPropagation()}
                onBlur={(e) => {
                  if (!e.target.dataset.cancel) onChange(renameMessage(variants, i, e.target.value));
                  setRenaming(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    (e.target as HTMLInputElement).dataset.cancel = "1";
                    setRenaming(null);
                  }
                }}
              />
            ) : (
              v.title || titleOf(i + 1)
            )}
            {!readOnly && (
              <button type="button" className="api-variant-x" title={t("api.msg.removeVariant")} onClick={(e) => (e.stopPropagation(), onChange(removeMessage(variants, i)))}>
                <X size={10} />
              </button>
            )}
          </span>
        ))}
        {!readOnly && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.msg.addVariantHint")} onClick={() => onChange(addMessage(variants, titleOf, defaultType))}>
            <Plus size={12} /> {t("api.msg.addVariant")}
          </button>
        )}
      </div>
      {current.type === "binary" ? (
        <BinaryInput key={index} value={current.data} readOnly={readOnly} onChange={(data) => set({ data })} onError={onBinaryError} />
      ) : (
        <CodeEditor
          className="api-msg-code"
          language={current.type === "json" ? "json" : current.type === "xml" ? "xml" : "text"}
          value={current.data}
          readOnly={readOnly}
          vars={vars}
          completion={current.type === "json" ? completion : undefined}
          placeholder={placeholder ?? t("api.msg.placeholder")}
          onChange={(data) => data !== current.data && set({ data })}
        />
      )}
    </div>
  );
};

/**
 * Binary message input. The file keeps Base64; in hex mode the hex text is local and only valid
 * text is written back, so a half-typed byte does not change the saved message.
 */
const BinaryInput: React.FC<{ value: string; readOnly?: boolean; onChange: (base64: string) => void; onError?: (error: string | null) => void }> = ({ value, readOnly, onChange, onError }) => {
  const { t } = useTranslation();
  const [format, setFormat] = useState<BinaryFormat>("base64");
  const [hex, setHex] = useState(() => base64ToHexText(value) ?? "");
  const [hexError, setHexError] = useState<string | null>(null);
  const written = useRef(value);

  // Replaced from outside (another message, reload): show it in hex too.
  useEffect(() => {
    if (value === written.current) return;
    written.current = value;
    setHex(base64ToHexText(value) ?? "");
    setHexError(null);
  }, [value]);

  const b64Bytes = value.trim() ? base64ToBytes(value) : new Uint8Array();
  const error = format === "hex" ? hexError : b64Bytes ? null : t("api.msg.binaryInvalid.base64");
  const hexBytes = format === "hex" ? binaryToBase64(hex, "hex") : null;
  const size = hexBytes ? (hexBytes.ok ? hexBytes.size : null) : (b64Bytes?.length ?? null);

  useEffect(() => {
    onError?.(error);
  }, [error, onError]);

  const editHex = (text: string) => {
    setHex(text);
    const r = binaryToBase64(text, "hex");
    if (!r.ok) {
      setHexError(t(`api.msg.binaryInvalid.${r.error}`));
      return;
    }
    setHexError(null);
    written.current = r.base64;
    onChange(r.base64);
  };

  const switchTo = (f: BinaryFormat) => {
    if (f === format) return;
    if (f === "hex") {
      const h = base64ToHexText(value);
      if (h === null) return;
      setHex(h);
      setHexError(null);
    }
    setFormat(f);
  };

  return (
    <div className="api-msg-binary">
      <div className="api-msg-binary-bar">
        <div className="api-seg">
          {(["base64", "hex"] as const).map((f) => (
            <button key={f} type="button" className={`btn-ghost btn-xs ${format === f ? "active" : ""}`} disabled={f === "hex" && !b64Bytes} onClick={() => switchTo(f)}>
              {t(`api.msg.binaryFormat.${f}`)}
            </button>
          ))}
        </div>
        {size !== null && <span className="api-muted">{formatBytes(size)}</span>}
        {error && (
          <span className="api-msg-problem">
            <AlertTriangle size={12} /> {error}
          </span>
        )}
      </div>
      <textarea
        className="text-input api-msg-binary-text"
        spellCheck={false}
        readOnly={readOnly}
        placeholder={format === "hex" ? "48 65 6c 6c 6f" : "SGVsbG8="}
        value={format === "hex" ? hex : value}
        onChange={(e) => (format === "hex" ? editHex(e.target.value) : ((written.current = e.target.value), onChange(e.target.value)))}
      />
    </div>
  );
};
