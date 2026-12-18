// CodeMirror 6 for request bodies (JSON / XML / text), scripts (JavaScript) and docs, coloured
// like the API response viewer. Bodies also get `{{variable}}` highlighting, hover and completion.
// Part of the API pane's lazily loaded chunk.
import React, { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  hoverTooltip,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { tags } from "@lezer/highlight";
import { completeVars, lookupVar, type VarIndex } from "../../utils/apiVars";
import { VarCard } from "./VarInput";

export type CodeLanguage = "json" | "javascript" | "xml" | "text" | "markdown" | "graphql";

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--api-syntax-keyword)", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--api-syntax-string)" },
  { tag: tags.number, color: "var(--api-syntax-number)" },
  { tag: tags.bool, color: "var(--api-syntax-keyword)" },
  { tag: tags.null, color: "var(--api-syntax-null)" },
  { tag: tags.comment, color: "var(--api-syntax-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className], color: "var(--api-syntax-keyword)" },
  { tag: tags.propertyName, color: "var(--api-syntax-key)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--api-syntax-function)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "12.5px", backgroundColor: "var(--api-editor-bg, var(--bg-canvas))", color: "var(--fg-primary)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--fg-strong)" },
  ".cm-gutters": { backgroundColor: "var(--api-gutter-bg, var(--bg-surface))", color: "var(--fg-muted)", borderRight: "1px solid var(--border-subtle)" },
  ".cm-activeLine": { backgroundColor: "var(--bg-hover)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--bg-hover)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--api-selection-bg, var(--bg-selected)) !important" },
  ".cm-tooltip": { backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-strong)", color: "var(--fg-primary)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "#fff" },
  ".cm-placeholder": { color: "var(--fg-muted)" },
  ".cm-panels": { backgroundColor: "var(--bg-panel)", color: "var(--fg-primary)" },
});

/** Marks `{{name}}` by what the name resolves to (classes in api.css). */
function varHighlighter(index: VarIndex): Extension {
  const matcher = new MatchDecorator({
    regexp: /\{\{([^}]+)\}\}/g,
    decoration: (m) => Decoration.mark({ class: `api-var api-var-${lookupVar(index, m[1]).status}` }),
  });
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = matcher.createDeco(view);
      }
      update(u: ViewUpdate) {
        this.decorations = matcher.updateDeco(u, this.decorations);
      }
    },
    { decorations: (v) => v.decorations }
  );
}

function varCompletion(index: VarIndex) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\{\{[\w.$-]*/);
    if (!m) return null;
    const closed = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2) === "}}";
    return {
      from: m.from + 2,
      options: completeVars(index, m.text.slice(2), 200).map((o) => ({ label: o.name, detail: o.dynamic ? "$" : o.scope, type: "variable", apply: closed ? o.name : `${o.name}}}` })),
      validFor: /^[\w.$-]*$/,
    };
  };
}

function varHover(index: VarIndex): Extension {
  return hoverTooltip((view, pos) => {
    const line = view.state.doc.lineAt(pos);
    const re = /\{\{([^}]+)\}\}/g;
    for (let m = re.exec(line.text); m; m = re.exec(line.text)) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (pos < from || pos > to) continue;
      const name = m[1].trim();
      return {
        pos: from,
        end: to,
        above: false,
        create: () => {
          const dom = document.createElement("div");
          const root = createRoot(dom);
          root.render(<VarCard name={name} info={lookupVar(index, name)} />);
          return { dom, destroy: () => setTimeout(() => root.unmount()) };
        },
      };
    }
    return null;
  });
}

function languageOf(lang: CodeLanguage): Extension {
  if (lang === "json") return json();
  if (lang === "javascript") return javascript();
  return [];
}

export interface CodeEditorProps {
  value: string;
  onChange?: (text: string) => void;
  language: CodeLanguage;
  readOnly?: boolean;
  placeholder?: string;
  /** Variables for `{{name}}` highlighting / completion (bodies); none for scripts. */
  vars?: VarIndex;
  lineNumbers?: boolean;
  /** Wrap long lines (default on). */
  wrap?: boolean;
  className?: string;
  /** More extensions (a language from a lazily loaded chunk, e.g. GraphQL); reconfigured on change. */
  extensions?: Extension;
  /**
   * How the `{{var}}` completion is registered when the language brings its own completion
   * (as language data, so both apply); by default it replaces the language's completion.
   */
  varCompletionVia?: (source: CompletionSource) => Extension;
  /** Another completion next to `{{var}}` (e.g. fields of a gRPC message from its schema). */
  completion?: CompletionSource;
}

export const CodeEditor: React.FC<CodeEditorProps> = ({ value, onChange, language, readOnly, placeholder, vars, lineNumbers: numbers = true, wrap = true, className, extensions, varCompletionVia, completion }) => {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const langSlot = useRef(new Compartment());
  const roSlot = useRef(new Compartment());
  const varSlot = useRef(new Compartment());
  const extSlot = useRef(new Compartment());
  const cb = useRef(onChange);
  cb.current = onChange;

  const varExtensions = (): Extension => {
    const own = completion ? [completion] : [];
    if (!vars) return own.length ? autocompletion({ override: own, activateOnTyping: true }) : autocompletion();
    const marks = [varHighlighter(vars), varHover(vars)];
    if (varCompletionVia) return [...marks, varCompletionVia(varCompletion(vars)), autocompletion({ activateOnTyping: true })];
    return [...marks, autocompletion({ override: [varCompletion(vars), ...own], activateOnTyping: true })];
  };

  useEffect(() => {
    if (!host.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        numbers ? [lineNumbers(), foldGutter()] : [],
        history(),
        drawSelection(),
        highlightActiveLine(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        syntaxHighlighting(highlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
        theme,
        wrap ? EditorView.lineWrapping : [],
        cmPlaceholder(placeholder ?? ""),
        langSlot.current.of(languageOf(language)),
        roSlot.current.of(EditorState.readOnly.of(Boolean(readOnly))),
        varSlot.current.of(varExtensions()),
        extSlot.current.of(extensions ?? []),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) cb.current?.(u.state.doc.toString());
        }),
      ],
    });
    const v = new EditorView({ state, parent: host.current });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: langSlot.current.reconfigure(languageOf(language)) });
  }, [language]);

  useEffect(() => {
    view.current?.dispatch({ effects: roSlot.current.reconfigure(EditorState.readOnly.of(Boolean(readOnly))) });
  }, [readOnly]);

  useEffect(() => {
    view.current?.dispatch({ effects: varSlot.current.reconfigure(varExtensions()) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vars, completion]);

  useEffect(() => {
    view.current?.dispatch({ effects: extSlot.current.reconfigure(extensions ?? []) });
  }, [extensions]);

  // Text replaced from outside (format, reload, another variant).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={host} className={`api-code ${className ?? ""}`} />;
};
