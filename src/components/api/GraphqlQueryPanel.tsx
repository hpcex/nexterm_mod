// The Query sub-tab of a GraphQL request: the query (CodeMirror with cm6-graphql: schema-based
// completion, validation, Ctrl+click into the docs), the operation picker when the document has
// several, formatting, and the variables (JSON with comments and `{{vars}}`). Loaded lazily with
// the `graphql` library.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { graphql as graphqlExtension, graphqlLanguage } from "cm6-graphql";
import type { GraphQLSchema } from "graphql";
import type { CompletionSource } from "@codemirror/autocomplete";
import { hoverTooltip } from "@codemirror/view";
import { Wand2 } from "lucide-react";
import { hoverText, operationsOf, prettifyQuery, type GqlOperation } from "../../utils/apiGraphql";
import type { VarIndex } from "../../utils/apiVars";
import { CodeEditor } from "./CodeEditor";
import { useSplitter } from "./HttpEditor";

export interface GraphqlQueryPanelProps {
  query: string;
  variables: string;
  onQuery: (text: string) => void;
  onVariables: (text: string) => void;
  readOnly: boolean;
  vars: VarIndex;
  schema: GraphQLSchema | null;
  /** Selected operation ("" for the first / only one). */
  operation: string;
  onOperation: (name: string) => void;
  /** The document's operations (null: it does not parse). */
  onOperations: (ops: GqlOperation[] | null) => void;
  onShowInDocs: (type?: string, field?: string) => void;
  toast: (m: string) => void;
}

const varsAsLanguageData = (source: CompletionSource) => graphqlLanguage.data.of({ autocomplete: source });

/** Hovering a field, argument, type or enum value shows its type and description from the schema. */
const schemaHover = (schema: GraphQLSchema) =>
  hoverTooltip((view, pos) => {
    const info = hoverText(schema, view.state.doc.toString(), pos);
    if (!info) return null;
    const word = view.state.wordAt(pos);
    return {
      pos: word?.from ?? pos,
      end: word?.to ?? pos,
      above: true,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "api-gql-hover";
        const title = document.createElement("div");
        title.className = "api-gql-hover-title";
        title.textContent = info.title;
        dom.appendChild(title);
        if (info.description) {
          const d = document.createElement("div");
          d.className = "api-gql-hover-desc";
          d.textContent = info.description;
          dom.appendChild(d);
        }
        return { dom };
      },
    };
  });

const GraphqlQueryPanel: React.FC<GraphqlQueryPanelProps> = ({ query, variables, onQuery, onVariables, readOnly, vars, schema, operation, onOperation, onOperations, onShowInDocs, toast }) => {
  const { t } = useTranslation();
  const [split, setSplit] = useState(0.68);
  const box = useRef<HTMLDivElement>(null);
  const startDrag = useSplitter(box, false, setSplit);
  const ops = useMemo(() => operationsOf(query), [query]);
  const showDocs = useRef(onShowInDocs);
  showDocs.current = onShowInDocs;

  const opsKey = ops === null ? "null" : JSON.stringify(ops);
  useEffect(() => {
    onOperations(ops);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opsKey]);

  const extensions = useMemo(
    () => [
      ...graphqlExtension(schema ?? undefined, {
        onShowInDocs: (field, type, parentType) => (field && parentType ? showDocs.current(parentType, field) : showDocs.current(type?.replace(/[[\]!]/g, ""))),
      }),
      ...(schema ? [schemaHover(schema)] : []),
    ],
    [schema]
  );

  const prettify = () => {
    const r = prettifyQuery(query);
    if (r.ok) onQuery(r.text);
    else toast(r.reason === "comments" ? t("api.gql.prettifyComments") : `${t("api.gql.syntax")}: ${r.message ?? ""}`);
  };

  const named = (ops ?? []).filter((o) => o.name);
  const current = ops?.find((o) => o.name === operation) ?? ops?.[0];
  return (
    <div className="api-gql-query">
      <div className="api-gql-bar">
        {ops && ops.length > 1 ? (
          <select className="text-input api-gql-op" value={current?.name ?? ""} title={`${current ? `${current.type} ${current.name}` : ""}\n${t("api.gql.operationHint")}`.trim()} onChange={(e) => onOperation(e.target.value)}>
            {named.map((o) => (
              <option key={o.name} value={o.name}>
                {o.type} {o.name}
              </option>
            ))}
          </select>
        ) : (
          current && <span className={`api-badge api-gql-type api-gql-${current.type}`}>{current.type}</span>
        )}
        {ops && ops.length > 1 && named.length < ops.length && <span className="api-danger api-muted">{t("api.gql.anonymous")}</span>}
        {ops === null && query.trim() && <span className="api-muted">{t("api.gql.unparsed")}</span>}
        <span className="api-spacer" />
        <span className="api-muted">{schema ? t("api.gql.schemaReady") : t("api.gql.noSchema")}</span>
        {!readOnly && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.gql.prettify")} onClick={prettify}>
            <Wand2 size={12} /> {t("api.gql.prettify")}
          </button>
        )}
      </div>
      <div ref={box} className="api-gql-editors">
        <div className="api-gql-editor" style={{ flexBasis: `${split * 100}%` }}>
          <CodeEditor
            className="api-gql-code"
            language="graphql"
            value={query}
            onChange={onQuery}
            readOnly={readOnly}
            vars={vars}
            varCompletionVia={varsAsLanguageData}
            extensions={extensions}
            placeholder={t("api.gql.queryPlaceholder")}
          />
        </div>
        <div className="api-splitter api-gql-splitter" onMouseDown={startDrag} />
        <div className="api-gql-vars">
          <div className="api-section-title api-gql-vars-title">{t("api.gql.variables")}</div>
          <CodeEditor className="api-gql-code" language="json" value={variables} onChange={onVariables} readOnly={readOnly} vars={vars} placeholder='{ "id": "{{userId}}" }' />
        </div>
      </div>
    </div>
  );
};

export default GraphqlQueryPanel;
