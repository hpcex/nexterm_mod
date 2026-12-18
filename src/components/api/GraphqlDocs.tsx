// Schema docs of a GraphQL request: the root types, then any type's fields (with arguments),
// enum values and related types; names navigate, with back and search. Loaded lazily with the
// `graphql` library.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, FileUp, Loader2, RefreshCw, Search, X } from "lucide-react";
import type { GraphQLSchema } from "graphql";
import { docType, rootTypes, searchSchema } from "../../utils/apiGraphql";

export interface GraphqlDocsProps {
  schema: GraphQLSchema | null;
  /** Where to go (Ctrl+click in the query); changes navigate. */
  target: { type?: string; field?: string; seq: number } | null;
  loading: boolean;
  error: string;
  onFetch: () => void;
  onLoadFile: (text: string) => void;
  onClose: () => void;
}

const GraphqlDocs: React.FC<GraphqlDocsProps> = ({ schema, target, loading, error, onFetch, onLoadFile, onClose }) => {
  const { t } = useTranslation();
  const [stack, setStack] = useState<{ type: string; field?: string }[]>([]);
  const [query, setQuery] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (target?.type) {
      setQuery("");
      setStack((s) => [...s, { type: target.type!, field: target.field }]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.seq]);
  useEffect(() => setStack([]), [schema]);

  const here = stack[stack.length - 1];
  const type = useMemo(() => (schema && here ? docType(schema, here.type) : null), [schema, here]);
  const roots = useMemo(() => (schema ? rootTypes(schema) : []), [schema]);
  const found = useMemo(() => (schema && query.trim() ? searchSchema(schema, query) : []), [schema, query]);

  useEffect(() => {
    if (!here?.field) return;
    body.current?.querySelector(`[data-field="${CSS.escape(here.field)}"]`)?.scrollIntoView({ block: "center" });
  }, [here, type]);

  const go = (name: string, field?: string) => {
    setQuery("");
    setStack((s) => [...s, { type: name, field }]);
  };
  /** A type reference (`[User!]!`) with the named type clickable. */
  const typeRef = (text: string, named: string) => {
    const i = text.indexOf(named);
    if (i < 0) return <span className="api-gql-typeref">{text}</span>;
    return (
      <span className="api-gql-typeref">
        {text.slice(0, i)}
        <a onClick={() => go(named)}>{named}</a>
        {text.slice(i + named.length)}
      </span>
    );
  };
  const namedOf = (s: string) => s.replace(/[[\]!]/g, "");

  return (
    <div className="api-gql-docs">
      <div className="api-gql-docs-head">
        {here && (
          <button type="button" className="btn-ghost btn-xs" title={t("api.gql.back")} onClick={() => setStack((s) => s.slice(0, -1))}>
            <ArrowLeft size={12} />
          </button>
        )}
        <strong title={here ? here.type : undefined}>{here ? here.type : t("api.gql.docs")}</strong>
        <span className="api-spacer" />
        <button type="button" className="btn-ghost btn-xs" title={t("api.gql.fetchSchema")} disabled={loading} onClick={onFetch}>
          {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
        </button>
        <button type="button" className="btn-ghost btn-xs" title={t("api.gql.loadFile")} onClick={() => file.current?.click()}>
          <FileUp size={12} />
        </button>
        <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
          <X size={12} />
        </button>
        <input
          ref={file}
          type="file"
          hidden
          accept=".graphql,.graphqls,.gql,.json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void f.text().then(onLoadFile);
          }}
        />
      </div>
      {error && <pre className="api-raw api-danger api-gql-docs-error">{error}</pre>}
      {!schema ? (
        <div className="api-empty-hint">
          {loading ? <Loader2 size={14} className="spin" /> : t("api.gql.noSchemaHint")}
          {!loading && (
            <div className="api-gql-docs-actions">
              <button type="button" className="btn-primary btn-xs" onClick={onFetch}>
                <RefreshCw size={12} /> {t("api.gql.fetchSchema")}
              </button>
              <button type="button" className="btn-ghost btn-xs" onClick={() => file.current?.click()}>
                <FileUp size={12} /> {t("api.gql.loadFile")}
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="api-tree-search api-gql-docs-search">
            <Search size={12} />
            <input className="text-input" placeholder={t("api.gql.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div ref={body} className="api-gql-docs-body">
            {query.trim() ? (
              found.length ? (
                found.map((r, i) => (
                  <div key={i} className="api-gql-doc-row" onClick={() => go(r.type, r.field)}>
                    {r.field ? (
                      <>
                        <span className="api-muted">{r.type}.</span>
                        <span className="api-gql-field">{r.field}</span>
                      </>
                    ) : (
                      <span className="api-gql-type-name">{r.type}</span>
                    )}
                  </div>
                ))
              ) : (
                <div className="api-empty-hint">{t("api.tree.noMatch")}</div>
              )
            ) : !here ? (
              roots.map((r) => (
                <div key={r.op} className="api-gql-doc-row" onClick={() => go(r.name)}>
                  <span className="api-muted">{r.op}:</span> <span className="api-gql-type-name">{r.name}</span>
                </div>
              ))
            ) : !type ? (
              <div className="api-empty-hint">{t("api.gql.unknownType", { name: here.type })}</div>
            ) : (
              <>
                <div className="api-muted api-gql-kind">{type.kind}</div>
                {type.description && <div className="api-gql-desc">{type.description}</div>}
                {type.related.length > 0 && (
                  <div className="api-gql-related">
                    <span className="api-muted">{type.kind === "union" ? t("api.gql.members") : t("api.gql.implements")}</span>{" "}
                    {type.related.map((r) => (
                      <a key={r} onClick={() => go(r)}>
                        {r}
                      </a>
                    ))}
                  </div>
                )}
                {type.fields.map((f) => (
                  <div key={f.name} data-field={f.name} className={`api-gql-doc-field ${here.field === f.name ? "active" : ""} ${f.deprecated ? "deprecated" : ""}`}>
                    <div>
                      <span className="api-gql-field">{f.name}</span>
                      {f.args.length > 0 && (
                        <span className="api-gql-args">
                          (
                          {f.args.map((a, i) => (
                            <span key={a.name}>
                              {i > 0 && ", "}
                              {a.name}: {typeRef(a.type, namedOf(a.type))}
                              {a.defaultValue !== undefined && <span className="api-muted"> = {a.defaultValue}</span>}
                            </span>
                          ))}
                          )
                        </span>
                      )}
                      : {typeRef(f.type, f.typeName)}
                    </div>
                    {f.description && <div className="api-gql-desc">{f.description}</div>}
                    {f.deprecated && <div className="api-gql-desc api-danger">{t("api.gql.deprecated", { reason: f.deprecated })}</div>}
                  </div>
                ))}
                {type.enumValues.map((v) => (
                  <div key={v.name} className={`api-gql-doc-field ${v.deprecated ? "deprecated" : ""}`}>
                    <span className="api-gql-field">{v.name}</span>
                    {v.description && <div className="api-gql-desc">{v.description}</div>}
                  </div>
                ))}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default GraphqlDocs;
