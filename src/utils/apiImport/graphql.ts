// GraphQL schema (an introspection result or SDL) -> one GraphQL request per Query / Mutation /
// Subscription field, with a depth-limited selection set and a variables template.

import {
  buildASTSchema,
  buildClientSchema,
  coerceInputLiteral,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isUnionType,
  parse,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from "graphql";
import type { ImportedCollection } from "./types";
import { emptyAuth, emptyBody, type BCollection, type BItem } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { isObj, parseJson } from "./util";

export type OperationKind = "query" | "mutation" | "subscription";

/** Introspection JSON (`{ data: { __schema } }` or `{ __schema }`) or SDL text -> schema. */
export const buildGraphqlSchema = (input: string | unknown): GraphQLSchema => {
  const json = typeof input === "string" ? (/^\s*\{/.test(input) ? parseJson(input) : undefined) : input;
  if (isObj(json)) {
    const data = isObj(json.data) ? json.data : json;
    if (isObj(data.__schema)) return buildClientSchema(data as unknown as IntrospectionQuery, { assumeValid: true });
    throw new Error("不是 GraphQL introspection 结果");
  }
  if (typeof input !== "string") throw new Error("不是 GraphQL schema");
  return buildASTSchema(parse(input), { assumeValidSDL: true });
};

export const isGraphqlSchemaText = (text: string): boolean =>
  /^\s*(?:schema|type|input|enum|interface|union|scalar|directive|extend)\s/m.test(text) && /\b(?:type\s+Query|schema\s*\{|type\s+Mutation)\b/.test(text);

export const isIntrospection = (doc: unknown): boolean => isObj(doc) && (isObj(doc.__schema) || (isObj(doc.data) && isObj(doc.data.__schema)));

const defaultOf = (arg: GraphQLArgument | GraphQLInputField): unknown => {
  const d = arg.default;
  if (!d) return undefined;
  if (d.value !== undefined) return d.value;
  if (d.literal) {
    try {
      return coerceInputLiteral(d.literal, arg.type);
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/** A placeholder value of an input type for the variables template. */
const sampleInput = (type: GraphQLInputType, depth: number, seen: Set<string>): unknown => {
  if (isNonNullType(type)) return sampleInput(type.ofType, depth, seen);
  if (isListType(type)) {
    const item = sampleInput(type.ofType, depth + 1, seen);
    return item === null ? [] : [item];
  }
  if (isEnumType(type)) return type.getValues()[0]?.name ?? null;
  if (isInputObjectType(type)) {
    if (depth > 4 || seen.has(type.name)) return {};
    const next = new Set(seen).add(type.name);
    const out: Record<string, unknown> = {};
    for (const field of Object.values(type.getFields())) {
      const def = defaultOf(field);
      if (def !== undefined) out[field.name] = def;
      else if (isNonNullType(field.type)) out[field.name] = sampleInput(field.type, depth + 1, next);
    }
    return out;
  }
  switch (type.name) {
    case "Int":
    case "Float":
      return 0;
    case "Boolean":
      return false;
    case "String":
    case "ID":
      return "";
    default:
      return null;
  }
};

const typeString = (type: GraphQLInputType | GraphQLOutputType): string => String(type);

const hasRequiredArgs = (field: GraphQLField<unknown, unknown>) => field.args.some((a) => isNonNullType(a.type) && defaultOf(a) === undefined);

/** The selection set of an output type, `depth` levels deep at most. */
const selection = (type: GraphQLOutputType, depth: number, indent: string, path: Set<string>): string => {
  const named = getNamedType(type) as GraphQLNamedType;
  if (isLeafType(named)) return "";
  if (depth <= 0 || path.has(named.name)) return `{\n${indent}  __typename\n${indent}}`;
  const next = new Set(path).add(named.name);
  const lines: string[] = [];
  if (isObjectType(named) || isInterfaceType(named)) {
    for (const field of Object.values(named.getFields())) {
      if (hasRequiredArgs(field)) continue;
      const fieldNamed = getNamedType(field.type);
      if (isLeafType(fieldNamed)) lines.push(`${indent}  ${field.name}`);
      else if (depth > 1 && !next.has(fieldNamed.name)) {
        const sub = selection(field.type, depth - 1, `${indent}  `, next);
        if (sub) lines.push(`${indent}  ${field.name} ${sub}`);
      }
    }
    if (isInterfaceType(named)) lines.unshift(`${indent}  __typename`);
  } else if (isUnionType(named)) {
    lines.push(`${indent}  __typename`);
    for (const member of named.getTypes()) {
      const sub = selection(member, depth - 1 || 1, `${indent}  `, next);
      if (sub && !/^\{\s*__typename\s*\}$/.test(sub.replace(/\s+/g, " ").trim())) lines.push(`${indent}  ... on ${member.name} ${sub}`);
    }
  }
  if (!lines.length) lines.push(`${indent}  __typename`);
  return `{\n${lines.join("\n")}\n${indent}}`;
};

export interface GeneratedOperation {
  query: string;
  variables: Record<string, unknown>;
}

/** A ready-to-send operation for one root field. */
export const operationForField = (schema: GraphQLSchema, kind: OperationKind, fieldName: string, maxDepth = 3): GeneratedOperation => {
  const root = kind === "query" ? schema.getQueryType() : kind === "mutation" ? schema.getMutationType() : schema.getSubscriptionType();
  const field = root?.getFields()[fieldName];
  if (!field) throw new Error(`schema 中没有 ${kind}.${fieldName}`);
  const variables: Record<string, unknown> = {};
  const defs: string[] = [];
  const args: string[] = [];
  for (const arg of field.args) {
    const def = defaultOf(arg);
    defs.push(`$${arg.name}: ${typeString(arg.type)}`);
    args.push(`${arg.name}: $${arg.name}`);
    variables[arg.name] = def !== undefined ? def : isNonNullType(arg.type) ? sampleInput(arg.type, 0, new Set()) : null;
  }
  const sel = selection(field.type, maxDepth, "  ", new Set());
  const head = `${kind} ${fieldName}${defs.length ? `(${defs.join(", ")})` : ""}`;
  const call = `${fieldName}${args.length ? `(${args.join(", ")})` : ""}`;
  return { query: `${head} {\n  ${call}${sel ? ` ${sel}` : ""}\n}`, variables };
};

export interface GraphqlImportOptions {
  /** Collection name (default "GraphQL API"). */
  name?: string;
  /** Endpoint written into the requests (default `{{baseUrl}}`). */
  url?: string;
  /** Selection set depth (default 3). */
  maxDepth?: number;
}

/** Introspection JSON or SDL -> collection with a folder per operation type. */
export const graphqlSchemaToCollection = (input: string | unknown, options: GraphqlImportOptions = {}): ImportedCollection => {
  const schema = buildGraphqlSchema(input);
  const url = options.url || "{{baseUrl}}";
  const warnings: string[] = [];
  const folders: BItem[] = [];
  const roots: [OperationKind, GraphQLObjectType | null | undefined, string][] = [
    ["query", schema.getQueryType(), "Query"],
    ["mutation", schema.getMutationType(), "Mutation"],
    ["subscription", schema.getSubscriptionType(), "Subscription"],
  ];
  for (const [kind, type, label] of roots) {
    if (!type) continue;
    const items: BItem[] = Object.values(type.getFields()).map((field) => {
      const op = operationForField(schema, kind, field.name, options.maxDepth ?? 3);
      return {
        type: "graphql-request",
        name: field.name,
        request: {
          method: "POST",
          url,
          headers: [],
          params: [],
          auth: emptyAuth("inherit"),
          body: { ...emptyBody(), mode: "graphql", graphql: { query: op.query, variables: Object.keys(op.variables).length ? JSON.stringify(op.variables, null, 2) : "" } },
          docs: field.description || "",
        },
      };
    });
    if (items.length) folders.push({ type: "folder", name: type.name === label ? label : `${label} (${type.name})`, root: { meta: { name: type.name === label ? label : `${label} (${type.name})` } }, items });
  }
  if (!folders.length) throw new Error("schema 中没有查询或变更");
  if (!options.url) warnings.push("请在环境中把 baseUrl 设置为 GraphQL 服务地址。");
  const collection: BCollection = { name: options.name || "GraphQL API", items: folders, environments: [] };
  return brunoToImported(collection, { warnings });
};
