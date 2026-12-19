// A one-line input that colours `{{variables}}` (defined / unknown / secret / dynamic), shows a
// variable's value and scope on hover, and completes names after `{{`. The text is drawn by a
// mirror behind a transparent input, so editing stays a plain <input>.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import { applyVarCompletion, completeVars, lookupVar, tokenizeVars, varQueryAt, varValueText, type VarInfo } from "../../utils/apiVars";
import { useVarIndex } from "./context";

export interface VarInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  /** Masked (with a button to show it); no highlighting. */
  secret?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  title?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLInputElement>) => void;
  onBlur?: () => void;
  inputRef?: React.MutableRefObject<HTMLInputElement | null>;
}

let measureCanvas: HTMLCanvasElement | null = null;
function textWidth(text: string, font: string): number {
  measureCanvas ??= document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return text.length * 7;
  ctx.font = font;
  return ctx.measureText(text).width;
}

/** The hover card of a variable (also used by the code editors). */
export const VarCard: React.FC<{ name: string; info: VarInfo }> = ({ name, info }) => {
  const { t } = useTranslation();
  return (
    <div className="api-var-card">
      <div className="api-var-card-head">
        <span className={`api-var-dot api-var-${info.status}`} />
        <code>{name}</code>
        {info.scope && <span className="api-var-scope">{t(`api.scope.${info.scope}`)}</span>}
      </div>
      <div className="api-var-card-value">
        {info.status === "secret"
          ? t("api.vars.secretValue")
          : info.status === "dynamic"
            ? t("api.vars.dynamicValue")
            : info.status === "process"
              ? t("api.vars.processValue")
              : info.status === "unknown"
                ? t("api.vars.unknownValue")
                : varValueText(info.value) || <em>{t("api.vars.emptyValue")}</em>}
      </div>
    </div>
  );
};

export const VarInput: React.FC<VarInputProps> = ({ value, onChange, placeholder, className, secret, readOnly, autoFocus, title, onKeyDown, onPaste, onBlur, inputRef }) => {
  const index = useVarIndex();
  const [shown, setShown] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ name: string; x: number; y: number } | null>(null);
  const [complete, setComplete] = useState<{ from: number; query: string; x: number; y: number; sel: number } | null>(null);
  const masked = secret && !shown;
  const segments = useMemo(() => (masked ? [] : tokenizeVars(value)), [value, masked]);

  const setRef = (el: HTMLInputElement | null) => {
    input.current = el;
    if (inputRef) inputRef.current = el;
  };

  // Focused on mount (a row just added from what was typed): caret after the text.
  useEffect(() => {
    const el = input.current;
    if (autoFocus && el) el.setSelectionRange(el.value.length, el.value.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const syncScroll = useCallback(() => {
    if (mirror.current && input.current) mirror.current.scrollLeft = input.current.scrollLeft;
  }, []);
  useLayoutEffect(syncScroll, [value, syncScroll]);

  const options = useMemo(() => (complete ? completeVars(index, complete.query, 60) : []), [complete, index]);

  /** Opens / updates / closes the completion list for the caret. */
  const updateComplete = () => {
    const el = input.current;
    if (!el || masked || readOnly) return;
    const caret = el.selectionStart ?? el.value.length;
    const q = varQueryAt(el.value, caret);
    if (!q) {
      setComplete(null);
      return;
    }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const x = r.left + parseFloat(cs.paddingLeft || "0") + textWidth(el.value.slice(0, q.from - 2), cs.font) - el.scrollLeft;
    setComplete((c) => ({ from: q.from, query: q.query, x: Math.min(Math.max(r.left, x), window.innerWidth - 260), y: r.bottom + 2, sel: c && c.from === q.from ? c.sel : 0 }));
  };

  const apply = (name: string) => {
    const el = input.current;
    if (!el || !complete) return;
    const caret = el.selectionStart ?? el.value.length;
    const next = applyVarCompletion(el.value, complete.from, caret, name);
    onChange(next.text);
    setComplete(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.cursor, next.cursor);
      syncScroll();
    });
  };

  useEffect(() => {
    if (complete && !options.length) setComplete(null);
  }, [complete, options.length]);

  const keyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (complete && options.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setComplete({ ...complete, sel: (complete.sel + d + options.length) % options.length });
        return;
      }
      if ((e.key === "Enter" && !e.ctrlKey && !e.metaKey) || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        apply(options[complete.sel]?.name ?? options[0].name);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setComplete(null);
        return;
      }
    }
    onKeyDown?.(e);
  };

  /** The variable under the pointer (hit-testing the mirror's spans). */
  const mouseMove = (e: React.MouseEvent) => {
    if (masked || !mirror.current) return;
    for (const el of Array.from(mirror.current.querySelectorAll<HTMLElement>("[data-var]"))) {
      const r = el.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        const name = el.dataset.var!;
        if (hover?.name !== name) setHover({ name, x: r.left, y: r.bottom + 4 });
        return;
      }
    }
    if (hover) setHover(null);
  };

  return (
    <div className={`api-var-input ${className ?? ""} ${readOnly ? "readonly" : ""}`} title={title}>
      {!masked && (
        <div className="api-var-mirror" ref={mirror} aria-hidden>
          {segments.map((s, i) => {
            if (!s.name) return <span key={i}>{s.text}</span>;
            const info = lookupVar(index, s.name);
            return (
              <span key={i} data-var={s.name} className={`api-var api-var-${info.status}`}>
                {s.text}
              </span>
            );
          })}
          {/* Keeps the mirror as wide as the input's scroll width. */}
          <span> </span>
        </div>
      )}
      <input
        ref={setRef}
        className={masked ? "api-var-plain" : "api-var-field"}
        type={masked ? "password" : "text"}
        spellCheck={false}
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        autoFocus={autoFocus}
        onChange={(e) => {
          onChange(e.target.value);
          requestAnimationFrame(updateComplete);
        }}
        onKeyDown={keyDown}
        onKeyUp={(e) => {
          syncScroll();
          if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") updateComplete();
        }}
        onClick={() => {
          syncScroll();
          if (complete) updateComplete();
        }}
        onScroll={syncScroll}
        onSelect={syncScroll}
        onPaste={onPaste}
        onBlur={() => {
          // Let a click on the list land first.
          window.setTimeout(() => setComplete(null), 150);
          onBlur?.();
        }}
        onMouseMove={mouseMove}
        onMouseLeave={() => setHover(null)}
      />
      {secret && (
        <button type="button" className="api-var-eye" tabIndex={-1} onClick={() => setShown((v) => !v)}>
          {shown ? <EyeOff size={12} /> : <Eye size={12} />}
        </button>
      )}
      {hover &&
        !complete &&
        createPortal(
          <div className="api-var-pop" style={{ left: Math.min(hover.x, window.innerWidth - 320), top: hover.y }}>
            <VarCard name={hover.name} info={lookupVar(index, hover.name)} />
          </div>,
          document.body
        )}
      {complete &&
        options.length > 0 &&
        createPortal(
          <div className="api-var-complete" style={{ left: complete.x, top: complete.y }} onMouseDown={(e) => e.preventDefault()}>
            {options.map((o, i) => (
              <div
                key={o.name}
                ref={i === complete.sel ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                className={`api-var-option ${i === complete.sel ? "selected" : ""}`}
                onMouseDown={() => apply(o.name)} onMouseEnter={() => setComplete({ ...complete, sel: i })}>
                <span className="api-var-option-name" title={o.name}>{o.name}</span>
                <span className="api-var-option-scope">{o.dynamic ? "$" : o.scope ?? ""}</span>
              </div>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
};
