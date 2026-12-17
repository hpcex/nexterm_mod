// Server-sent events of a `text/event-stream` response, listed as they arrive: time, event name,
// id and data (JSON data expands into a tree). Stays scrolled to the newest event unless the user
// scrolled up.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { backend } from "../../services/backend";
import { eventJson, eventNames, eventsToText, filterEvents, type LiveEvent } from "../../utils/apiLive";
import { JsonView } from "../JsonView";

/** Rows rendered at most (the newest); the rest are counted. */
const SHOWN = 2000;

export const SseEvents: React.FC<{ events: LiveEvent[]; dropped: number; startedAt: number; streaming: boolean }> = ({ events, dropped, startedAt, streaming }) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [open, setOpen] = useState<Set<LiveEvent>>(() => new Set());
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const names = useMemo(() => eventNames(events), [events]);
  const matched = useMemo(() => filterEvents(events, query, name), [events, query, name]);
  const shown = matched.length > SHOWN ? matched.slice(matched.length - SHOWN) : matched;

  useLayoutEffect(() => {
    const el = list.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown]);
  useEffect(() => {
    if (name && !names.includes(name)) setName("");
  }, [name, names]);

  const toggle = (e: LiveEvent) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(e)) n.delete(e);
      else n.add(e);
      return n;
    });

  return (
    <div className="api-sse">
      <div className="api-sse-bar">
        <input className="text-input api-sse-filter" placeholder={t("api.sse.filter")} value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
        {names.length > 1 && (
          <select className="text-input api-sse-name" value={name} onChange={(e) => setName(e.target.value)}>
            <option value="">{t("api.sse.allEvents")}</option>
            {names.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        )}
        <span className="api-muted">
          {matched.length === events.length ? t("api.sse.count", { count: events.length }) : t("api.sse.matched", { count: matched.length, total: events.length })}
          {dropped > 0 && ` · ${t("api.sse.dropped", { count: dropped })}`}
        </span>
        {streaming && <span className="api-sse-live">{t("api.sse.live")}</span>}
        <span className="api-spacer" />
        <button type="button" className="btn-ghost btn-xs" title={t("api.sse.copy")} disabled={!matched.length} onClick={() => void backend.writeClipboard(eventsToText(matched))}>
          <Copy size={12} />
        </button>
      </div>
      <div
        ref={list}
        className="api-sse-list"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {matched.length > shown.length && <div className="api-muted api-sse-more">{t("api.sse.older", { count: matched.length - shown.length })}</div>}
        {shown.map((e, i) => {
          const isOpen = open.has(e);
          const json = isOpen ? eventJson(e.data) : null;
          return (
            <div key={i} className={`api-sse-row ${isOpen ? "open" : ""}`}>
              <div className="api-sse-head" onClick={() => toggle(e)}>
                {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span className="api-sse-time">+{((e.at - startedAt) / 1000).toFixed(3)}s</span>
                <span className={`api-sse-event ${e.event === "error" ? "api-danger" : ""}`}>{e.event}</span>
                {e.id !== undefined && <span className="api-muted">#{e.id}</span>}
                <span className="api-sse-data">{e.data.length > 300 ? `${e.data.slice(0, 300)}…` : e.data}</span>
              </div>
              {isOpen && (json?.ok ? <JsonView value={json.value} className="api-json-tree" /> : <pre className="api-raw">{e.data}</pre>)}
            </div>
          );
        })}
        {!events.length && <div className="api-empty-hint">{streaming ? t("api.sse.waiting") : t("api.sse.none")}</div>}
      </div>
    </div>
  );
};
