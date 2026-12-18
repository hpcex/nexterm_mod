// The message log of a WebSocket connection, gRPC call, event stream (SSE) or GraphQL
// subscription: newest first, a text, direction and event-name filter, pause (the list stays put
// while new messages keep arriving), copy, export to a file (JSON Lines or text) and clear; a row
// opens to the message as a JSON tree / raw text / hex dump, or the headers and status of an event.
// `useMessageLog` collects entries and renders them at most once a frame, so a fast stream does
// not re-render the list per message.
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Circle, Copy, Download, Pause, Play, Search, Trash2 } from "lucide-react";
import { backend } from "../../services/backend";
import {
  appendLog,
  base64ToBytes,
  decodeUtf8,
  EMPTY_LOG,
  entryCopyText,
  entryDirection,
  entryNames,
  filterLog,
  formatClock,
  logEntry,
  logToJsonLines,
  logToText,
  MAX_LOG,
  newerThan,
  parseJsonText,
  previewText,
  type LogEntry,
  type LogFilter,
  type LogKind,
  type LogMarker,
  type LogState,
} from "../../utils/apiMessages";
import { formatBytes, hexRows } from "../../utils/apiResponse";
import { JsonTree } from "../JsonTree";
import { JsonView } from "../JsonView";
import { PairList } from "./MessageShared";
import "../../styles/api-streams.css";
import "../../styles/api-view.css";

/** The text of a marker line (skipped messages, a reconnect, a completed subscription). */
export function useMarkerText(): (m: LogMarker) => string {
  const { t } = useTranslation();
  return useCallback(
    (m: LogMarker) =>
      m.key === "reconnect" && m.lastId ? t("api.view.marker.reconnectWithId", { attempt: m.attempt, lastId: m.lastId }) : t(`api.view.marker.${m.key}`, { count: m.count, attempt: m.attempt }),
    [t]
  );
}

/** Bytes shown in a hex dump. */
const HEX_LIMIT = 64 * 1024;
/** Characters of a payload shown as text. */
const TEXT_LIMIT = 1024 * 1024;

/**
 * The log of a connection / call. `push(entries, now)`: `now` renders at once (state changes such
 * as close / trailers); otherwise entries are collected until the next frame. A minimized window
 * has no frames, so a long backlog is folded in without waiting for one. `skipped(count)` adds the
 * marker for messages the backend left out (flow control).
 */
export function useMessageLog() {
  const [log, setLog] = useState<LogState>(EMPTY_LOG);
  const buffer = useRef<LogEntry[]>([]);
  const frame = useRef(0);
  const flush = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    const add = buffer.current;
    buffer.current = [];
    if (add.length) setLog((l) => appendLog(l, add));
  }, []);
  const push = useCallback(
    (entries: LogEntry | LogEntry[], now = false) => {
      if (Array.isArray(entries)) buffer.current.push(...entries);
      else buffer.current.push(entries);
      if (now || buffer.current.length >= MAX_LOG) flush();
      else if (!frame.current) frame.current = requestAnimationFrame(flush);
    },
    [flush]
  );
  const clear = useCallback(() => {
    buffer.current = [];
    setLog(EMPTY_LOG);
  }, []);
  const skipped = useCallback((count: number) => push(logEntry({ kind: "info", text: "", marker: { key: "skipped", count } })), [push]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return { log, push, clear, skipped };
}

export interface MessageLogProps {
  log: LogState;
  /** Clears the log (no clear button without it). */
  onClear?: () => void;
  /** Shown while the log is empty. */
  emptyHint: React.ReactNode;
  /** Shown above the list (status, error card ...). */
  head?: React.ReactNode;
  /** File name (without extension) offered when exporting. */
  exportName?: string;
  /** Without the sent / received filter (streams that only receive). */
  receiveOnly?: boolean;
}

export const MessageLog: React.FC<MessageLogProps> = ({ log, onClear, emptyHint, head, exportName = "messages", receiveOnly }) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState<LogFilter>("all");
  const [name, setName] = useState("");
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  // Paused: the entries as they were when the user paused.
  const [frozen, setFrozen] = useState<LogEntry[] | null>(null);
  const [notice, setNotice] = useState("");
  const entries = frozen ?? log.entries;
  const waiting = frozen ? newerThan(log.entries, frozen) : 0;
  const names = useMemo(() => entryNames(entries), [entries]);
  const shown = useMemo(() => filterLog(entries, query, dir, name), [entries, query, dir, name]);
  const label = useCallback((k: LogKind) => t(`api.msg.kind.${k}`), [t]);
  const markerText = useMarkerText();
  useEffect(() => {
    if (name && !names.includes(name)) setName("");
  }, [name, names]);
  // Cleared (or a new connection started): nothing to hold on to.
  useEffect(() => {
    if (frozen && !log.entries.length) setFrozen(null);
  }, [frozen, log.entries.length]);
  useEffect(() => {
    if (!notice) return;
    const h = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(h);
  }, [notice]);
  const toggle = useCallback((id: number) => {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }, []);
  // Forget opened rows that were dropped or cleared (a paused list keeps its rows).
  useEffect(() => {
    setOpen((s) => {
      if (!s.size) return s;
      const ids = new Set(entries.map((e) => e.id));
      const n = new Set([...s].filter((id) => ids.has(id)));
      return n.size === s.size ? s : n;
    });
  }, [entries]);

  const copyAll = () => void backend.writeClipboard(logToText([...shown].reverse(), label, markerText));

  const exportFile = async () => {
    const path = await backend.pickSavePath(t("api.msg.log.exportTitle"), `${exportName}.jsonl`, [
      { name: t("api.msg.log.jsonl"), extensions: ["jsonl"] },
      { name: t("api.msg.log.text"), extensions: ["txt", "log"] },
    ]);
    if (!path) return;
    const oldestFirst = [...shown].reverse();
    const content = /\.(txt|log)$/i.test(path) ? logToText(oldestFirst, label, markerText) : logToJsonLines(oldestFirst);
    try {
      await backend.writeTextFile(path, `${content}\n`);
      setNotice(t("api.msg.log.exported"));
    } catch (e) {
      setNotice(t("api.msg.log.exportFailed", { error: String(e) }));
    }
  };

  const clear = () => {
    setFrozen(null);
    onClear?.();
  };

  return (
    <div className="api-msg-log">
      {head}
      <div className="api-msg-tools">
        <span className="api-msg-search">
          <Search size={12} />
          <input className="text-input" placeholder={t("api.msg.log.filter")} value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
        </span>
        {!receiveOnly && (
          <div className="api-seg">
            {(["all", "sent", "received"] as const).map((d) => (
              <button key={d} type="button" className={`btn-ghost btn-xs ${dir === d ? "active" : ""}`} onClick={() => setDir(d)}>
                {t(`api.msg.log.${d}`)}
              </button>
            ))}
          </div>
        )}
        {names.length > 1 && (
          <select className="text-input api-msg-names" value={name} title={name || t("api.msg.log.allNames")} onChange={(e) => setName(e.target.value)}>
            <option value="">{t("api.msg.log.allNames")}</option>
            {names.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        )}
        <span className="api-muted api-msg-counts" title={t("api.msg.log.countsHint")}>
          {!receiveOnly && (
            <>
              <ArrowUp size={11} /> {log.sent}{" "}
            </>
          )}
          <ArrowDown size={11} /> {log.received}
        </span>
        {notice && <span className="api-muted api-msg-notice">{notice}</span>}
        <span className="api-spacer" />
        <button
          type="button"
          className={`btn-ghost btn-xs ${frozen ? "active" : ""}`}
          title={frozen ? t("api.msg.log.resume") : `${t("api.msg.log.pause")} · ${t("api.msg.log.pauseHint")}`}
          onClick={() => setFrozen((f) => (f ? null : log.entries))}
        >
          {frozen ? <Play size={12} /> : <Pause size={12} />}
        </button>
        <button type="button" className="btn-ghost btn-xs" title={t("api.msg.log.copyAll")} disabled={!shown.length} onClick={copyAll}>
          <Copy size={12} />
        </button>
        <button type="button" className="btn-ghost btn-xs" title={t("api.msg.log.export")} disabled={!shown.length} onClick={() => void exportFile()}>
          <Download size={12} />
        </button>
        {onClear && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.msg.log.clear")} disabled={!log.entries.length && !log.dropped} onClick={clear}>
            <Trash2 size={12} />
          </button>
        )}
      </div>
      {frozen && (
        <div className="api-msg-paused">
          <Pause size={11} />
          <span>{t("api.msg.log.paused", { count: waiting })}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setFrozen(null)}>
            <Play size={11} /> {t("api.msg.log.resume")}
          </button>
        </div>
      )}
      <div className="api-msg-list">
        {!entries.length ? (
          <div className="api-empty-hint">{emptyHint}</div>
        ) : !shown.length ? (
          <div className="api-empty-hint">{t("api.msg.log.noMatch")}</div>
        ) : (
          shown.map((e) =>
            e.marker ? (
              <div key={e.id} className={`api-msg-marker api-msg-marker-${e.marker.key}`}>
                <span className="api-msg-time">{formatClock(e.at)}</span>
                <span>{markerText(e.marker)}</span>
              </div>
            ) : (
              <LogRow key={e.id} entry={e} open={open.has(e.id)} onToggle={toggle} label={label(e.kind)} />
            )
          )
        )}
        {log.dropped > 0 && <div className="api-muted api-msg-dropped">{t("api.msg.log.dropped", { count: log.dropped, max: MAX_LOG })}</div>}
      </div>
    </div>
  );
};

const KIND_CLASS: Record<LogKind, string> = {
  sent: "out",
  received: "in",
  ping: "ctl",
  pong: "ctl",
  open: "ok",
  closed: "end",
  error: "err",
  headers: "meta",
  trailers: "meta",
  info: "end",
};

const LogRow = memo(function LogRow({ entry: e, open, onToggle, label }: { entry: LogEntry; open: boolean; onToggle: (id: number) => void; label: string }) {
  const { t } = useTranslation();
  const direction = entryDirection(e);
  const icon = e.kind === "error" ? <AlertCircle size={12} /> : direction === "out" ? <ArrowUp size={12} /> : direction === "in" ? <ArrowDown size={12} /> : <Circle size={8} />;
  const preview = useMemo(() => {
    if (e.status) return `${e.status.code} ${e.status.name}${e.status.message ? ` · ${e.status.message}` : ""}`;
    if (e.kind === "headers") return e.pairs?.map(([k]) => k).join(", ") ?? "";
    if (e.format === "binary") return previewText(e.text, 120);
    return previewText(e.text);
  }, [e]);
  const expandable = Boolean(e.text || e.pairs?.length || e.status || e.json !== undefined);
  return (
    <div className={`api-msg-row api-msg-${KIND_CLASS[e.kind]} ${open ? "open" : ""}`}>
      <div className="api-msg-head" onClick={() => expandable && onToggle(e.id)}>
        <span className="api-msg-caret">{expandable ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
        <span className="api-msg-icon">{icon}</span>
        <span className="api-msg-time">{formatClock(e.at)}</span>
        <span className="api-msg-kind">{label}</span>
        {e.name && <span className={`api-badge api-msg-name ${e.name === "error" ? "api-badge-danger" : ""}`} title={e.name}>{e.name}</span>}
        {e.eventId !== undefined && e.eventId !== "" && <span className="api-muted api-msg-id">#{e.eventId}</span>}
        {e.format === "binary" && <span className="api-badge">{t("api.msg.type.binary")}</span>}
        <span className="api-msg-preview" title={preview.length > 80 ? preview.slice(0, 2000) : undefined}>
          {preview}
        </span>
        {e.size !== undefined && <span className="api-msg-size">{formatBytes(e.size)}</span>}
        <button
          type="button"
          className="btn-ghost btn-xs api-msg-copy"
          title={t("api.msg.log.copy")}
          onClick={(ev) => {
            ev.stopPropagation();
            void backend.writeClipboard(entryCopyText(e));
          }}
        >
          <Copy size={11} />
        </button>
      </div>
      {open && <EntryDetail entry={e} />}
    </div>
  );
});

type View = "pretty" | "raw" | "hex" | "text";

const EntryDetail: React.FC<{ entry: LogEntry }> = ({ entry: e }) => {
  const { t } = useTranslation();
  const binary = e.format === "binary";
  const bytes = useMemo(() => (binary ? base64ToBytes(e.text) : null), [binary, e.text]);
  const asText = useMemo(() => (bytes ? decodeUtf8(bytes) : null), [bytes]);
  const parsed = useMemo(() => {
    if (e.json !== undefined && e.kind !== "trailers") return { ok: true as const, value: e.json };
    if (e.status || e.kind === "headers") return { ok: false as const };
    return parseJsonText(binary ? (asText ?? "") : e.text);
  }, [e, binary, asText]);
  const views: View[] = binary ? (parsed.ok ? ["pretty", "hex", "text", "raw"] : asText !== null ? ["hex", "text", "raw"] : ["hex", "raw"]) : parsed.ok ? ["pretty", "raw"] : [];
  const [view, setView] = useState<View>(views[0] ?? "raw");

  if (e.status) {
    return (
      <div className="api-msg-detail">
        <div className="api-tl-grid">
          <span>{t("api.grpc.info.status")}</span>
          <span className="mono">
            {e.status.code} {e.status.name}
          </span>
          {e.status.message && (
            <>
              <span>{t("api.grpc.info.message")}</span>
              <span>{e.status.message}</span>
            </>
          )}
        </div>
        {e.status.details !== undefined && (
          <>
            <div className="api-tl-section">{t("api.grpc.info.details")}</div>
            <JsonView value={e.status.details} className="api-json-tree" />
          </>
        )}
        <div className="api-tl-section">{t("api.grpc.info.trailers")}</div>
        <PairList pairs={e.pairs} />
      </div>
    );
  }
  if (e.kind === "headers") {
    return (
      <div className="api-msg-detail">
        <PairList pairs={e.pairs} />
      </div>
    );
  }
  return (
    <div className="api-msg-detail">
      {views.length > 1 && (
        <div className="api-seg api-msg-views">
          {views.map((v) => (
            <button key={v} type="button" className={`btn-ghost btn-xs ${view === v ? "active" : ""}`} onClick={() => setView(v)}>
              {t(`api.msg.view.${v}`)}
            </button>
          ))}
        </div>
      )}
      {view === "pretty" && parsed.ok ? (
        <JsonTree value={parsed.value} openDepth={3} className="api-json-tree" />
      ) : view === "hex" && bytes ? (
        <pre className="api-hex">
          {hexRows(bytes.subarray(0, HEX_LIMIT)).map((r) => (
            <div key={r.offset}>
              <span className="api-hex-off">{r.offset}</span> {r.hex} <span className="api-hex-ascii">{r.ascii}</span>
            </div>
          ))}
          {bytes.length > HEX_LIMIT && <div className="api-muted">{t("api.resp.hexMore", { shown: formatBytes(HEX_LIMIT) })}</div>}
        </pre>
      ) : view === "text" && asText !== null ? (
        <pre className="api-raw">{asText.slice(0, TEXT_LIMIT)}</pre>
      ) : (
        <pre className="api-raw">{e.text.slice(0, TEXT_LIMIT)}</pre>
      )}
    </div>
  );
};
