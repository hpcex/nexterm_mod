// A list of headers (response headers, the request as sent, the timeline's hops, WebSocket
// handshakes): a table with columns that sort (name or value, ascending / descending, else the
// order they came in) or the raw `Name: value` text; a filter; copying everything as text or as a
// JSON object (repeated names become arrays), and one header from its row (button: the line;
// right-click: the name, the value or the line). Table or text is remembered on this computer.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ArrowUpDown, Braces, Check, Copy } from "lucide-react";
import { backend } from "../../services/backend";
import { headerRows, headersJson, headersText, nextSort, type HeaderRow, type HeaderSort } from "../../utils/apiPerf";
import { useContextMenu } from "../ContextMenu";
import "../../styles/api-perf.css";

const MODE_KEY = "nexterm.api.headersView";

type Mode = "table" | "text";

function loadMode(): Mode {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(MODE_KEY) === "text" ? "text" : "table";
  } catch {
    return "table";
  }
}

function saveMode(mode: Mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // Not kept: no storage.
  }
}

/** Shows a check mark on what was just copied. */
function useCopied(): [string | null, (id: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const copy = (id: string, text: string) => {
    void backend.writeClipboard(text);
    setCopied(id);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1200);
  };
  return [copied, copy];
}

export interface HeadersViewProps {
  headers: [string, string][];
  /** Without the filter box (small lists: the timeline's hops, a handshake). */
  compact?: boolean;
  /** Shown when there are none. */
  emptyHint?: string;
}

export const HeadersView: React.FC<HeadersViewProps> = ({ headers, compact, emptyHint }) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [mode, setMode] = useState<Mode>(loadMode);
  const [sort, setSort] = useState<HeaderSort>({ key: "original", desc: false });
  const [query, setQuery] = useState("");
  const [copied, copy] = useCopied();
  const rows = useMemo(() => headerRows(headers, sort, compact ? "" : query), [headers, sort, query, compact]);
  const filtered = !compact && query.trim() !== "";

  if (!headers.length) return <div className="api-muted api-hdr-none">{emptyHint ?? t("apiHeaders.none")}</div>;

  const pickMode = (m: Mode) => {
    setMode(m);
    saveMode(m);
  };
  const line = (r: HeaderRow) => `${r.name}: ${r.value}`;
  const rowMenu = (e: React.MouseEvent, r: HeaderRow) => {
    e.preventDefault();
    openMenu(e, [
      { label: t("apiHeaders.copyLine"), onClick: () => copy(`row${r.index}`, line(r)) },
      { label: t("apiHeaders.copyName"), onClick: () => copy(`row${r.index}`, r.name) },
      { label: t("apiHeaders.copyValue"), onClick: () => copy(`row${r.index}`, r.value) },
    ]);
  };
  const sortIcon = (key: "name" | "value") => (sort.key !== key ? <ArrowUpDown size={11} className="api-hdr-sort-idle" /> : sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />);
  const sortButton = (key: "name" | "value") => (
    <button type="button" className={`api-hdr-sort ${sort.key === key ? "active" : ""}`} title={t("apiHeaders.sortHint")} onClick={() => setSort((s) => nextSort(s, key))}>
      {t(`apiHeaders.${key}`)} {sortIcon(key)}
    </button>
  );

  return (
    <div className={`api-hdr ${compact ? "api-hdr-compact" : ""}`}>
      <div className="api-hdr-tools">
        <div className="api-seg">
          {(["table", "text"] as const).map((m) => (
            <button key={m} type="button" className={`btn-ghost btn-xs ${mode === m ? "active" : ""}`} onClick={() => pickMode(m)}>
              {t(`apiHeaders.${m}`)}
            </button>
          ))}
        </div>
        {!compact && (
          <input
            className="text-input api-hdr-filter"
            placeholder={t("apiHeaders.filter")}
            title={t("apiHeaders.filterHint")}
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        {compact && <span className="api-spacer" />}
        <button
          type="button"
          className="btn-ghost btn-xs"
          title={filtered ? t("apiHeaders.copyShown") : t("apiHeaders.copyAll")}
          disabled={!rows.length}
          onClick={() => copy("all", headersText(rows))}
        >
          {copied === "all" ? <Check size={12} /> : <Copy size={12} />}
        </button>
        <button type="button" className="btn-ghost btn-xs" title={t("apiHeaders.copyJsonHint")} disabled={!rows.length} onClick={() => copy("json", JSON.stringify(headersJson(rows), null, 2))}>
          {copied === "json" ? <Check size={12} /> : <Braces size={12} />}
          {!compact && <span className="api-hdr-tool-label">JSON</span>}
        </button>
      </div>
      {!rows.length ? (
        <div className="api-muted api-hdr-none">{t("apiHeaders.noMatch")}</div>
      ) : mode === "text" ? (
        <pre className="api-raw api-hdr-text">{headersText(rows)}</pre>
      ) : (
        // A grid rather than a table: the name column takes what the names need, up to 40 %.
        <div className="api-hdr-grid" role="table">
          <div className="api-hdr-row api-hdr-head" role="row">
            <span role="columnheader">{sortButton("name")}</span>
            <span role="columnheader">{sortButton("value")}</span>
            <span role="columnheader" />
          </div>
          {rows.map((r) => (
            <div key={r.index} className="api-hdr-row" role="row" onContextMenu={(e) => rowMenu(e, r)}>
              <span className="api-hdr-name" role="cell">
                {r.name}
              </span>
              <span className="api-hdr-value" role="cell">
                {r.value}
              </span>
              <span className="api-hdr-act" role="cell">
                <button type="button" className="btn-ghost btn-xs api-hdr-copy" title={t("apiHeaders.copyRow")} onClick={() => copy(`row${r.index}`, line(r))}>
                  {copied === `row${r.index}` ? <Check size={11} /> : <Copy size={11} />}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
