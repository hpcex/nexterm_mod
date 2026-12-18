// GraphQL documents and schemas with the `graphql` library: the operations of a query (for the
// operation picker), the document sent for one of them, formatting, and schemas from
// introspection or a file. Loaded only by the GraphQL editor's lazy parts.
import {
  buildClientSchema,
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isObjectType,
  isUnionType,
  Kind,
  parse,
  print,
  separateOperations,
  type GraphQLDefaultInput,
  type GraphQLNamedType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from "graphql";
import { getHoverInformation, offsetToPosition } from "graphql-language-service";

export interface GqlOperation {
  /** "" for an anonymous operation. */
  name: string;
  type: "query" | "mutation" | "subscription";
}

/** The operations of a document; null when it does not parse (e.g. `{{var}}` outside a string). */
export function operationsOf(query: string): GqlOperation[] | null {
  if (!query.trim()) return [];
  try {
    const doc = parse(query, { noLocation: true });
    return doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION).map((d) => ({ name: d.name?.value ?? "", type: d.operation as GqlOperation["type"] }));
  } catch {
    return null;
  }
}

/**
 * The document to send for operation `name` when there are several: that operation and the
 * fragments it uses (`separateOperations`), since the request body has no `operationName`.
 */
export function queryForOperation(query: string, name: string): string {
  const parts = separateOperations(parse(query));
  const doc = parts[name];
  if (!doc) throw new Error(name);
  return print(doc);
}

/** Formats a document; comments would be lost, so a document with comments is left alone. */
export function prettifyQuery(query: string): { ok: true; text: string } | { ok: false; reason: "comments" | "syntax"; message?: string } {
  if (/(^|\n)\s*#|\s#[^"\n]*$/m.test(query)) return { ok: false, reason: "comments" };
  try {
    return { ok: true, text: print(parse(query)) };
  } catch (e) {
    return { ok: false, reason: "syntax", message: e instanceof Error ? e.message : String(e) };
  }
}

/** A schema from `api_graphql_schema`'s result (`{ __schema }`). */
export function schemaFromIntrospection(data: unknown): GraphQLSchema {
  return buildClientSchema(data as IntrospectionQuery);
}

/** A schema saved in the cache on disk: introspection data, or `{ sdl }` loaded from a file. */
export function schemaFromCached(data: unknown): GraphQLSchema {
  if (data && typeof data === "object" && typeof (data as { sdl?: unknown }).sdl === "string") return schemaFromText((data as { sdl: string }).sdl);
  return schemaFromIntrospection(data);
}

/**
 * What hovering at `offset` of a query shows: the field, argument, type, enum value or
 * directive under the pointer with its type and description (graphql-language-service's hover,
 * as plain text). Null when there is nothing to say.
 */
export function hoverText(schema: GraphQLSchema, query: string, offset: number): { title: string; description?: string } | null {
  let info: unknown;
  try {
    info = getHoverInformation(schema, query, offsetToPosition(query, offset), undefined, { useMarkdown: false });
  } catch {
    return null;
  }
  const text = (typeof info === "string" ? info : Array.isArray(info) ? info.map((x) => (typeof x === "string" ? x : (x as { value?: string }).value ?? "")).join("\n\n") : ((info as { value?: string } | null)?.value ?? "")).trim();
  if (!text) return null;
  const [title, ...rest] = text.split(/\n\s*\n/);
  const description = rest.join("\n\n").trim();
  return description ? { title: title.trim(), description } : { title: title.trim() };
}

/** A schema from a file: SDL, or introspection JSON (`{ data: { __schema } }` or `{ __schema }`). */
export function schemaFromText(text: string): GraphQLSchema {
  const t = text.replace(/^﻿/, "").trim();
  if (t.startsWith("{")) {
    const json = JSON.parse(t) as { data?: unknown; __schema?: unknown };
    return buildClientSchema((json.data ?? json) as IntrospectionQuery);
  }
  return buildSchema(t);
}

export interface DocField {
  name: string;
  /** `name(arg: Type, ...)`. */
  args: { name: string; type: string; description?: string; defaultValue?: string }[];
  type: string;
  /** The named type of `type` (for navigating). */
  typeName: string;
  description?: string;
  deprecated?: string;
}

export interface DocType {
  name: string;
  kind: "object" | "interface" | "union" | "enum" | "input" | "scalar";
  description?: string;
  fields: DocField[];
  enumValues: { name: string; description?: string; deprecated?: string }[];
  /** Union members / implementations / interfaces. */
  related: string[];
}

/** A type as the docs panel shows it. */
export function docType(schema: GraphQLSchema, name: string): DocType | null {
  const t = schema.getType(name);
  if (!t) return null;
  return describe(t);
}

/** An argument's default as GraphQL writes it (`10`, `"x"`, `[A, B]`). */
function defaultText(d: GraphQLDefaultInput | undefined): string | undefined {
  if (!d) return undefined;
  if (d.literal) return print(d.literal);
  return d.value === undefined ? undefined : JSON.stringify(d.value);
}

function describe(t: GraphQLNamedType): DocType {
  const base = { name: t.name, description: t.description ?? undefined, fields: [] as DocField[], enumValues: [] as DocType["enumValues"], related: [] as string[] };
  if (isObjectType(t) || isInterfaceType(t)) {
    return {
      ...base,
      kind: isObjectType(t) ? "object" : "interface",
      related: t.getInterfaces().map((i) => i.name),
      fields: Object.values(t.getFields()).map((f) => ({
        name: f.name,
        args: f.args.map((a) => ({ name: a.name, type: String(a.type), description: a.description ?? undefined, defaultValue: defaultText(a.default) })),
        type: String(f.type),
        typeName: getNamedType(f.type).name,
        description: f.description ?? undefined,
        deprecated: f.deprecationReason ?? undefined,
      })),
    };
  }
  if (isInputObjectType(t)) {
    return {
      ...base,
      kind: "input",
      fields: Object.values(t.getFields()).map((f) => ({ name: f.name, args: [], type: String(f.type), typeName: getNamedType(f.type).name, description: f.description ?? undefined })),
    };
  }
  if (isUnionType(t)) return { ...base, kind: "union", related: t.getTypes().map((x) => x.name) };
  if (isEnumType(t)) return { ...base, kind: "enum", enumValues: t.getValues().map((v) => ({ name: v.name, description: v.description ?? undefined, deprecated: v.deprecationReason ?? undefined })) };
  return { ...base, kind: "scalar" };
}

/** Root operation types that exist (Query, Mutation, Subscription). */
export function rootTypes(schema: GraphQLSchema): { op: "query" | "mutation" | "subscription"; name: string }[] {
  const out: { op: "query" | "mutation" | "subscription"; name: string }[] = [];
  const q = schema.getQueryType();
  const m = schema.getMutationType();
  const s = schema.getSubscriptionType();
  if (q) out.push({ op: "query", name: q.name });
  if (m) out.push({ op: "mutation", name: m.name });
  if (s) out.push({ op: "subscription", name: s.name });
  return out;
}

/** Types and fields whose name contains `query` (types first), at most `max`. */
export function searchSchema(schema: GraphQLSchema, query: string, max = 100): { type: string; field?: string }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const types = Object.values(schema.getTypeMap()).filter((t) => !t.name.startsWith("__"));
  const out: { type: string; field?: string }[] = [];
  for (const t of types) if (t.name.toLowerCase().includes(q)) out.push({ type: t.name });
  for (const t of types) {
    if (!(isObjectType(t) || isInterfaceType(t) || isInputObjectType(t))) continue;
    for (const f of Object.values(t.getFields())) if (f.name.toLowerCase().includes(q)) out.push({ type: t.name, field: f.name });
  }
  return out.slice(0, max);
}
