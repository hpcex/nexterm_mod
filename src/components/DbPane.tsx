import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Boxes, ChevronDown, ChevronRight, Copy, Database, FileCode2, KeyRound, Loader2, Plus, Route, RotateCw, Table2, Terminal, X } from "lucide-react";
import { db } from "../services/db";
import { setDbPaneDirty } from "../services/dbPanes";
import type { DbInfo, TableRef } from "../types/db";
import type { TerminalLeafNode } from "../types/domain";
import { dbConfigOf, dbEngineLabel, dbTargetSummary } from "../utils/dbSession";
import { confirmAsk } from "../utils/confirm";
import { DbObjectTree } from "./DbObjectTree";
import { DbObjectsTab } from "./DbObjectsTab";
import { DbEditorTab } from "./DbEditorTab";
import { DbTableTab } from "./DbTableTab";
import { DbRedisBrowser } from "./DbRedisBrowser";
import { DbMongoTab } from "./DbMongoTab";
import { GRID_FIND_EVENT } from "./DbResultGrid";
import { DbMongoShell } from "./DbMongoShell";
import { DbMongoImportDialog } from "./DbMongoImport";
import { DbExportDialog, DbImportDialog } from "./DbDialogs";
import type { PaneApi, PaneExtras, ReconnectCredentials } from "./TerminalPane";
import type { MenuItem } from "./ContextMenu";
import { DbEngineIcon } from "./DbEngineIcon";
import { AiControlBanner } from "./AiControlBanner";
import { backend } from "../services/backend";
import { connReason, tidyConnError, topologyAddresses } from "../utils/dbConnError";
import "../styles/db.css";
import { viaRouteText } from "../utils/apiRoute";

interface DbPaneProps {
  leaf: TerminalLeafNode;
  visible: boolean;
  isActive: boolean;
  extras: PaneExtras;
  onActivate: (paneId: string) => void;
  onReconnectPane: (paneId: string, creds?: ReconnectCredentials) => void;
}

type TabKind = "editor" | "table" | "mongo" | "shell" | "objects";

interface DbTab {
  id: string;
  kind: TabKind;
  title: string;
  table?: TableRef;
  view?: "data" | "structure";
  database: string;
  schema: string;
  sql: string;
}

const noop = () => {};
let seq = 0;
const newId = () => `t${Date.now().toString(36)}${(seq++).toString(36)}`;

const DRAFT_KEY = "nexterm.db.drafts";
function loadDraft(sessionId: string): string {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "{}")[sessionId] ?? "";
  } catch {
    return "";
  }
}
function saveDraft(sessionId: string, sql: string): void {
  try {
    const all = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "{}");
    if (sql.trim()) all[sessionId] = sql.slice(0, 200_000);
    else delete all[sessionId];
    localStorage.setItem(DRAFT_KEY, JSON.stringify(all));
  } catch {
    /* drafts are a convenience */
  }
}

/**
 * A database session: object tree on the left, tabs (SQL editors, tables, collections) on
 * the right; Redis gets its key browser instead. The backend keeps the connections
 * (`src-tauri/src/db/`); this pane only asks for what it shows.
 */
export const DbPane: React.FC<DbPaneProps> = ({ leaf, visible, isActive, extras, onActivate, onReconnectPane }) => {
  const { t } = useTranslation();
  const paneId = leaf.paneId;
  const session = leaf.session;
  const cfg = dbConfigOf(session);
  const [info, setInfo] = useState<DbInfo | null>(null);
  const [databases, setDatabases] = useState<string[]>([]);
  const [tabs, setTabs] = useState<DbTab[]>([]);
  const [active, setActive] = useState("");
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [treeWidth, setTreeWidth] = useState(260);
  const [schemaVersion, setSchemaVersion] = useState(0);
  const schemaChanged = useCallback(() => setSchemaVersion((v) => v + 1), []);
  // The AI (MCP db_query) created or changed something.
  useEffect(() => {
    const un = db.onSchemaChanged((id) => id === paneId && schemaChanged());
    return () => void un.then((f) => f());
  }, [paneId, schemaChanged]);
  const [exporting, setExporting] = useState<TableRef | null>(null);
  const [importing, setImporting] = useState<{ table: TableRef; columns: string[] } | null>(null);
  const [mongoExport, setMongoExport] = useState<TableRef | null>(null);
  const [mongoImport, setMongoImport] = useState<TableRef | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // ---- login: asked when the server refused it.
  const [authOpen, setAuthOpen] = useState(false);
  const [userInput, setUserInput] = useState(session.username);
  const [passwordInput, setPasswordInput] = useState("");
  const [remember, setRemember] = useState(true);

  // ---- connect (again on every reconnect)
  useEffect(() => {
    if (authOpen) return;
    let alive = true;
    setInfo(null);
    void db
      .connect(paneId, session)
      .then(async (i) => {
        if (!alive) return;
        setInfo(i);
        if (i.engine !== "redis") {
          const dbs = await db.tree(paneId, []).catch(() => []);
          if (alive) setDatabases(dbs.map((d) => d.name));
        }
      })
      // The pane shows failures from `terminal-state`; a superseded attempt is not one.
      .catch((e) => alive && console.warn("db connect failed", e));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, leaf.reconnectCount, authOpen]);

  // No saved password and the connection failed: ask for the login (once per attempt).
  const askedFor = useRef(-1);
  useEffect(() => {
    if (leaf.status !== "error" || cfg.engine === "sqlite" || askedFor.current === leaf.reconnectCount) return;
    if (session.password || session.credentialId) return;
    askedFor.current = leaf.reconnectCount;
    setUserInput(session.username);
    setAuthOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaf.status, leaf.reconnectCount]);

  // A first query tab once connected (SQL editor, or the MongoDB shell), with the last draft.
  useEffect(() => {
    if (!info || tabs.length || info.engine === "redis") return;
    const id = newId();
    const kind = info.engine === "mongodb" ? "shell" : "editor";
    setTabs([{ id, kind, title: "", database: info.database, schema: "", sql: loadDraft(session.id) }]);
    setActive(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  // Closing the app tab: the backend drops every connection; also tell the app what would be lost.
  const anyDirty = Object.values(dirty).some(Boolean);
  useEffect(() => {
    setDbPaneDirty(paneId, anyDirty ? "edits" : null);
    return () => setDbPaneDirty(paneId, null);
  }, [paneId, anyDirty]);

  const openTab = useCallback((tab: Omit<DbTab, "id">, reuse?: (t: DbTab) => boolean) => {
    setTabs((list) => {
      const found = reuse ? list.find(reuse) : undefined;
      if (found) {
        setActive(found.id);
        return tab.view && found.view !== tab.view ? list.map((x) => (x.id === found.id ? { ...x, view: tab.view } : x)) : list;
      }
      const id = newId();
      setActive(id);
      return [...list, { ...tab, id }];
    });
  }, []);

  /** Selecting a database or schema in the tree opens its overview tab (one per database / schema). */
  const openObjects = useCallback(
    (database: string, schema: string) => {
      const title = schema ? `${database}.${schema}` : database;
      openTab({ kind: "objects", title, database, schema, sql: "" }, (x) => x.kind === "objects" && x.database === database && x.schema === schema);
    },
    [openTab]
  );

  const openObject = useCallback(
    (table: TableRef, view: "data" | "structure" = "data") => {
      const same = (x: DbTab) => Boolean(x.table && x.table.database === table.database && x.table.schema === table.schema && x.table.name === table.name);
      if (info?.engine === "mongodb") {
        openTab({ kind: "mongo", title: table.name, table, view, database: table.database, schema: "", sql: "" }, same);
      } else {
        openTab({ kind: "table", title: table.name, table, view, database: table.database, schema: table.schema, sql: "" }, same);
      }
    },
    [info, openTab]
  );

  const newQuery = useCallback(
    (database: string, schema: string, sql = "") => {
      if (info?.engine === "mongodb") {
        openTab({ kind: "shell", title: "", database: database || info.database, schema: "", sql });
        return;
      }
      openTab({ kind: "editor", title: "", database: database || info?.database || "", schema, sql });
    },
    [info, openTab]
  );

  const closeTab = async (id: string) => {
    const tab = tabs.find((x) => x.id === id);
    if (!tab) return;
    if (dirty[id] && !(await confirmAsk(t(tab.kind === "editor" ? "db.confirm.closeTx" : "db.confirm.closeEdits")))) return;
    if (tab.kind === "editor") db.tabClose(paneId, id);
    setTabs((list) => {
      const i = list.findIndex((x) => x.id === id);
      const next = list.filter((x) => x.id !== id);
      if (active === id) setActive(next[Math.min(i, next.length - 1)]?.id ?? "");
      return next;
    });
    setDirty((d) => {
      const { [id]: _, ...rest } = d;
      void _;
      return rest;
    });
  };

  const setTabDirty = useCallback((id: string, v: boolean) => setDirty((d) => (d[id] === v ? d : { ...d, [id]: v })), []);
  const dirtySetters = useRef(new Map<string, (v: boolean) => void>());
  const dirtyFor = (id: string) => {
    let f = dirtySetters.current.get(id);
    if (!f) {
      f = (v: boolean) => setTabDirty(id, v);
      dirtySetters.current.set(id, f);
    }
    return f;
  };
  const sqlSetters = useRef(new Map<string, (sql: string) => void>());
  const sqlFor = (id: string, first: boolean) => {
    let f = sqlSetters.current.get(id);
    if (!f) {
      f = (sql: string) => {
        if (first) saveDraft(session.id, sql);
      };
      sqlSetters.current.set(id, f);
    }
    return f;
  };
  const titleSetters = useRef(new Map<string, (title: string) => void>());
  const titleFor = (id: string) => {
    let f = titleSetters.current.get(id);
    if (!f) {
      f = (title: string) => setTabs((list) => list.map((x) => (x.id === id && x.title !== title ? { ...x, title } : x)));
      titleSetters.current.set(id, f);
    }
    return f;
  };

  const tableMenu = (table: TableRef): MenuItem[] => {
    if (!info) return [];
    if (info.engine === "mongodb") {
      const items: MenuItem[] = [{ label: t("db.export.title"), onClick: () => setMongoExport(table) }];
      if (!info.readOnly && table.kind === "collection") items.push({ label: t("db.mongo.import.menu"), onClick: () => setMongoImport(table) });
      return items;
    }
    const items: MenuItem[] = [{ label: t("db.export.title"), onClick: () => setExporting(table) }];
    if (info.editable && table.kind !== "view") {
      items.push({
        label: t("db.import.title"),
        onClick: () =>
          void db.tableInfo(paneId, table).then(
            (m) => setImporting({ table, columns: m.columns.map((c) => c.name) }),
            (e) => extras.onToast(String(e))
          ),
      });
    }
    return items;
  };

  /** Opens the search bar of the grid the user is looking at; false when no grid is shown. */
  const openGridFind = (): boolean => {
    const root = containerRef.current;
    if (!root) return false;
    const boxes = Array.from(root.querySelectorAll<HTMLElement>(".db-grid-box")).filter((el) => el.offsetParent !== null);
    const active = document.activeElement;
    const target = boxes.find((el) => active && el.contains(active)) ?? boxes[0];
    if (!target) return false;
    target.dispatchEvent(new CustomEvent(GRID_FIND_EVENT));
    return true;
  };

  // App-level pane commands.
  useEffect(() => {
    const api: PaneApi = {
      copy: () => document.execCommand("copy"),
      paste: noop,
      selectAll: noop,
      clear: noop,
      find: () => void openGridFind(),
      focus: () => containerRef.current?.focus(),
      toggleTimestamps: noop,
      reset: noop,
      clearScrollback: noop,
      saveToFile: noop,
      pasteText: noop,
      foldAll: noop,
      unfoldAll: noop,
      sendText: noop,
      onekey: noop,
    };
    extras.registerTerminal(paneId, api);
    return () => extras.registerTerminal(paneId, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId]);

  // Tree / tabs splitter.
  const dragging = useRef(false);
  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragging.current || !containerRef.current) return;
      const r = containerRef.current.getBoundingClientRect();
      setTreeWidth(Math.min(600, Math.max(160, e.clientX - r.left)));
    };
    const up = () => (dragging.current = false);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const failed = leaf.status === "disconnected" || leaf.status === "error";
  const connecting = leaf.status === "connecting" || (!info && !failed);
  const firstEditor = tabs.find((x) => x.kind === "editor" || x.kind === "shell")?.id;
  const tabIcon = (k: TabKind) =>
    k === "editor" ? <FileCode2 size={12} /> : k === "mongo" ? <Boxes size={12} /> : k === "shell" ? <Terminal size={12} /> : k === "objects" ? <Database size={12} /> : <Table2 size={12} />;
  const title = useMemo(() => dbTargetSummary(session), [session]);
  const aiControl = extras.aiControls[paneId];

  const submitAuth = (e: React.FormEvent) => {
    e.preventDefault();
    setAuthOpen(false);
    const password = passwordInput;
    setPasswordInput("");
    onReconnectPane(paneId, { username: userInput.trim(), password, remember });
  };

  return (
    <div
      ref={containerRef}
      className={`db-pane ${aiControl?.mode === "active" ? "pane-ai-held" : ""}`}
      tabIndex={-1}
      onMouseDown={() => onActivate(paneId)}
      onKeyDown={(e) => {
        // Ctrl+F: the grid's own search, not WebView2's find bar (which can't see the virtualized rows).
        // The SQL editor (CodeMirror) handles it before it gets here.
        if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
        e.preventDefault();
        openGridFind();
      }}
      data-active={isActive || undefined}
      style={{ display: visible ? "flex" : "none" }}
    >
      {aiControl && <AiControlBanner control={aiControl} onControl={(mode) => extras.onAiControl(leaf, mode)} />}
      <div className="db-pane-body">
        {info && info.engine === "redis" ? (
          <DbRedisBrowser paneId={paneId} info={info} visible={visible} onToast={extras.onToast} />
        ) : info ? (
          <>
            <div className="db-side" style={{ width: treeWidth }}>
              <div className="db-side-head" title={info.route ? `${title}\n${t("via.route", { route: viaRouteText(t, info.route) })}` : title}>
                <DbEngineIcon db={cfg} size={14} />
                <span className="db-side-title">{dbEngineLabel(cfg)}</span>
                <span className="db-side-version">{info.version}</span>
                {info.readOnly && <span className="db-ro-badge">{t("db.readOnly")}</span>}
                {info.route && (
                  <span className="via-route-mark" aria-label={t("via.route", { route: viaRouteText(t, info.route) })}>
                    <Route size={12} />
                  </span>
                )}
              </div>
              <DbObjectTree paneId={paneId} info={info} onOpen={openObject} onNewQuery={newQuery} onSelectGroup={openObjects} tableMenu={tableMenu} onError={extras.onToast} refreshKey={leaf.reconnectCount} reloadKey={schemaVersion} />
            </div>
            <div className="db-vsplit" onMouseDown={() => (dragging.current = true)} />
            <div className="db-main">
              <div className="db-tabs">
                {tabs.map((tab) => (
                  <div
                    key={tab.id}
                    className={`db-tab ${tab.id === active ? "active" : ""}`}
                    onClick={() => setActive(tab.id)}
                    onAuxClick={(e) => e.button === 1 && void closeTab(tab.id)}
                    title={tab.table ? `${tab.table.database}${tab.table.schema ? `.${tab.table.schema}` : ""}.${tab.table.name}` : tab.title}
                  >
                    {tabIcon(tab.kind)}
                    <span className="db-tab-title">{tab.kind === "editor" || tab.kind === "shell" ? `${t("db.query")}${tab.title ? ` · ${tab.title}` : ""}` : tab.title}</span>
                    {dirty[tab.id] && <span className="db-tab-dirty">●</span>}
                    <button type="button" className="db-tab-close" onClick={(e) => (e.stopPropagation(), void closeTab(tab.id))}>
                      <X size={11} />
                    </button>
                  </div>
                ))}
                <button type="button" className="btn-ghost btn-xs db-tab-new" title={t("db.newQuery")} onClick={() => newQuery(info.database, "")}>
                  <Plus size={13} />
                </button>
              </div>
              <div className="db-tab-body">
                {tabs.length === 0 && (
                  <div className="db-placeholder">
                    <Database size={28} />
                    <span>{info.engine === "mongodb" ? t("db.mongo.pick") : t("db.pickTable")}</span>
                  </div>
                )}
                {tabs.map((tab) => {
                  const shown = tab.id === active;
                  switch (tab.kind) {
                    case "editor":
                      return (
                        <DbEditorTab
                          key={tab.id}
                          paneId={paneId}
                          tabId={tab.id}
                          sessionId={session.id}
                          info={info}
                          databases={databases}
                          initialDatabase={tab.database}
                          initialSchema={tab.schema}
                          initialSql={tab.sql}
                          visible={shown}
                          onToast={extras.onToast}
                          onDirty={dirtyFor(tab.id)}
                          onSqlChange={sqlFor(tab.id, tab.id === firstEditor)}
                          onTitle={titleFor(tab.id)}
                          onSchemaChange={schemaChanged}
                          reloadKey={schemaVersion}
                          onOpenTable={openObject}
                        />
                      );
                    case "table":
                      return (
                        <DbTableTab
                          key={tab.id}
                          paneId={paneId}
                          info={info}
                          table={tab.table!}
                          initialView={tab.view ?? "data"}
                          visible={shown}
                          onToast={extras.onToast}
                          onDirty={dirtyFor(tab.id)}
                          onQuery={(sql) => newQuery(tab.table!.database, tab.table!.schema, sql)}
                          layoutBase={session.id}
                        />
                      );
                    case "mongo":
                      return (
                        <DbMongoTab
                          key={tab.id}
                          paneId={paneId}
                          info={info}
                          collection={tab.table!}
                          initialView={tab.view}
                          visible={shown}
                          onToast={extras.onToast}
                          onQuery={(text: string) => newQuery(tab.table!.database, "", text)}
                          onDirty={dirtyFor(tab.id)}
                          layoutBase={session.id}
                        />
                      );
                    case "objects":
                      return (
                        <DbObjectsTab
                          key={tab.id}
                          paneId={paneId}
                          database={tab.database}
                          schema={tab.schema}
                          reloadKey={schemaVersion}
                          visible={shown}
                          mongo={info.engine === "mongodb"}
                          onOpen={openObject}
                          onNewQuery={newQuery}
                          tableMenu={tableMenu}
                          onError={extras.onToast}
                        />
                      );
                    case "shell":
                      return (
                        <DbMongoShell
                          key={tab.id}
                          paneId={paneId}
                          tabId={tab.id}
                          sessionId={session.id}
                          info={info}
                          databases={databases}
                          initialDatabase={tab.database}
                          initialText={tab.sql}
                          visible={shown}
                          onToast={extras.onToast}
                          onTextChange={sqlFor(tab.id, tab.id === firstEditor)}
                          onTitle={titleFor(tab.id)}
                          onSchemaChange={schemaChanged}
                        />
                      );
                  }
                })}
              </div>
            </div>
          </>
        ) : (
          <div className="db-connecting">
            {connecting ? (
              <div className="db-conn-wait">
                <DbEngineIcon db={cfg} size={30} />
                <span>
                  <Loader2 size={13} className="spin" /> {t("db.connecting", { target: title })}
                </span>
              </div>
            ) : failed && !authOpen ? (
              <DbConnectError
                name={session.label || title}
                target={title}
                engine={<DbEngineIcon db={cfg} size={30} />}
                message={leaf.statusMessage ?? ""}
                ended={leaf.status === "disconnected"}
                onReconnect={() => onReconnectPane(paneId)}
                onLogin={
                  cfg.engine !== "sqlite"
                    ? () => {
                        setUserInput(session.username);
                        setAuthOpen(true);
                      }
                    : undefined
                }
              />
            ) : null}
          </div>
        )}
      </div>

      {authOpen && (
        <div className="pane-auth-overlay" onMouseDown={(e) => e.stopPropagation()}>
          <form className="pane-auth-card" onSubmit={submitAuth}>
            <div className="pane-auth-header">
              <KeyRound size={16} />
              <span>
                {t("db.authTitle")} — {title}
              </span>
            </div>
            <input type="text" className="text-input" autoFocus={!userInput.trim()} placeholder={t("db.user")} value={userInput} onChange={(e) => setUserInput(e.target.value)} />
            <input
              type="password"
              className="text-input"
              autoFocus={Boolean(userInput.trim())}
              placeholder={t("db.password")}
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
            />
            <div className="pane-auth-footer">
              <label className="checkbox-row">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                <span>{t("pane.rememberPwd")}</span>
              </label>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setAuthOpen(false)}>
                {t("db.cancel")}
              </button>
              <button type="submit" className="btn-primary btn-sm">
                {t("pane.connectNow")}
              </button>
            </div>
          </form>
        </div>
      )}

      {failed && !authOpen && info && (
        <div className="db-conn-strip" title={leaf.statusMessage ? tidyConnError(leaf.statusMessage) : undefined}>
          <AlertTriangle size={14} />
          <span className="db-conn-strip-text">
            {leaf.status === "error" ? t("pane.connFailed") : t("pane.sessionEnded")}
            {leaf.statusMessage ? ` · ${t(`db.connErr.${connReason(leaf.statusMessage)}`)}` : ""}
          </span>
          <div className="banner-actions">
            {cfg.engine !== "sqlite" && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => {
                  setUserInput(session.username);
                  setAuthOpen(true);
                }}
              >
                {t("desktop.enterCredentials")}
              </button>
            )}
            <button type="button" className="btn-primary btn-xs" onClick={() => onReconnectPane(paneId)}>
              <RotateCw size={12} /> {t("pane.reconnect")}
            </button>
          </div>
        </div>
      )}

      {exporting && (
        <DbExportDialog
          paneId={paneId}
          name={exporting.name}
          source={{ kind: "table", request: { table: exporting, filter: "", order: [], offset: 0, limit: 0, rowid: false }, key: [] }}
          onClose={() => setExporting(null)}
          onDone={extras.onToast}
        />
      )}
      {mongoExport && (
        <DbExportDialog
          paneId={paneId}
          name={mongoExport.name}
          source={{ kind: "mongo", request: { database: mongoExport.database, collection: mongoExport.name, filter: "", sort: "", projection: "", skip: 0, limit: 0 } }}
          onClose={() => setMongoExport(null)}
          onDone={extras.onToast}
        />
      )}
      {mongoImport && (
        <DbMongoImportDialog
          paneId={paneId}
          database={mongoImport.database}
          collection={mongoImport.name}
          onClose={() => setMongoImport(null)}
          onDone={(msg) => (extras.onToast(msg), schemaChanged())}
        />
      )}
      {importing && <DbImportDialog paneId={paneId} table={importing.table} columns={importing.columns} onClose={() => setImporting(null)} onDone={extras.onToast} />}
    </div>
  );
};

/** Why a session could not connect: the likely reason in words, what to check, the driver's text on demand. */
const DbConnectError: React.FC<{
  name: string;
  target: string;
  engine: React.ReactNode;
  message: string;
  ended: boolean;
  onReconnect: () => void;
  onLogin?: () => void;
}> = ({ name, target, engine, message, ended, onReconnect, onLogin }) => {
  const { t } = useTranslation();
  const [details, setDetails] = useState(false);
  const text = tidyConnError(message);
  const reason = ended && !message ? "ended" : connReason(message);
  const where = topologyAddresses(message).join(", ") || target;
  return (
    <div className="db-conn-card" role="alert">
      <div className="db-conn-card-head">
        <span className="db-conn-card-logo">
          {engine}
          <span className="db-conn-card-x">
            <X size={10} strokeWidth={3} />
          </span>
        </span>
        <div className="db-conn-card-titles">
          <strong>{t("db.connErr.title", { name })}</strong>
          <span className="db-conn-card-target">{target}</span>
        </div>
      </div>
      <div className="db-conn-card-reason">
        <AlertTriangle size={15} />
        <div>
          <strong>{t(`db.connErr.${reason}`)}</strong>
          <p>{t(`db.connErr.hint.${reason}`, { target: where })}</p>
        </div>
      </div>
      {text && (
        <div className="db-conn-card-details">
          <button type="button" className="db-conn-card-toggle" onClick={() => setDetails((v) => !v)}>
            {details ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {t("db.connErr.details")}
          </button>
          {details && (
            <div className="db-conn-card-raw">
              <pre>{text}</pre>
              <button type="button" className="btn-ghost btn-xs" title={t("db.connErr.copy")} onClick={() => void backend.writeClipboard(text)}>
                <Copy size={12} />
              </button>
            </div>
          )}
        </div>
      )}
      <div className="db-conn-card-actions">
        {onLogin && (
          <button type="button" className="btn-ghost btn-sm" onClick={onLogin}>
            <KeyRound size={13} /> {t("desktop.enterCredentials")}
          </button>
        )}
        <button type="button" className="btn-primary btn-sm" onClick={onReconnect} autoFocus>
          <RotateCw size={13} /> {t("pane.reconnect")}
        </button>
      </div>
    </div>
  );
};

/** A rendering error in a database pane stays in the pane (the rest of the window keeps working). */
export class DbPaneBoundary extends React.Component<{ children: React.ReactNode; onRetry: () => void; retryLabel: string; title: string }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e) };
  }
  componentDidCatch(e: unknown) {
    console.error("database pane crashed", e);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="db-crashed">
        <strong>{this.props.title}</strong>
        <pre>{this.state.error}</pre>
        <button
          type="button"
          className="btn-primary btn-xs"
          onClick={() => {
            this.setState({ error: null });
            this.props.onRetry();
          }}
        >
          {this.props.retryLabel}
        </button>
      </div>
    );
  }
}
