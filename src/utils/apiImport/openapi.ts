// OpenAPI 3.x and Swagger 2.0 (JSON or YAML) -> collection. Follows the decisions of Bruno's
// converter (packages/bruno-converters/src/openapi, https://github.com/usebruno/bruno, MIT
// License, Copyright (c) Anoop M D, Anusree P S and Contributors): one environment per server with
// `baseUrl` (and the server's variables), `{{baseUrl}}/path/:param` URLs, a folder per first tag,
// names from summary -> operationId -> description -> "METHOD /path", auth from the security
// schemes, bodies from examples or generated from the schema, responses as examples.

import { parse as parseYaml } from "yaml";
import type { ImportedCollection } from "./types";
import { emptyAuth, emptyBody, type BAuth, type BBody, type BCollection, type BEnvironment, type BExample, type BItem, type BKeyValue, type BParam } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { asArray, exampleBodyType, isJsonType, isObj, isXmlType, parseJson, statusText, str, type Obj } from "./util";

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const MAX_DEPTH = 8;

export interface OpenApiOptions {
  /** Group requests in folders by their first tag (default) or by path segments. */
  groupBy?: "tags" | "path";
}

/** Parses JSON or YAML text into a spec object. */
export const parseSpec = (input: string | unknown): Obj => {
  if (typeof input !== "string") {
    if (!isObj(input)) throw new Error("不是 OpenAPI / Swagger 规范");
    return input;
  }
  const text = input.replace(/^﻿/, "");
  const json = /^\s*[{[]/.test(text) ? parseJson(text) : undefined;
  const doc = json ?? parseYaml(text);
  if (!isObj(doc)) throw new Error("不是 OpenAPI / Swagger 规范");
  return doc;
};

export const isOpenApi = (doc: unknown): boolean =>
  isObj(doc) && ((typeof doc.openapi === "string" && /^3\./.test(doc.openapi)) || String(doc.swagger ?? "").startsWith("2")) && isObj(doc.paths);

// --- $ref resolution ------------------------------------------------------------------------------

class Resolver {
  constructor(private root: Obj) {}

  /** Follows a local `$ref` chain (the target replaces the reference; sibling keys are merged). */
  deref<T = Obj>(node: unknown, seen = new Set<string>()): T {
    if (!isObj(node) || typeof node.$ref !== "string") return node as T;
    const ref = node.$ref;
    if (!ref.startsWith("#/") || seen.has(ref)) return {} as T;
    seen.add(ref);
    let cur: unknown = this.root;
    for (const raw of ref.slice(2).split("/")) {
      const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      cur = isObj(cur) || Array.isArray(cur) ? (cur as Obj)[decodeURIComponent(key)] : undefined;
    }
    const { $ref: _ref, ...siblings } = node;
    void _ref;
    const target = this.deref(cur, seen);
    return (Object.keys(siblings).length && isObj(target) ? { ...target, ...siblings } : target) as T;
  }
}

// --- schema -> example value ----------------------------------------------------------------------

const firstType = (schema: Obj): string | undefined => {
  if (Array.isArray(schema.type)) return (schema.type as string[]).find((t) => t !== "null");
  return typeof schema.type === "string" ? schema.type : undefined;
};

/** Merges allOf, picks the first oneOf / anyOf branch. */
const flatten = (r: Resolver, raw: unknown): Obj => {
  const schema = r.deref(raw);
  if (!isObj(schema)) return {};
  if (Array.isArray(schema.allOf)) {
    const merged: Obj = { ...schema, properties: { ...(isObj(schema.properties) ? schema.properties : {}) } };
    delete merged.allOf;
    const required: string[] = [...asArray<string>(schema.required)];
    for (const part of schema.allOf) {
      const p = flatten(r, part);
      Object.assign(merged.properties as Obj, isObj(p.properties) ? p.properties : {});
      required.push(...asArray<string>(p.required));
      for (const k of ["type", "example", "description", "xml"]) if (merged[k] === undefined && p[k] !== undefined) merged[k] = p[k];
    }
    if (required.length) merged.required = required;
    if (!Object.keys(merged.properties as Obj).length) delete merged.properties;
    return merged;
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key]) && (schema[key] as unknown[]).length) {
      const { [key]: branches, ...rest } = schema;
      const first = flatten(r, (branches as unknown[]).find((b) => firstType(r.deref(b)) !== "null") ?? (branches as unknown[])[0]);
      return { ...first, ...rest, properties: { ...(isObj(first.properties) ? first.properties : {}), ...(isObj(rest.properties) ? rest.properties : {}) } };
    }
  }
  return schema;
};

/** Bruno fills generated bodies with type placeholders, not with `default` values. */
const primitiveDefault = (schema: Obj): unknown => {
  const type = firstType(schema);
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return false;
  return "";
};

const CYCLE = Symbol("cycle");

/** The `$ref`s a schema stands for: its own and those of its allOf parts (Bruno's cycle key). */
const refsOf = (raw: unknown, r: Resolver): string[] => {
  if (!isObj(raw)) return [];
  const own = typeof raw.$ref === "string" ? [raw.$ref] : [];
  const target = r.deref(raw);
  const parts = isObj(target) && Array.isArray(target.allOf) ? target.allOf.flatMap((p) => (isObj(p) && typeof p.$ref === "string" ? [p.$ref] : [])) : [];
  return [...own, ...parts];
};

// Bruno generates request bodies and response examples slightly differently: a recursive array
// item is `[]` in a body and `[{}]` in an example.
type Mode = "body" | "example";

const exampleValue = (r: Resolver, raw: unknown, depth: number, seen: Set<string>, mode: Mode): unknown => {
  if (!raw || typeof raw !== "object") return "";
  const schema = flatten(r, raw);
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const refs = refsOf(raw, r);
  const type = firstType(schema);
  if (depth > MAX_DEPTH || refs.some((ref) => seen.has(ref))) return type === "array" || type === "object" || schema.properties ? CYCLE : primitiveDefault(schema);
  const next = new Set(seen);
  refs.forEach((ref) => next.add(ref));
  if (type === "object" || schema.properties) {
    const out: Obj = {};
    for (const [name, prop] of Object.entries(isObj(schema.properties) ? schema.properties : {})) {
      const p = r.deref(prop);
      if (isObj(p) && p.readOnly === true) continue;
      const v = exampleValue(r, prop, depth + 1, next, mode);
      out[name] = v === CYCLE ? {} : v;
    }
    return out;
  }
  if (type === "array") {
    if (!schema.items) return [];
    const item = exampleValue(r, schema.items, depth + 1, next, mode);
    if (item === CYCLE) return mode === "example" ? [{}] : [];
    return item === "" || item === 0 || item === false ? [] : [item];
  }
  return primitiveDefault(schema);
};

const exampleOf = (r: Resolver, raw: unknown, mode: Mode = "body"): unknown => {
  const v = exampleValue(r, raw, 0, new Set(), mode);
  return v === CYCLE ? {} : v;
};

const xmlName = (schema: Obj, fallback: string) => (isObj(schema.xml) && typeof schema.xml.name === "string" && schema.xml.name) || fallback;

/** An XML body from a schema and / or an example (Bruno's buildXmlBody). */
const xmlBody = (r: Resolver, schema: unknown, explicitExample?: unknown): string => {
  const body = flatten(r, schema);
  const example = explicitExample !== undefined ? explicitExample : body.example;
  if (typeof example === "string") return example;
  const exampleValues = isObj(example) ? example : null;
  const properties = isObj(body.properties) ? body.properties : null;
  if (!properties && !exampleValues) return "";

  const element = (raw: unknown, name: string, given: unknown, indent: string, seen: Set<string>): string | null => {
    const prop = flatten(r, raw);
    const tag = xmlName(prop, name);
    if (isObj(prop.xml) && prop.xml.attribute) return null;
    const wrap = (children: (string | null)[]) => {
      const shown = children.filter((c): c is string => !!c);
      return `${indent}<${tag}>${shown.length ? `\n${shown.join("\n")}\n${indent}` : ""}</${tag}>`;
    };
    if (isObj(given)) {
      const props = isObj(prop.properties) ? prop.properties : {};
      return wrap(Object.entries(given).map(([k, v]) => element(props[k] ?? {}, k, v, `${indent}  `, seen)));
    }
    if (firstType(prop) === "object" || prop.properties) {
      const refs = refsOf(raw, r);
      if (refs.some((ref) => seen.has(ref))) return wrap([]);
      const next = new Set(seen);
      refs.forEach((ref) => next.add(ref));
      return wrap(Object.entries(isObj(prop.properties) ? prop.properties : {}).map(([k, p]) => element(p, k, undefined, `${indent}  `, next)));
    }
    return `${indent}<${tag}>${given !== undefined && given !== null ? str(given) : ""}</${tag}>`;
  };

  const attributes = Object.entries(properties || {})
    .map(([name, p]) => [name, flatten(r, p)] as const)
    .filter(([, p]) => isObj(p.xml) && p.xml.attribute)
    .map(([name, p]) => `${xmlName(p, name)}="${str(exampleValues?.[name] ?? "")}"`);
  const entries: [string, unknown, unknown][] = properties
    ? Object.entries(properties).map(([k, p]) => [k, p, exampleValues?.[k]])
    : Object.entries(exampleValues || {}).map(([k, v]) => [k, {}, v]);
  const children = entries.map(([name, p, v]) => element(p, name, v, "  ", new Set(refsOf(schema, r)))).filter((c): c is string => !!c);
  const root = xmlName(body, "root");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}${attributes.length ? ` ${attributes.join(" ")}` : ""}>${children.length ? `\n${children.join("\n")}\n` : ""}</${root}>`;
};

const contentExample = (r: Resolver, content: Obj): unknown => {
  if (content.example !== undefined) return content.example;
  const first = Object.values(isObj(content.examples) ? content.examples : {})[0];
  const ex = r.deref(first);
  if (isObj(ex) && ex.value !== undefined) return ex.value;
  return undefined;
};

const formFields = (r: Resolver, schema: unknown, example: unknown) => {
  const s = flatten(r, schema);
  if (isObj(example)) return Object.entries(example).map(([name, value]) => ({ name, prop: {} as Obj, value: isObj(value) ? "" : str(value) }));
  return Object.entries(isObj(s.properties) ? s.properties : {}).map(([name, raw]) => {
    const prop = flatten(r, raw);
    const v = prop.example ?? prop.default ?? (Array.isArray(prop.enum) ? prop.enum[0] : undefined);
    return { name, prop, value: v === undefined || isObj(v) ? "" : str(v) };
  });
};

/** Request body from a media type object (Bruno's BODY_TYPE_HANDLERS). */
const bodyFor = (r: Resolver, mime: string, content: Obj, explicitExample?: unknown): BBody => {
  const body = emptyBody();
  const m = mime.toLowerCase();
  const example = explicitExample !== undefined ? explicitExample : contentExample(r, content);
  if (isJsonType(m)) {
    body.mode = "json";
    const value = example !== undefined ? example : content.schema ? exampleOf(r, content.schema) : undefined;
    body.json = value === undefined ? "" : JSON.stringify(value, null, 2);
  } else if (m === "application/x-www-form-urlencoded") {
    body.mode = "formUrlEncoded";
    body.formUrlEncoded = formFields(r, content.schema, example).map(({ name, prop, value }) => ({ name, value, description: str(prop.description), enabled: true }));
  } else if (m === "multipart/form-data") {
    body.mode = "multipartForm";
    body.multipartForm = formFields(r, content.schema, example).map(({ name, prop, value }) => {
      const isFile = firstType(prop) === "string" && (prop.format === "binary" || prop.format === "base64");
      return { type: isFile ? "file" : "text", name, value: isFile ? [] : value, description: str(prop.description), enabled: true };
    });
  } else if (isXmlType(m)) {
    body.mode = "xml";
    body.xml = xmlBody(r, content.schema, example);
  } else if (m === "application/sparql-query") {
    body.mode = "sparql";
    body.sparql = typeof example === "string" ? example : "";
  } else if (m.startsWith("text/") || m === "application/octet-stream" || m === "*/*") {
    body.mode = "text";
    const s = flatten(r, content.schema);
    body.text = typeof example === "string" ? example : typeof s.example === "string" ? s.example : "";
  }
  return body;
};

/** The content type a request sends for a body mode when no header says otherwise. */
const MODE_CONTENT_TYPES: Partial<Record<BBody["mode"], string>> = {
  json: "application/json",
  xml: "application/xml",
  text: "text/plain",
  sparql: "application/sparql-query",
  formUrlEncoded: "application/x-www-form-urlencoded",
  multipartForm: "multipart/form-data",
};

// --- parameters -----------------------------------------------------------------------------------

const serialize = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

interface ParamEntry {
  name?: string;
  value: string;
  enabled: boolean;
}

const entriesFromValue = (v: unknown, param: Obj): ParamEntry[] | null => {
  const isQuery = param.in === "query";
  const formStyle = isQuery && (param.style === undefined || param.style === "form");
  const explode = typeof param.explode === "boolean" ? param.explode : formStyle;
  const delimiter = isQuery ? (param.style === "pipeDelimited" ? "|" : param.style === "spaceDelimited" ? " " : ",") : ",";
  if (Array.isArray(v)) {
    if (!v.length) return null;
    const members = v.map(serialize);
    return formStyle && explode ? members.map((value) => ({ value, enabled: true })) : [{ value: members.join(delimiter), enabled: true }];
  }
  if (isObj(v)) {
    const pairs = Object.entries(v);
    if (!pairs.length) return null;
    if (formStyle && explode) return pairs.map(([name, item]) => ({ name, value: serialize(item), enabled: true }));
    const flat = explode ? pairs.map(([k, item]) => `${k}=${serialize(item)}`) : pairs.flatMap(([k, item]) => [k, serialize(item)]);
    return [{ value: flat.join(delimiter), enabled: true }];
  }
  const value = serialize(v);
  return value === "" ? null : [{ value, enabled: true }];
};

const paramEntries = (r: Resolver, param: Obj): ParamEntry[] => {
  const schema = flatten(r, param.schema);
  const required = param.required === true;
  if (Array.isArray(schema.enum) && schema.enum.length && param.in === "query") {
    const def = schema.default !== undefined ? String(schema.default) : null;
    return schema.enum.map((v, i) => ({ value: String(v), enabled: def !== null ? String(v) === def : i === 0 && required }));
  }
  const namedExamples = Object.values(isObj(param.examples) ? param.examples : {}).map((e) => {
    const ex = r.deref(e);
    return isObj(ex) ? ex.value : undefined;
  });
  const declared = [param.example, ...namedExamples, schema.default, schema.example, Array.isArray(schema.examples) ? schema.examples[0] : undefined];
  if (Array.isArray(schema.enum) && schema.enum.length) declared.push(schema.enum[0]);
  for (const v of declared) {
    if (v === undefined) continue;
    const entries = entriesFromValue(v, param);
    if (entries) return entries;
  }
  let enabled = required;
  if ((schema.nullable === true || param.allowEmptyValue === true) && !required) enabled = false;
  if (firstType(schema) === "array" && schema.items) {
    const items = flatten(r, schema.items);
    const v = items.example ?? (Array.isArray(items.enum) ? items.enum[0] : undefined) ?? items.default;
    return [{ value: v === undefined ? "" : String(v), enabled }];
  }
  if (schema.minimum !== undefined) return [{ value: String(schema.default ?? schema.minimum), enabled }];
  return [{ value: required && schema.default !== undefined ? String(schema.default) : "", enabled }];
};

// --- auth -----------------------------------------------------------------------------------------

const authFromScheme = (scheme: Obj | undefined, requestedScopes?: unknown): BAuth | undefined => {
  if (!scheme) return undefined;
  const type = str(scheme.type);
  const httpScheme = str(scheme.scheme).toLowerCase();
  if (type === "http" && httpScheme === "basic") return { mode: "basic", basic: { username: "{{username}}", password: "{{password}}" } };
  if (type === "http" && httpScheme === "bearer") return { mode: "bearer", bearer: { token: "{{token}}" } };
  if (type === "http" && httpScheme === "digest") return { mode: "digest", digest: { username: "{{username}}", password: "{{password}}" } };
  if (type === "apiKey") return { mode: "apikey", apikey: { key: str(scheme.name), value: "{{apiKey}}", placement: scheme.in === "query" ? "queryparams" : "header" } };
  if (type === "oauth2") {
    const flows = isObj(scheme.flows) ? scheme.flows : {};
    const grantType = flows.authorizationCode ? "authorization_code" : flows.implicit ? "implicit" : flows.password ? "password" : "client_credentials";
    const flowKey = { authorization_code: "authorizationCode", implicit: "implicit", password: "password", client_credentials: "clientCredentials" }[grantType] as string;
    const flow = isObj(flows[flowKey]) ? (flows[flowKey] as Obj) : {};
    return {
      mode: "oauth2",
      oauth2: {
        grantType,
        authorizationUrl: str(flow.authorizationUrl) || "{{oauth_authorize_url}}",
        accessTokenUrl: str(flow.tokenUrl) || "{{oauth_token_url}}",
        refreshTokenUrl: str(flow.refreshUrl) || "{{oauth_refresh_url}}",
        callbackUrl: "{{oauth_callback_url}}",
        clientId: "{{oauth_client_id}}",
        clientSecret: "{{oauth_client_secret}}",
        scope:
          Array.isArray(requestedScopes) && requestedScopes.length
            ? requestedScopes.map(String).join(" ")
            : Array.isArray(flow.scopes)
              ? flow.scopes.join(" ")
              : Object.keys(isObj(flow.scopes) ? flow.scopes : {}).join(" "),
        state: "{{oauth_state}}",
        credentialsPlacement: "header",
        tokenPlacement: "header",
        tokenHeaderPrefix: "Bearer",
        autoFetchToken: false,
        autoRefreshToken: true,
        ...(grantType === "authorization_code" ? { pkce: false } : {}),
      },
    };
  }
  return undefined;
};

// --- servers --------------------------------------------------------------------------------------

const RESERVED_VARIABLE = /^(\$|process(\.|$))/;

const serverVars = (server: Obj): { name: string; value: string; secret?: boolean }[] => {
  const url = str(server.url);
  const variables = isObj(server.variables) ? server.variables : {};
  if (!Object.keys(variables).length) return [{ name: "baseUrl", value: url.replace(/\/$/, "") }];
  let template = url;
  for (const name of Object.keys(variables)) template = template.split(`{${name}}`).join(`{{${name}}}`);
  template = template.replace(/\/$/, "");
  const out: { name: string; value: string; secret?: boolean }[] = [];
  if (template !== "{{baseUrl}}") out.push({ name: "baseUrl", value: template });
  for (const [name, raw] of Object.entries(variables)) {
    const v = isObj(raw) ? raw : {};
    const value = v.default !== undefined ? v.default : Array.isArray(v.enum) ? v.enum[0] : "";
    const placeholder = value === `{{${name}}}`;
    if (placeholder && RESERVED_VARIABLE.test(name)) continue;
    out.push({ name, value: placeholder ? "" : String(value), secret: placeholder });
  }
  return out;
};

const normalizeName = (name: string) => name.replace(/[\r\n\s]+/g, " ").trim().replace(/[.\s]+$/, "");

const capName = (name: string, max = 100) => {
  if (Array.from(name).length <= max) return name;
  const cut = Array.from(name).slice(0, max).join("");
  const word = cut.replace(/\s+\S*$/, "");
  return normalizeName(word.length >= cut.length / 2 ? word : cut);
};

const firstSentence = (text: string) => {
  const line = text.split(/\r?\n/).map((l) => l.replace(/[#*_`>]/g, "").trim()).find(Boolean) || "";
  const m = /^(.+?[.!?。！？])(\s|$)/.exec(line);
  return normalizeName(m ? m[1] : line);
};

// --- Swagger 2.0 -> OpenAPI 3 shapes --------------------------------------------------------------

const swaggerServers = (doc: Obj): string[] => {
  const host = str(doc.host);
  const basePath = str(doc.basePath);
  if (!host && !basePath) return [];
  if (!host) return [basePath.replace(/\/+$/, "")];
  const schemes = asArray<string>(doc.schemes).length ? asArray<string>(doc.schemes) : ["https"];
  return schemes.map((s) => `${s}://${host}${basePath}`.replace(/\/+$/, ""));
};

const swaggerParamSchema = (p: Obj): Obj => {
  const schema: Obj = {};
  for (const k of ["type", "format", "enum", "default", "items", "minimum", "maximum"]) if (p[k] !== undefined) schema[k] = p[k];
  if (p["x-example"] !== undefined) schema.example = p["x-example"];
  if (p.type === "file") {
    schema.type = "string";
    schema.format = "binary";
  }
  return schema;
};

const swaggerSecuritySchemes = (doc: Obj): Obj => {
  const out: Obj = {};
  for (const [name, raw] of Object.entries(isObj(doc.securityDefinitions) ? doc.securityDefinitions : {})) {
    if (!isObj(raw)) continue;
    if (raw.type === "basic") out[name] = { type: "http", scheme: "basic" };
    else if (raw.type === "apiKey") out[name] = { type: "apiKey", name: raw.name, in: raw.in };
    else if (raw.type === "oauth2") {
      const flowName = { implicit: "implicit", password: "password", application: "clientCredentials", accessCode: "authorizationCode" }[str(raw.flow)] || "clientCredentials";
      out[name] = { type: "oauth2", flows: { [flowName]: { authorizationUrl: raw.authorizationUrl, tokenUrl: raw.tokenUrl, scopes: raw.scopes } } };
    }
  }
  return out;
};

/** Rewrites a Swagger 2.0 operation into OpenAPI 3 parameters / requestBody / responses. */
const swaggerOperation = (r: Resolver, doc: Obj, op: Obj, pathParams: unknown[]): Obj => {
  const params = [...pathParams, ...asArray(op.parameters)].map((p) => r.deref(p)).filter(isObj);
  const consumes = asArray<string>(op.consumes ?? doc.consumes);
  const produces = asArray<string>(op.produces ?? doc.produces);
  const out: Obj = { ...op, parameters: [] as Obj[] };
  const bodyParam = params.find((p) => p.in === "body");
  const formParams = params.filter((p) => p.in === "formData");
  for (const p of params) {
    if (p.in === "body" || p.in === "formData") continue;
    (out.parameters as Obj[]).push({ ...p, schema: swaggerParamSchema(p), ...(p["x-example"] !== undefined ? { example: p["x-example"] } : {}) });
  }
  if (bodyParam) {
    const mime = consumes.find((c) => isJsonType(c)) || consumes[0] || "application/json";
    out.requestBody = { content: { [mime]: { schema: bodyParam.schema, ...(bodyParam["x-example"] !== undefined ? { example: bodyParam["x-example"] } : {}) } } };
  } else if (formParams.length) {
    const multipart = formParams.some((p) => p.type === "file") || consumes.includes("multipart/form-data");
    const properties: Obj = {};
    for (const p of formParams) properties[str(p.name)] = { ...swaggerParamSchema(p), ...(p.description ? { description: p.description } : {}) };
    out.requestBody = { content: { [multipart ? "multipart/form-data" : "application/x-www-form-urlencoded"]: { schema: { type: "object", properties } } } };
  }
  const responses: Obj = {};
  for (const [code, raw] of Object.entries(isObj(op.responses) ? op.responses : {})) {
    const res = r.deref(raw);
    if (!isObj(res)) continue;
    const examples = isObj(res.examples) ? res.examples : {};
    const content: Obj = {};
    for (const [mime, example] of Object.entries(examples)) content[mime] = { ...(res.schema ? { schema: res.schema } : {}), example };
    if (!Object.keys(content).length && res.schema) content[produces[0] || "application/json"] = { schema: res.schema };
    responses[code] = { description: res.description, ...(Object.keys(content).length ? { content } : {}) };
  }
  out.responses = responses;
  return out;
};

// --- main -----------------------------------------------------------------------------------------

interface Operation {
  method: string;
  path: string;
  op: Obj;
  servers: Obj[] | null;
}

const runtimeExpressionToScript = (expression: string) => {
  if (expression === "$response.body") return "res.body";
  if (expression.startsWith("$response.body#")) return `res.body${expression.substring(15).replace("/", ".")}`;
  return expression;
};

export const openApiToCollection = (input: string | unknown, options: OpenApiOptions = {}): ImportedCollection => {
  const doc = parseSpec(input);
  if (!isOpenApi(doc)) throw new Error("不是 OpenAPI 3.x / Swagger 2.0 规范");
  const swagger = String(doc.swagger ?? "").startsWith("2");
  const r = new Resolver(doc);
  const warnings: string[] = [];
  const info = isObj(doc.info) ? doc.info : {};
  const name = str(info.title).trim() || "Untitled Collection";

  // Environments from servers.
  const environments: BEnvironment[] = [];
  if (swagger) {
    const urls = swaggerServers(doc);
    urls.forEach((url, i) =>
      environments.push({ name: urls.length > 1 ? `Environment ${i + 1}` : "Environment", variables: [{ name: "baseUrl", value: url, enabled: true, secret: false }] }),
    );
  } else {
    const used = new Set<string>();
    asArray<Obj>(doc.servers).forEach((server, i) => {
      if (!isObj(server)) return;
      let envName = normalizeName(str(server.name) || str(server.description)) || `Environment ${i + 1}`;
      if (used.has(envName)) {
        let n = 2;
        while (used.has(`${envName} (${n})`)) n++;
        envName = `${envName} (${n})`;
      }
      used.add(envName);
      environments.push({ name: envName, variables: serverVars(server).map((v) => ({ name: v.name, value: v.value, enabled: true, secret: !!v.secret })) });
    });
  }
  if (!environments.length) warnings.push("规范中没有服务器地址，请在环境中设置 baseUrl。");
  for (const env of environments) {
    const base = env.variables.find((v) => v.name === "baseUrl");
    if (base && typeof base.value === "string" && base.value && !/^[a-z][a-z0-9+.-]*:\/\//i.test(base.value) && !base.value.startsWith("{{")) {
      warnings.push(`服务器地址 ${base.value} 是相对路径，请在环境“${env.name}”中补全。`);
    }
  }

  const schemes = swagger ? swaggerSecuritySchemes(doc) : isObj(doc.components) && isObj(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
  const getScheme = (schemeName: unknown) => (typeof schemeName === "string" && Object.prototype.hasOwnProperty.call(schemes, schemeName) ? r.deref<Obj>(schemes[schemeName]) : undefined);
  const schemeNameOf = (security: unknown) => {
    const first = asArray(security)[0];
    return isObj(first) ? Object.keys(first)[0] : undefined;
  };

  // Operations.
  const ops: Operation[] = [];
  for (const [path, rawItem] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    const pathItem = r.deref(rawItem);
    if (!isObj(pathItem)) continue;
    const pathParams = asArray(pathItem.parameters);
    for (const [method, rawOp] of Object.entries(pathItem)) {
      if (!METHODS.includes(method.toLowerCase()) || !isObj(rawOp)) continue;
      let op: Obj;
      if (swagger) op = swaggerOperation(r, doc, rawOp, pathParams);
      else {
        const opParams = asArray(rawOp.parameters).map((p) => r.deref(p)).filter(isObj);
        const overridden = new Set(opParams.map((p) => `${p.name}:${p.in}`));
        const inherited = pathParams.map((p) => r.deref(p)).filter(isObj).filter((p) => !overridden.has(`${p.name}:${p.in}`));
        op = { ...rawOp, parameters: [...inherited, ...opParams] };
      }
      const servers = asArray<Obj>(rawOp.servers).length ? asArray<Obj>(rawOp.servers) : asArray<Obj>(pathItem.servers).length ? asArray<Obj>(pathItem.servers) : null;
      ops.push({ method, path, op, servers: swagger ? null : servers });
    }
  }

  const requestNames = (op: Operation): string => {
    const o = op.op;
    const summary = normalizeName(str(o.summary).split(/\r?\n/).join(" "));
    if (summary) return capName(summary);
    const id = str(o.operationId);
    if (id) return capName(id);
    const desc = firstSentence(str(o.description));
    if (desc) return capName(desc);
    return capName(`${op.method.toUpperCase()} ${op.path}`);
  };

  const toItem = (op: Operation, used: Set<string>): BItem => {
    const o = op.op;
    let itemName = requestNames(op);
    if (used.has(itemName.toLowerCase())) {
      let candidate = `${itemName} (${op.method.toUpperCase()})`;
      let n = 1;
      while (used.has(candidate.toLowerCase())) candidate = `${itemName} (${n++})`;
      itemName = candidate;
    }
    used.add(itemName.toLowerCase());
    const path = op.path.replace(/{([^}]+)}/g, ":$1");
    const url = `{{baseUrl}}${path}`.replace(/([^:])\/{2,}/g, "$1/");
    const headers: BKeyValue[] = [];
    const params: BParam[] = [];
    for (const raw of asArray(o.parameters)) {
      const p = r.deref(raw);
      if (!isObj(p) || !p.name) continue;
      const where = str(p.in);
      if (where === "cookie") continue;
      for (const e of paramEntries(r, p)) {
        const entry = { name: e.name || str(p.name), value: e.value, description: str(p.description), enabled: e.enabled };
        if (where === "query") params.push({ ...entry, type: "query" });
        else if (where === "path") params.push({ ...entry, type: "path", enabled: true });
        else if (where === "header") headers.push(entry);
      }
    }
    const item: BItem = {
      type: "http-request",
      name: itemName,
      settings: { forwardAuthorizationHeader: false },
      tags: [...new Set(asArray<string>(o.tags).map((t) => str(t).trim()).filter(Boolean))],
      request: { docs: str(o.description), url, method: op.method.toUpperCase(), auth: emptyAuth("inherit"), headers, params, body: emptyBody(), script: {} },
    };
    const req = item.request!;
    if (op.servers?.length) {
      req.vars = { req: serverVars(op.servers[0]).filter((v) => !v.secret).map((v) => ({ name: v.name, value: v.value, enabled: true, local: false })), res: [] };
    }
    const security = o.security;
    if (Array.isArray(security) && security.every((s) => isObj(s) && !Object.keys(s).length)) req.auth = emptyAuth("none");
    const schemeName = schemeNameOf(security);
    const scheme = getScheme(schemeName);
    const requested = swagger && Array.isArray(security) && isObj(security[0]) && schemeName ? security[0][schemeName] : undefined;
    const auth = authFromScheme(scheme, requested);
    if (auth) {
      req.auth = auth;
      // Bruno also writes an API key into the request itself.
      if (scheme?.type === "apiKey") {
        const entry = { name: str(scheme.name), value: "{{apiKey}}", description: str(scheme.description), enabled: true };
        if (scheme.in === "query") params.push({ ...entry, type: "query" });
        else if (scheme.in === "header" || (!swagger && scheme.in === "cookie")) headers.push(entry);
      }
    }

    const requestBody = r.deref(o.requestBody);
    let bodyMime: string | undefined;
    let bodyContent: Obj | undefined;
    if (isObj(requestBody) && isObj(requestBody.content)) {
      bodyMime = Object.keys(requestBody.content)[0];
      bodyContent = r.deref(requestBody.content[bodyMime!]);
      if (bodyMime && isObj(bodyContent)) req.body = bodyFor(r, bodyMime, bodyContent);
      // The body mode implies a content type (json -> application/json, ...); keep any other one
      // (application/vnd.api+json, text/csv, ...) as a header so the request sends what the API expects.
      const implied = MODE_CONTENT_TYPES[req.body!.mode];
      if (implied && bodyMime && bodyMime.toLowerCase() !== implied && !headers.some((h) => h.name.toLowerCase() === "content-type")) {
        headers.push({ name: "Content-Type", value: bodyMime, enabled: true });
      }
    }

    // Links -> post-response variables.
    const script: string[] = [];
    for (const [status, raw] of Object.entries(isObj(o.responses) ? o.responses : {})) {
      const res = r.deref(raw);
      if (!isObj(res) || !isObj(res.links)) continue;
      script.push(`if (res.status === ${status}) {`);
      for (const linkRaw of Object.values(res.links)) {
        const link = r.deref(linkRaw);
        if (!isObj(link)) continue;
        for (const [param, expression] of Object.entries(isObj(link.parameters) ? link.parameters : {})) {
          script.push(`  bru.setVar('${str(link.operationId)}_${param}', ${runtimeExpressionToScript(str(expression))});`);
        }
      }
      script.push("}");
    }
    if (script.length) req.script = { res: script.join("\n") };

    // Responses -> examples.
    const examples: BExample[] = [];
    const exampleRequest = () => ({ url: req.url, method: req.method, headers: [...(req.headers || [])], params: [...(req.params || [])], body: req.body });
    for (const [status, raw] of Object.entries(isObj(o.responses) ? o.responses : {})) {
      const res = r.deref(raw);
      if (!isObj(res)) continue;
      const code = Number(status);
      const base = { status: Number.isFinite(code) ? code : null, statusText: Number.isFinite(code) ? statusText(code) || null : null };
      const content = isObj(res.content) ? res.content : {};
      if (!Object.keys(content).length) {
        examples.push({ name: `${status} Response`, description: str(res.description), request: exampleRequest(), response: { ...base, headers: [], body: { type: "text", content: "" } } });
        continue;
      }
      for (const [mime, rawMedia] of Object.entries(content)) {
        const media = r.deref(rawMedia);
        if (!isObj(media)) continue;
        const type = exampleBodyType(mime);
        const render = (v: unknown) => (type === "xml" && typeof v === "object" && v !== null ? xmlBody(r, { example: v }) : typeof v === "object" ? JSON.stringify(v, null, 2) : str(v));
        const headersOf = [{ name: "Content-Type", value: mime, enabled: true }];
        if (isObj(media.examples)) {
          for (const [key, exRaw] of Object.entries(media.examples)) {
            const ex = r.deref(exRaw);
            const value = isObj(ex) && ex.value !== undefined ? ex.value : ex;
            examples.push({
              name: str(isObj(ex) ? ex.summary : "") || key || `${status} Response`,
              description: str(isObj(ex) ? ex.description : ""),
              request: exampleRequest(),
              response: { ...base, headers: headersOf, body: { type, content: render(value) } },
            });
          }
        } else {
          const value = media.example !== undefined ? media.example : media.schema ? exampleOf(r, media.schema, "example") : "";
          examples.push({ name: `${status} Response`, description: str(res.description), request: exampleRequest(), response: { ...base, headers: headersOf, body: { type, content: render(value) } } });
        }
      }
    }
    if (examples.length) item.examples = examples;
    return item;
  };

  const tagDocs = new Map<string, string>();
  for (const t of asArray<Obj>(doc.tags)) if (isObj(t) && typeof t.name === "string" && t.description) tagDocs.set(t.name.trim(), str(t.description));

  let items: BItem[];
  const folder = (folderName: string, children: BItem[], docs?: string): BItem => ({
    type: "folder",
    name: folderName,
    root: { meta: { name: folderName }, request: { auth: emptyAuth("inherit") }, ...(docs ? { docs } : {}) },
    items: children,
  });
  if (options.groupBy === "path") {
    interface Group {
      name: string;
      ops: Operation[];
      sub: Map<string, Group>;
    }
    const groups = new Map<string, Group>();
    for (const op of ops) {
      const segments = op.path.split("/").filter(Boolean);
      const top = segments[0] || "Root";
      let g: Group = groups.get(top) ?? { name: top, ops: [], sub: new Map<string, Group>() };
      groups.set(top, g);
      for (const seg of segments.slice(1)) {
        const next: Group = g.sub.get(seg) ?? { name: seg, ops: [], sub: new Map<string, Group>() };
        g.sub.set(seg, next);
        g = next;
      }
      g.ops.push(op);
    }
    const build = (g: Group): BItem[] => {
      const used = new Set<string>();
      return [...g.ops.map((o) => toItem(o, used)), ...[...g.sub.values()].map((s) => folder(s.name, build(s))).filter((f) => f.items!.length)];
    };
    items = [...groups.values()].map((g) => folder(g.name, build(g)));
  } else {
    const groups = new Map<string, Operation[]>();
    const ungrouped: Operation[] = [];
    for (const op of ops) {
      const tag = str(asArray(op.op.tags)[0]).trim();
      if (tag) groups.set(tag, [...(groups.get(tag) || []), op]);
      else ungrouped.push(op);
    }
    const usedTop = new Set<string>();
    items = [
      ...[...groups.entries()].map(([tag, list]) => {
        const used = new Set<string>();
        return folder(tag, list.map((o) => toItem(o, used)), tagDocs.get(tag));
      }),
      ...ungrouped.map((o) => toItem(o, usedTop)),
    ];
  }

  const globalScheme = asArray(doc.security).map((s) => (isObj(s) ? getScheme(Object.keys(s)[0]) : undefined)).find(Boolean);
  const collection: BCollection = {
    name,
    root: { request: { auth: authFromScheme(globalScheme) ?? emptyAuth("none") }, meta: { name }, docs: str(info.description) },
    items,
    environments,
  };
  return brunoToImported(collection, { warnings });
};
