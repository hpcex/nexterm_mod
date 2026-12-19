import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Braces, ChevronDown, Plus } from "lucide-react";
import {
  QUICK_BUILTIN_VARS,
  applyQuickVarCompletion,
  insertQuickVar,
  quickVarCompletion,
  type QuickVarCompletion,
} from "../utils/quickCommands";

/** Pixel position of a caret inside a textarea (mirror element: same font, wrapping, padding). */
function caretPoint(area: HTMLTextAreaElement, pos: number): { left: number; top: number; height: number } {
  const style = getComputedStyle(area);
  const div = document.createElement("div");
  for (const p of [
    "boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "tabSize", "whiteSpace", "wordBreak",
  ] as const) {
    div.style[p] = style[p];
  }
  div.style.position = "absolute";
  div.style.visibility = "hidden";
  div.style.overflow = "hidden";
  div.style.top = "0";
  div.style.left = "-9999px";
  div.textContent = area.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = "​";
  div.appendChild(mark);
  document.body.appendChild(div);
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.3;
  const point = { left: mark.offsetLeft - area.scrollLeft, top: mark.offsetTop - area.scrollTop, height: lineHeight };
  div.remove();
  return point;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Variable names other quick commands use (offered first). */
  knownVars: string[];
}

/**
 * The text of a quick command: a textarea with an "Insert variable" menu and completion
 * of `{{name}}` while typing (↑↓ pick, Enter / Tab insert, Esc close).
 */
export const QuickTextEditor: React.FC<Props> = ({ value, onChange, placeholder, knownVars }) => {
  const { t } = useTranslation();
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ right: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const menuOpen = menu !== null;
  const setMenuOpen = (open: boolean) => {
    if (!open) return setMenu(null);
    const r = menuRef.current?.getBoundingClientRect();
    if (!r) return;
    const right = window.innerWidth - r.right;
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    // Below the button when there is room for most of it, else above.
    setMenu(below >= 260 || below >= above ? { right, top: r.bottom + 4, maxHeight: below } : { right, bottom: window.innerHeight - r.top + 4, maxHeight: above });
  };
  const [comp, setComp] = useState<(QuickVarCompletion & { selected: number; left: number; top: number }) | null>(null);
  // Selection to restore after a programmatic change.
  const pendingSel = useRef<[number, number] | null>(null);

  useLayoutEffect(() => {
    const sel = pendingSel.current;
    const area = areaRef.current;
    if (!sel || !area) return;
    pendingSel.current = null;
    area.focus();
    area.setSelectionRange(sel[0], sel[1]);
  }, [value]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null);
    };
    // Placed once from the button: scrolling the form (not the menu) or resizing closes it.
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && menuRef.current?.contains(e.target))) setMenu(null);
    };
    const onResize = () => setMenu(null);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);

  const varLabel = (name: string) =>
    name.startsWith("$") ? t(`quickVars.builtin.${name.slice(1)}`, { defaultValue: name }) : t("quickVars.custom");

  const refresh = (area: HTMLTextAreaElement) => {
    if (area.selectionStart !== area.selectionEnd) return setComp(null);
    const c = quickVarCompletion(area.value, area.selectionStart, knownVars);
    if (!c) return setComp(null);
    const p = caretPoint(area, c.start);
    // Below the line, or above it when the list would run past the bottom of the box.
    const listHeight = Math.min(200, c.items.length * 22 + 30);
    const below = p.top + p.height + 4;
    const top = below + listHeight > area.clientHeight && p.top - listHeight - 4 >= 0 ? p.top - listHeight - 4 : below;
    setComp((prev) => ({
      ...c,
      // Keep the highlighted name while it is still offered.
      selected: Math.max(0, prev ? c.items.indexOf(prev.items[prev.selected]) : 0),
      left: area.offsetLeft + Math.max(0, Math.min(p.left, area.clientWidth - 220)),
      top: area.offsetTop + top,
    }));
  };

  const pick = (name: string) => {
    const area = areaRef.current;
    if (!comp || !area) return;
    const r = applyQuickVarCompletion(area.value, comp, name);
    pendingSel.current = [r.caret, r.caret];
    setComp(null);
    onChange(r.text);
  };

  const insert = (name: string, selectName = false) => {
    const area = areaRef.current;
    setMenuOpen(false);
    if (!area) return;
    const r = insertQuickVar(area.value, area.selectionStart, area.selectionEnd, name, selectName);
    pendingSel.current = [r.selStart, r.selEnd];
    onChange(r.text);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!comp) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = comp.items.length;
      setComp({ ...comp, selected: (comp.selected + (e.key === "ArrowDown" ? 1 : -1) + n) % n });
    } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      pick(comp.items[comp.selected]);
    } else if (e.key === "Escape") {
      // Close the list only, not the dialog.
      e.preventDefault();
      e.nativeEvent.stopImmediatePropagation();
      setComp(null);
    }
  };

  const custom = knownVars.slice(0, 12);

  return (
    <div className="qm-text-wrap">
      <div className="qm-text-head">
        <span>{t("quickManager.text")}</span>
        <div className="qm-var-menu" ref={menuRef}>
          <button
            type="button"
            className="btn-ghost btn-sm"
            title={t("quickVars.insertTip")}
            // Keep the textarea's selection.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <Braces size={13} /> {t("quickVars.insert")} <ChevronDown size={12} />
          </button>
          {menu && (
            <div
              className="qm-var-pop"
              style={{ right: menu.right, top: menu.top, bottom: menu.bottom, maxHeight: Math.min(360, menu.maxHeight) }}
              onMouseDown={(e) => e.preventDefault()}
            >
              <div className="qm-var-item" onClick={() => insert(t("quickVars.newName"), true)}>
                <Plus size={12} className="ac-icon" />
                <span>{t("quickVars.newVar")}</span>
                <span className="ac-detail mono">{`{{${t("quickVars.newName")}}}`}</span>
              </div>
              {custom.length > 0 && <div className="qm-var-sep">{t("quickVars.used")}</div>}
              {custom.map((n) => (
                <div key={n} className="qm-var-item" onClick={() => insert(n)}>
                  <span className="mono">{`{{${n}}}`}</span>
                </div>
              ))}
              <div className="qm-var-sep">{t("quickVars.builtins")}</div>
              {QUICK_BUILTIN_VARS.map((b) => (
                <div key={b} className="qm-var-item" onClick={() => insert(`$${b}`)}>
                  <span className="mono">{`{{$${b}}}`}</span>
                  <span className="ac-detail">{t(`quickVars.builtin.${b}`)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="qm-text-box">
        <textarea
          ref={areaRef}
          className="text-input qm-text"
          spellCheck={false}
          value={value}
          placeholder={placeholder}
          onChange={(e) => {
            onChange(e.target.value);
            refresh(e.target);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) refresh(e.currentTarget);
          }}
          onClick={(e) => refresh(e.currentTarget)}
          onScroll={() => setComp(null)}
          onBlur={() => setComp(null)}
        />
        {comp && (
          <div className="ac-popup qm-var-ac" style={{ left: comp.left, top: comp.top }} onMouseDown={(e) => e.preventDefault()}>
            {comp.items.map((n, i) => (
              <div key={n} className={`ac-item ${i === comp.selected ? "selected" : ""}`} onClick={() => pick(n)}>
                <Braces size={12} className="ac-icon ac-option" />
                <span className="ac-label mono">{n}</span>
                <span className="ac-detail">{varLabel(n)}</span>
              </div>
            ))}
            <div className="ac-hint">{t("quickVars.completeHint")}</div>
          </div>
        )}
      </div>
    </div>
  );
};
