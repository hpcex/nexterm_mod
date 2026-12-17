// The console at the bottom of an API pane: a bar that opens into the log of every request the
// pane sent (request line and headers, status and headers, timings, errors, the start of the
// bodies) and the scripts' `console.*` output, newest last. Filter by source, level and text;
// copy and clear. Entries live in the pane's `ConsoleStore` (`utils/apiConsole.ts`), in memory.
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ChevronUp, Copy, Globe, Search, SquareTerminal, Trash2 } from "lucide-react";
import { backend } from "../../services/backend";
import { CONSOLE_CAP, consoleCounts, consoleToText, filterConsole, type ConsoleEntry, type ConsoleLevel, type ConsoleSource, type ConsoleStore } from "../../utils/apiConsole";
import { formatClock } from "../../utils/apiMessages";
import "../../styles/api-view.css";

const KEY = "nexterm.api.console";
const LEVELS: ConsoleLevel[] = ["error", "warn", "info", "log", "debug"];

function readPrefs(): { open: boolean; height: number } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as { open?: boolean; height?: number };
    return { open: Boolean(v.open), height: typeof v.height === "number" ? v.height : 220 };
  } catch {
    return { open: false, height: 220 };
  }
}

export const ApiConsole: React.FC<{ store: ConsoleStore }> = ({ store }) => {
  const { t } = useTranslation();
  const state = useSyncExternalStore(store.subscribe, store.get);
  const [prefs, setPrefs] = useState(readPrefs);
  const [source, setSource] = useState<"" | ConsoleSource>("");
  const [level, setLevel] = useState<"" | ConsoleLevel>("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const shown = useMemo(() => filterConsole(state.entries, { source, levels: level ? [level] : [], query }), [state.entries, source, level, query]);
  const counts = useMemo(() => consoleCounts(state.entries), [state.entries]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      /* a convenience */
    }
  }, [prefs]);

  // Newest last: stay at the end unless the user scrolled up.
  useLayoutEffect(() => {
    const el = list.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [shown, prefs.open]);

  const toggleRow = (id: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = prefs.height;
    const move = (ev: MouseEvent) => setPrefs((p) => ({ ...p, height: Math.max(90, Math.min(window.innerHeight * 0.8, h0 + (y0 - ev.clientY))) }));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div className={`api-console-pane ${prefs.open ? "open" : ""}`} style={prefs.open ? { height: prefs.height } : undefined}>
      {prefs.open && <div className="api-console-resize" title={t("api.paneConsole.resize")} onMouseDown={startResize} />}
      <div className="api-console-bar">
        <button type="button" className="btn-ghost btn-xs api-console-toggle" title={prefs.open ? t("api.paneConsole.hide") : t("api.paneConsole.show")} onClick={() => setPrefs((p) => ({ ...p, open: !p.open }))}>
          {prefs.open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          <SquareTerminal size={13} />
          <span>{t("api.paneConsole.title")}</span>
          {state.entries.length > 0 && <span className="api-count">{state.entries.length}</span>}
          {counts.error > 0 && <span className="api-console-badge error">{counts.error}</span>}
          {counts.warn > 0 && <span className="api-console-badge warn">{counts.warn}</span>}
        </button>
        {prefs.open && (
          <>
            <div className="api-seg">
              {(["", "network", "script"] as const).map((s) => (
                <button key={s || "all"} type="button" className={`btn-ghost btn-xs ${source === s ? "active" : ""}`} onClick={() => setSource(s)}>
                  {t(`api.paneConsole.${s || "all"}`)}
                </button>
              ))}
            </div>
            <select className="text-input api-console-level" value={level} onChange={(e) => setLevel(e.target.value as "" | ConsoleLevel)}>
              <option value="">{t("api.paneConsole.allLevels")}</option>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {t(`api.paneConsole.level.${l}`)}
                </option>
              ))}
            </select>
            <span className="api-msg-search">
              <Search size={12} />
              <input className="text-input" placeholder={t("api.paneConsole.filter")} value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
            </span>
            <span className="api-spacer" />
            <button type="button" className="btn-ghost btn-xs" title={t("api.paneConsole.copy")} disabled={!shown.length} onClick={() => void backend.writeClipboard(consoleToText(shown))}>
              <Copy size={12} />
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              title={t("api.paneConsole.clear")}
              disabled={!state.entries.length && !state.dropped}
              onClick={() => {
                store.clear();
                setOpen(new Set());
              }}
            >
              <Trash2 size={12} />
            </button>
          </>
        )}
      </div>
      {prefs.open && (
        <div
          ref={list}
          className="api-console-list"
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {state.dropped > 0 && <div className="api-muted api-msg-dropped">{t("api.paneConsole.dropped", { count: state.dropped, max: CONSOLE_CAP })}</div>}
          {!state.entries.length ? (
            <div className="api-empty-hint">{t("api.paneConsole.empty")}</div>
          ) : !shown.length ? (
            <div className="api-empty-hint">{t("api.paneConsole.noMatch")}</div>
          ) : (
            shown.map((e) => <ConsoleRow key={e.id} entry={e} open={open.has(e.id)} onToggle={toggleRow} levelLabel={t(`api.paneConsole.level.${e.level}`)} />)
          )}
        </div>
      )}
    </div>
  );
};

const ConsoleRow = memo(function ConsoleRow({ entry: e, open, onToggle, levelLabel }: { entry: ConsoleEntry; open: boolean; onToggle: (id: number) => void; levelLabel: string }) {
  const { t } = useTranslation();
  const expandable = Boolean(e.detail) || e.title.includes("\n");
  return (
    <div className={`api-console-row api-console-${e.level} ${open ? "open" : ""}`}>
      <div className="api-console-head" onClick={() => expandable && onToggle(e.id)}>
        <span className="api-msg-caret">{expandable ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
        <span className="api-msg-time">{formatClock(e.at)}</span>
        <span className={`api-log-level api-log-level-${e.level}`}>{levelLabel}</span>
        <span className="api-console-src" title={t(`api.paneConsole.${e.source}`)}>
          {e.source === "network" ? <Globe size={11} /> : <SquareTerminal size={11} />}
        </span>
        {e.request && <span className="api-console-req" title={e.request}>{e.request}</span>}
        <span className="api-console-title">{open ? e.title.split("\n")[0] : e.title.replace(/\s+/g, " ")}</span>
        <button
          type="button"
          className="btn-ghost btn-xs api-msg-copy"
          title={t("api.msg.log.copy")}
          onClick={(ev) => {
            ev.stopPropagation();
            void backend.writeClipboard(e.detail ?? e.title);
          }}
        >
          <Copy size={11} />
        </button>
      </div>
      {open && <pre className="api-console-detail">{e.detail ?? e.title}</pre>}
    </div>
  );
});
