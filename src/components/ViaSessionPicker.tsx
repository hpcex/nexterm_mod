import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Search } from "lucide-react";
import type { SessionConfig } from "../types/domain";
import { resolveVia, sshTarget, viaCandidates, viaName } from "../utils/viaSession";

interface Props {
  /** The saved sessions (the SSH ones are offered). */
  sessions: SessionConfig[];
  /** The SSH session's id, or "" for none. */
  value: string;
  onChange: (id: string) => void;
}

/** A searchable single control for choosing a saved SSH session to go through. */
export const ViaSessionPicker: React.FC<Props> = ({ sessions, value, onChange }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const all = useMemo(() => viaCandidates(sessions), [sessions]);
  const shown = useMemo(() => viaCandidates(sessions, query), [sessions, query]);
  const current = value ? resolveVia(sessions, value) : null;
  const noneLabel = t("via.none");
  const noneMatches = !query.trim() || noneLabel.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

  const optionLabel = (s: SessionConfig) => {
    const name = viaName(s);
    const target = sshTarget(s);
    const group = s.group?.split(">").join(" › ");
    return {
      name,
      details: [target !== name ? target : "", group].filter(Boolean).join(" · "),
    };
  };

  const selectedLabel = current?.kind === "ok"
    ? optionLabel(current.session).name
    : current?.kind === "missing"
    ? t("via.missing")
    : current?.kind === "notSsh"
    ? t("via.notSsh", { name: viaName(current.session) })
    : noneLabel;

  useEffect(() => {
    if (open) {
      setQuery("");
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  const choose = (id: string) => {
    onChange(id);
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  };

  const selectFirst = () => {
    const first = listRef.current?.querySelector<HTMLButtonElement>("button[role='option']:not(:disabled)");
    if (first) choose(first.dataset.value ?? "");
  };

  const onOptionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End" && event.key !== "Escape") return;
    event.preventDefault();
    if (event.key === "Escape") {
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    const options = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[role='option']:not(:disabled)") ?? []);
    if (event.key === "Home") options[0]?.focus();
    else if (event.key === "End") options[options.length - 1]?.focus();
    else {
      const index = options.indexOf(event.currentTarget);
      options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length]?.focus();
    }
  };

  return (
    <div className="field node-picker via-picker">
      <span>{t("via.label")}</span>
      <div className="via-picker-control" ref={rootRef}>
        <button
          ref={triggerRef}
          type="button"
          className="text-input via-picker-trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listId}
          title={value ? t("via.hint") : t("via.label")}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
        >
          <span className={value ? "" : "via-picker-placeholder"}>{selectedLabel}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>

        {open && (
          <div className="via-picker-popover">
            <div className="via-picker-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                className="via-picker-search-input"
                placeholder={t("via.search")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setOpen(false);
                    setQuery("");
                    triggerRef.current?.focus();
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    listRef.current?.querySelector<HTMLButtonElement>("button[role='option']:not(:disabled)")?.focus();
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    selectFirst();
                  }
                }}
              />
            </div>
            <div className="via-picker-options" id={listId} role="listbox" ref={listRef}>
              {current && current.kind !== "ok" && !query.trim() && (
                <button type="button" className="via-picker-option invalid" role="option" aria-selected="true" disabled>
                  <span className="via-picker-option-copy"><strong>{selectedLabel}</strong></span>
                  <Check size={14} />
                </button>
              )}
              {noneMatches && (
                <button
                  type="button"
                  className="via-picker-option"
                  role="option"
                  aria-selected={!value}
                  data-value=""
                  onClick={() => choose("")}
                  onKeyDown={onOptionKeyDown}
                >
                  <span className="via-picker-option-copy"><strong>{noneLabel}</strong></span>
                  {!value && <Check size={14} />}
                </button>
              )}
              {shown.map((session) => {
                const label = optionLabel(session);
                const selected = session.id === value;
                return (
                  <button
                    key={session.id}
                    type="button"
                    className="via-picker-option"
                    role="option"
                    aria-selected={selected}
                    data-value={session.id}
                    onClick={() => choose(session.id)}
                    onKeyDown={onOptionKeyDown}
                  >
                    <span className="via-picker-option-copy">
                      <strong>{label.name}</strong>
                      {label.details && <small>{label.details}</small>}
                    </span>
                    {selected && <Check size={14} />}
                  </button>
                );
              })}
              {!all.length && <div className="via-picker-empty">{t("via.empty")}</div>}
              {all.length > 0 && !noneMatches && !shown.length && <div className="via-picker-empty">{t("via.noMatch")}</div>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
