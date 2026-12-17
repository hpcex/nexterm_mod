import React, { useEffect, useRef } from "react";
import { EditorState, Compartment, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, placeholder as cmPlaceholder, type DecorationSet } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, selectAll, toggleBlockComment, toggleComment } from "@codemirror/commands";
import { bracketMatching, indentOnInput, syntaxHighlighting, defaultHighlightStyle, HighlightStyle } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { javascript, javascriptLanguage } from "@codemirror/lang-javascript";
import { COLLECTION_METHODS, CURSOR_METHODS, DB_METHODS } from "../utils/mongoShell";
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { MSSQL, MariaSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql, type SQLDialect } from "@codemirror/lang-sql";
import { json } from "@codemirror/lang-json";
import { tags } from "@lezer/highlight";
import { changeCase, runText, type CaseMode, type Range, type RunMode } from "../utils/dbEditorRun";
import { backend } from "../services/backend";
import { sqlQuerySupport, type SqlQuery } from "./dbSqlQuery";

export type EditorLanguage = "mysql" | "mariadb" | "postgres" | "sqlite" | "sqlserver" | "clickhouse" | "sql" | "json" | "mongo";

const QUERY_OPERATORS = [
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$and", "$or", "$nor", "$not", "$exists", "$type", "$regex", "$options",
  "$elemMatch", "$size", "$all", "$expr", "$text", "$search", "$set", "$unset", "$inc", "$push", "$pull", "$addToSet", "$pop", "$rename",
  "$currentDate", "$min", "$max", "$mul", "$setOnInsert", "$match", "$group", "$project", "$sort", "$limit", "$skip", "$unwind", "$lookup",
  "$count", "$addFields", "$facet", "$bucket", "$sum", "$avg", "$first", "$last", "$push", "$dateToString", "$toString", "$toDate",
];

/** mongosh completion: collections and methods after `db.`, methods after a collection or a call, operators after `$`. */
function mongoCompletion(collections: string[]) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const op = ctx.matchBefore(/\$\w*/);
    if (op) return { from: op.from, options: [...new Set(QUERY_OPERATORS)].map((label) => ({ label, type: "keyword" })), validFor: /^\$\w*$/ };
    const word = ctx.matchBefore(/[\w$]*/);
    const from = word ? word.from : ctx.pos;
    const before = ctx.state.sliceDoc(Math.max(0, from - 200), from);
    if (/(^|[^\w$.])db\.$/.test(before)) {
      return {
        from,
        options: [...collections.map((label) => ({ label, type: "class" })), ...DB_METHODS.map((label) => ({ label, type: "method", apply: `${label}(` }))],
        validFor: /^[\w$]*$/,
      };
    }
    if (/db\.([\w$]+|getCollection\([^)]*\)|\[[^\]]*\])\.$/.test(before)) {
      return { from, options: COLLECTION_METHODS.map((label) => ({ label, type: "method", apply: `${label}(` })), validFor: /^[\w$]*$/ };
    }
    if (/\)\s*\.$/.test(before)) {
      return { from, options: CURSOR_METHODS.map((label) => ({ label, type: "method", apply: `${label}(` })), validFor: /^[\w$]*$/ };
    }
    if (word && word.from < word.to && /(^|[\s;])$/.test(before)) {
      return { from, options: ["db", "use", "show dbs", "show collections"].map((label) => ({ label, type: "keyword" })) };
    }
    return null;
  };
}

function dialect(lang: EditorLanguage): SQLDialect {
  switch (lang) {
    case "mysql":
    case "clickhouse":
      return MySQL;
    case "mariadb":
      return MariaSQL;
    case "postgres":
      return PostgreSQL;
    case "sqlite":
      return SQLite;
    case "sqlserver":
      return MSSQL;
    default:
      return StandardSQL;
  }
}

/** Colours from the app theme (CSS variables), so the editor follows light / dark themes. */
const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--term-blue, #4e8cff)", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--success, #3fa66b)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--term-magenta, #c678dd)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--fg-muted)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className], color: "var(--warning, #d19a66)" },
  { tag: tags.operator, color: "var(--fg-strong)" },
  { tag: tags.propertyName, color: "var(--fg-primary)" },
]);

const theme = EditorView.theme({
  // --db-editor-bg / --db-gutter-bg / --db-selection-bg are only set under a terminal background image (db.css).
  "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--db-editor-bg, var(--bg-canvas))", color: "var(--fg-primary)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--fg-strong)" },
  ".cm-gutters": { backgroundColor: "var(--db-gutter-bg, var(--bg-surface))", color: "var(--fg-muted)", borderRight: "1px solid var(--border-subtle)" },
  ".cm-activeLine": { backgroundColor: "var(--bg-hover)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--bg-hover)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--db-selection-bg, var(--bg-selected)) !important" },
  ".cm-tooltip": { backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-strong)", color: "var(--fg-primary)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "#fff" },
  ".cm-placeholder": { color: "var(--fg-muted)" },
  ".cm-panels": { backgroundColor: "var(--bg-panel)", color: "var(--fg-primary)" },
});

/** The statement running or failing, marked in the text. */
const setMarkEffect = StateEffect.define<{ from: number; to: number; error?: boolean } | null>();
const markField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setMarkEffect)) continue;
      const m = e.value;
      const len = tr.state.doc.length;
      next = m && m.from < m.to && m.to <= len
        ? Decoration.set([Decoration.mark({ class: m.error ? "cm-db-error" : "cm-db-running" }).range(m.from, m.to)])
        : Decoration.none;
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface SqlEditorHandle {
  view: EditorView | null;
}

interface DbSqlEditorProps {
  value: string;
  onChange: (text: string) => void;
  language: EditorLanguage;
  schema?: { collections?: string[] };
  query?: SqlQuery;
  placeholder?: string;
  /** Ctrl+Enter (statement), Ctrl+\ (line), Ctrl+Shift+\ (to cursor), F5 / Ctrl+Shift+Enter (all). */
  onRun?: (mode: RunMode) => void;
  /** Alt+Enter: the selection or the statement at the cursor, its results in new tabs. */
  onRunNewTab?: () => void;
  /** Ctrl+Shift+E. */
  onExplain?: () => void;
  onFormat?: () => void;
  /** Ctrl+O / Ctrl+S. */
  onOpenFile?: () => void;
  onSaveFile?: () => void;
  /** Right click; the cursor moves to the click unless it is inside the selection. Without it the native menu shows. */
  onContextMenu?: (e: MouseEvent, view: EditorView) => void;
  handle?: React.MutableRefObject<SqlEditorHandle>;
  readOnly?: boolean;
  /** UTF-16 range to mark (the statement running or failing). */
  mark?: { from: number; to: number; error?: boolean } | null;
  autoFocus?: boolean;
}

/** A CodeMirror 6 editor for SQL or JSON. */
export const DbSqlEditor: React.FC<DbSqlEditorProps> = ({
  value, onChange, language, schema, query, placeholder, onRun, onExplain, onFormat, onOpenFile, onSaveFile, onRunNewTab, onContextMenu, handle, readOnly, mark, autoFocus,
}) => {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const langSlot = useRef(new Compartment());
  const roSlot = useRef(new Compartment());
  const cb = useRef({ onChange, onRun, onRunNewTab, onExplain, onFormat, onOpenFile, onSaveFile, onContextMenu });
  cb.current = { onChange, onRun, onRunNewTab, onExplain, onFormat, onOpenFile, onSaveFile, onContextMenu };

  const langExtension = (): Extension =>
    language === "json"
      ? json()
      : language === "mongo"
        ? [javascript(), javascriptLanguage.data.of({ autocomplete: mongoCompletion(schema?.collections ?? []) })]
        : [sql({ dialect: dialect(language), upperCaseKeywords: true }), query ? sqlQuerySupport(dialect(language), query) : []];

  useEffect(() => {
    if (!host.current) return;
    const run = (mode: RunMode) => () => {
      if (!cb.current.onRun) return false;
      cb.current.onRun(mode);
      return true;
    };
    const call = (name: "onRunNewTab" | "onExplain" | "onFormat" | "onOpenFile" | "onSaveFile") => () => {
      const f = cb.current[name];
      if (!f) return false;
      f();
      return true;
    };
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        drawSelection(),
        highlightActiveLine(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        autocompletion({ activateOnTyping: true, maxRenderedOptions: 200 }),
        syntaxHighlighting(highlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([
          { key: "Mod-Enter", run: run("statement") },
          { key: "Alt-Enter", run: call("onRunNewTab"), preventDefault: true },
          { key: "Mod-\\", run: run("line"), preventDefault: true },
          { key: "Shift-Mod-\\", run: run("toCursor"), preventDefault: true },
          { key: "F5", run: run("all") },
          { key: "Shift-Mod-Enter", run: run("all") },
          { key: "Shift-Mod-e", run: call("onExplain"), preventDefault: true },
          { key: "Shift-Alt-f", run: call("onFormat") },
          { key: "Mod-o", run: call("onOpenFile"), preventDefault: true },
          { key: "Mod-s", run: call("onSaveFile"), preventDefault: true },
          { key: "Shift-Mod-u", run: (v) => setCase(v, "upper"), preventDefault: true },
          // Replaces CodeMirror's select-all-matches (Ctrl+D still adds the next match).
          { key: "Shift-Mod-l", run: (v) => setCase(v, "lower"), preventDefault: true },
          ...closeBracketsKeymap,
          ...completionKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        theme,
        markField,
        EditorView.lineWrapping,
        cmPlaceholder(placeholder ?? ""),
        langSlot.current.of(langExtension()),
        roSlot.current.of(EditorState.readOnly.of(Boolean(readOnly))),
        EditorView.domEventHandlers({
          contextmenu: (e, v) => {
            const f = cb.current.onContextMenu;
            if (!f) return false;
            e.preventDefault();
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
            const sel = v.state.selection.main;
            if (pos !== null && (sel.empty || pos < sel.from || pos > sel.to)) v.dispatch({ selection: { anchor: pos } });
            v.focus();
            f(e, v);
            return true;
          },
        }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) cb.current.onChange(u.state.doc.toString());
        }),
      ],
    });
    const v = new EditorView({ state, parent: host.current });
    view.current = v;
    if (handle) handle.current.view = v;
    if (autoFocus) v.focus();
    return () => {
      v.destroy();
      view.current = null;
      if (handle) handle.current.view = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Language or schema changed (tables loaded, database switched).
  useEffect(() => {
    view.current?.dispatch({ effects: langSlot.current.reconfigure(langExtension()) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, schema, query]);

  useEffect(() => {
    view.current?.dispatch({ effects: roSlot.current.reconfigure(EditorState.readOnly.of(Boolean(readOnly))) });
  }, [readOnly]);

  useEffect(() => {
    view.current?.dispatch({ effects: setMarkEffect.of(mark ?? null) });
  }, [mark?.from, mark?.to, mark?.error]);

  // Text replaced from outside (history, format, open file).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  // The editor is contenteditable: the app's shortcut handler leaves its keys alone.
  return <div ref={host} className="db-editor-cm" />;
};

/** The text a run command executes (`utils/dbEditorRun.runText`); `ranges` are the document's statements. */
export function textToRun(v: EditorView | null, ranges: Range[], mode: RunMode): { text: string; offset: number } {
  if (!v) return { text: "", offset: 0 };
  const sel = v.state.selection.main;
  return runText(v.state.doc.toString(), { from: sel.from, to: sel.to, head: sel.head }, ranges, mode);
}

/** Change the case of each selection, or of the word at an empty cursor. */
function setCase(v: EditorView, mode: CaseMode): boolean {
  if (v.state.readOnly) return false;
  const tr = v.state.changeByRange((r) => {
    const range = r.empty ? v.state.wordAt(r.head) ?? r : r;
    const text = v.state.sliceDoc(range.from, range.to);
    return { changes: { from: range.from, to: range.to, insert: changeCase(text, mode) }, range: r };
  });
  v.dispatch(v.state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  return true;
}

/** Editing commands for a custom context menu (the native one is replaced). */
export const editorCommands = {
  async cut(v: EditorView) {
    const sel = v.state.selection.main;
    if (sel.empty || v.state.readOnly) return;
    await backend.writeClipboard(v.state.sliceDoc(sel.from, sel.to));
    v.dispatch({ changes: { from: sel.from, to: sel.to }, userEvent: "delete.cut" });
    v.focus();
  },
  async copy(v: EditorView) {
    const sel = v.state.selection.main;
    if (!sel.empty) await backend.writeClipboard(v.state.sliceDoc(sel.from, sel.to));
    v.focus();
  },
  async paste(v: EditorView) {
    if (v.state.readOnly) return;
    const text = await backend.readClipboard();
    if (text) v.dispatch(v.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
    v.focus();
  },
  selectAll(v: EditorView) {
    selectAll(v);
    v.focus();
  },
  toggleComment(v: EditorView) {
    toggleComment(v);
    v.focus();
  },
  toggleBlockComment(v: EditorView) {
    toggleBlockComment(v);
    v.focus();
  },
  setCase(v: EditorView, mode: CaseMode) {
    setCase(v, mode);
    v.focus();
  },
  find(v: EditorView) {
    openSearchPanel(v);
  },
};
