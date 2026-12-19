// Postman Collection v2.0 / v2.1, environments and globals -> OpenCollection. Follows Bruno's
// converter (packages/bruno-converters/src/postman/postman-to-bruno.js and
// postman-env-to-bruno-env.js, https://github.com/usebruno/bruno, MIT License, Copyright (c)
// Anoop M D, Anusree P S and Contributors), with scripts translated by scripts/postmanToBru.ts.

import type { ImportedCollection, ImportedGlobal, ImportFile } from "./types";
import {
  emptyAuth,
  emptyBody,
  type BAuth,
  type BCollection,
  type BEnvironment,
  type BExample,
  type BItem,
  type BKeyValue,
  type BMultipartEntry,
  type BParam,
  type BRequestDefaults,
} from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { postmanScriptToBru } from "./scripts/postmanToBru";
import { asArray, isObj, parseJson, queryParamsOf, str, uniqueName, type Obj } from "./util";

const V2_SCHEMAS = [
  "https://schema.getpostman.com/json/collection/v2.0.0/collection.json",
  "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  "https://schema.postman.com/json/collection/v2.0.0/collection.json",
  "https://schema.postman.com/json/collection/v2.1.0/collection.json",
];

const INVALID_VARIABLE_CHARS = /[^\w-.]/g;

const description = (d: unknown): string => {
  if (!d) return "";
  if (typeof d === "string") return d;
  if (isObj(d) && "content" in d) return str(d.content);
  return "";
};

/** Postman allows numbers etc. where Bruno wants strings. */
const ensureString = (v: unknown, fallback = ""): string => (v === null || v === undefined || v === "" ? fallback : str(v));
const ensureNullable = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : str(v));

const parseStringHeader = (h: string): Obj => {
  const colon = h.indexOf(":");
  return colon < 0 ? { key: h.trim(), value: "" } : { key: h.slice(0, colon).trim(), value: h.slice(colon + 1).trim() };
};

const normalizeHeaders = (headers: unknown): Obj[] => {
  if (!headers) return [];
  if (typeof headers === "string") return headers.split(/\r?\n/).filter(Boolean).map(parseStringHeader);
  return asArray(headers).map((h) => (typeof h === "string" ? parseStringHeader(h) : isObj(h) ? h : {}));
};

const MIME_BY_EXT: Record<string, string> = {
  json: "application/json", xml: "application/xml", txt: "text/plain", html: "text/html", htm: "text/html", csv: "text/csv",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar", js: "text/javascript",
  yaml: "application/yaml", yml: "application/yaml", bin: "application/octet-stream", mp4: "video/mp4", mp3: "audio/mpeg",
};

/** Postman's `file` body has no content type; Bruno infers it from the extension. */
const inferBinaryContentType = (path: string): string => {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (ext && MIME_BY_EXT[ext]) || "application/octet-stream";
};

const constructUrl = (url: unknown): string => {
  if (!url) return "";
  if (typeof url === "string") return url;
  if (!isObj(url)) return "";
  if (typeof url.raw === "string" && url.raw) return url.raw.includes("#") ? url.raw.split("#")[0] : url.raw;
  const host = Array.isArray(url.host) ? url.host.filter(Boolean).join(".") : str(url.host);
  const path = Array.isArray(url.path) ? url.path.join("/") : str(url.path);
  const port = url.port ? `:${url.port}` : "";
  const query = asArray<Obj>(url.query).filter((q) => q && q.key);
  const qs = query.length ? `?${query.map((q) => `${q.key}=${q.value || ""}`).join("&")}` : "";
  return `${url.protocol || "http"}://${host}${port}${path ? `/${path}` : ""}${qs}`;
};

const searchLanguageByHeader = (headers: unknown): string | undefined => {
  for (const h of normalizeHeaders(headers)) {
    if (str(h.key).toLowerCase() === "content-type" && !h.disabled) {
      const v = typeof h.value === "string" ? h.value : "";
      if (/^[\w-]+\/([\w-]+\+)?json/.test(v)) return "json";
      if (/^[\w-]+\/([\w-]+\+)?xml/.test(v)) return "xml";
      return undefined;
    }
  }
  return undefined;
};

const exampleBodyType = (headers: unknown): string => {
  const ct = normalizeHeaders(headers).find((h) => str(h.key).toLowerCase() === "content-type");
  const v = typeof ct?.value === "string" ? ct.value.toLowerCase() : "";
  if (v.includes("application/json")) return "json";
  if (v.includes("application/xml") || v.includes("text/xml")) return "xml";
  if (v.includes("text/html")) return "html";
  return "text";
};

const authValues = (auth: Obj): Obj => {
  const values = auth[str(auth.type)];
  if (Array.isArray(values)) {
    const out: Obj = {};
    for (const kv of values) if (isObj(kv)) out[str(kv.key)] = kv.value;
    return out;
  }
  return isObj(values) ? values : {};
};

/** Postman auth -> Bruno auth. `null` keeps the default (inherit for folders and requests). */
export const processAuth = (auth: unknown, target: { auth?: BAuth }): void => {
  if (!isObj(auth)) return; // collection: no auth; folder/request: inherit
  const type = str(auth.type);
  if (type === "noauth") {
    target.auth = emptyAuth("none");
    return;
  }
  const v = authValues(auth);
  const s = (k: string) => ensureString(v[k]);
  switch (type) {
    case "basic":
      target.auth = { mode: "basic", basic: { username: s("username"), password: s("password") } };
      return;
    case "bearer":
      target.auth = { mode: "bearer", bearer: { token: s("token") } };
      return;
    case "awsv4":
      target.auth = {
        mode: "awsv4",
        awsv4: { accessKeyId: s("accessKey"), secretAccessKey: s("secretKey"), sessionToken: s("sessionToken"), service: s("service"), region: s("region"), profileName: "" },
      };
      return;
    case "apikey":
      target.auth = { mode: "apikey", apikey: { key: s("key"), value: s("value"), placement: v.in === "query" ? "queryparams" : "header" } };
      return;
    case "digest":
      target.auth = { mode: "digest", digest: { username: s("username"), password: s("password") } };
      return;
    case "edgegrid": {
      const max = v.maxBodySize;
      const n = max === null || max === undefined || max === "" ? null : Number(max);
      target.auth = {
        mode: "akamai-edgegrid",
        akamaiEdgegrid: {
          accessToken: s("accessToken"), clientToken: s("clientToken"), clientSecret: s("clientSecret"), nonce: s("nonce"),
          timestamp: s("timestamp"), baseURL: s("baseURL"), headersToSign: s("headersToSign"), maxBodySize: n === null || Number.isNaN(n) ? null : n,
        },
      };
      return;
    }
    case "ntlm":
      target.auth = { mode: "ntlm", ntlm: { username: s("username"), password: s("password"), domain: s("domain") } };
      return;
    case "oauth1":
      target.auth = {
        mode: "oauth1",
        oauth1: {
          consumerKey: s("consumerKey"), consumerSecret: s("consumerSecret"), accessToken: s("token"), accessTokenSecret: s("tokenSecret"),
          callbackUrl: ensureNullable(v.callback), verifier: ensureNullable(v.verifier), signatureMethod: ensureString(v.signatureMethod, "HMAC-SHA1"),
          privateKey: ensureNullable(v.privateKey), privateKeyType: "text", timestamp: ensureNullable(v.timestamp), nonce: ensureNullable(v.nonce),
          version: ensureString(v.version, "1.0"), realm: ensureNullable(v.realm), placement: v.addParamsToHeader === false ? "query" : "header",
          includeBodyHash: v.includeBodyHash === true,
        },
      };
      return;
    case "oauth2": {
      const grantTypes: Record<string, string> = {
        authorization_code_with_pkce: "authorization_code",
        authorization_code: "authorization_code",
        client_credentials: "client_credentials",
        password_credentials: "password",
        implicit: "implicit",
      };
      const pmGrant = s("grant_type");
      const grantType = grantTypes[pmGrant] || "client_credentials";
      const sendIn: Record<string, "headers" | "queryparams" | "body"> = { request_header: "headers", request_url: "queryparams", request_body: "body" };
      const mapParams = (params: unknown) =>
        asArray<Obj>(params).map((p) => ({ name: ensureString(p.key), value: ensureString(p.value), sendIn: sendIn[str(p.send_as)] || "headers", enabled: p.enabled !== false }));
      const additional: NonNullable<NonNullable<BAuth["oauth2"]>["additionalParameters"]> = {};
      if (Array.isArray(v.authRequestParams)) additional.authorization = mapParams(v.authRequestParams);
      if (Array.isArray(v.tokenRequestParams)) additional.token = mapParams(v.tokenRequestParams);
      if (Array.isArray(v.refreshRequestParams)) additional.refresh = mapParams(v.refreshRequestParams);
      const hasAdditional = Object.keys(additional).length > 0;
      if (hasAdditional && grantType === "authorization_code" && !additional.authorization) additional.authorization = [];
      const tokenPlacement = s("addTokenTo") === "queryParams" ? "url" : "header";
      const base = {
        ...(hasAdditional ? { additionalParameters: additional } : {}),
        grantType,
        accessTokenUrl: s("accessTokenUrl"),
        refreshTokenUrl: s("refreshTokenUrl"),
        clientId: s("clientId"),
        clientSecret: s("clientSecret"),
        scope: s("scope"),
        state: s("state"),
        tokenPlacement,
        tokenHeaderPrefix: tokenPlacement === "header" && (v.headerPrefix === null || v.headerPrefix === undefined) ? "Bearer" : s("headerPrefix"),
        tokenQueryKey: "access_token",
        credentialsPlacement: s("client_authentication") === "body" ? "body" : "basic_auth_header",
        credentialsId: s("tokenName"),
      };
      switch (pmGrant) {
        case "authorization_code":
        case "authorization_code_with_pkce":
          target.auth = {
            mode: "oauth2",
            oauth2: { ...base, authorizationUrl: s("authUrl"), callbackUrl: s("redirect_uri"), pkce: pmGrant === "authorization_code_with_pkce" },
          };
          return;
        case "password_credentials":
          target.auth = { mode: "oauth2", oauth2: { ...base, username: s("username"), password: s("password") } };
          return;
        case "implicit":
          target.auth = { mode: "oauth2", oauth2: { ...base, authorizationUrl: s("authUrl"), callbackUrl: s("redirect_uri") } };
          return;
        default:
          target.auth = { mode: "oauth2", oauth2: base };
          return;
      }
    }
    default:
      target.auth = emptyAuth("none");
  }
};

interface Ctx {
  warnings: string[];
  translate: boolean;
}

const scriptsFromEvents = (events: unknown, target: BRequestDefaults, where: string, ctx: Ctx) => {
  for (const event of asArray<Obj>(events)) {
    const script = isObj(event.script) ? event.script : undefined;
    if (!script?.exec) continue;
    const exec = script.exec as string | string[];
    const empty = Array.isArray(exec) ? exec.length === 0 : !exec;
    const code = empty ? "" : ctx.translate ? postmanScriptToBru(exec, where, ctx.warnings) : Array.isArray(exec) ? exec.join("\n") : exec;
    if (event.listen === "prerequest") target.script = { ...target.script, req: code };
    if (event.listen === "test") target.script = { ...target.script, res: code };
  }
};

const multipartEntries = (formdata: unknown): BMultipartEntry[] =>
  asArray<Obj>(formdata)
    .filter((p) => !(p.key == null && p.value == null))
    .map((p) => {
      const isFile = p.type === "file" || (p.type === "default" && !!p.src);
      const value = isFile
        ? Array.isArray(p.src) ? (p.src as string[]) : p.src ? [str(p.src)] : []
        : Array.isArray(p.value) ? p.value.join("") : ensureString(p.value);
      return {
        type: isFile ? "file" : "text",
        name: ensureString(p.key),
        value,
        description: description(p.description),
        enabled: !p.disabled,
        ...(p.contentType ? { contentType: str(p.contentType) } : {}),
      } as BMultipartEntry;
    });

const urlencodedEntries = (urlencoded: unknown): BKeyValue[] =>
  asArray<Obj>(urlencoded)
    .filter((p) => !(p.key == null && p.value == null))
    .map((p) => ({ name: ensureString(p.key), value: ensureString(p.value), description: description(p.description), enabled: !p.disabled }));

const headerEntries = (headers: unknown): BKeyValue[] =>
  normalizeHeaders(headers)
    .filter((h) => !(h.key == null && h.value == null))
    .map((h) => ({ name: ensureString(h.key), value: ensureString(h.value), description: description(h.description), enabled: !h.disabled }));

const paramEntries = (url: unknown): BParam[] => {
  if (typeof url === "string") return queryParamsOf(url);
  if (!isObj(url)) return [];
  const params: BParam[] = asArray<Obj>(url.query)
    .filter((p) => !(p.key == null && p.value == null))
    .map((p) => ({ name: ensureString(p.key), value: ensureString(p.value), description: description(p.description), type: "query", enabled: !p.disabled }));
  for (const p of asArray<Obj>(url.variable)) {
    if (!p.key) continue;
    params.push({ name: ensureString(p.key), value: ensureString(p.value), description: description(p.description), type: "path", enabled: true });
  }
  return params;
};

const bodyFrom = (body: unknown, headers: unknown) => {
  const out = emptyBody();
  if (!isObj(body)) return out;
  switch (body.mode) {
    case "formdata":
      out.mode = "multipartForm";
      out.multipartForm = multipartEntries(body.formdata);
      break;
    case "urlencoded":
      out.mode = "formUrlEncoded";
      out.formUrlEncoded = urlencodedEntries(body.urlencoded);
      break;
    case "raw": {
      const options = isObj(body.options) && isObj(body.options.raw) ? body.options.raw : {};
      const language = (options.language as string | undefined) || searchLanguageByHeader(headers);
      const raw = body.raw as string;
      if (language === "json") {
        out.mode = "json";
        out.json = raw;
      } else if (language === "xml") {
        out.mode = "xml";
        out.xml = raw;
      } else {
        out.mode = "text";
        out.text = raw;
      }
      break;
    }
    case "file": {
      const filePath = ensureString(isObj(body.file) ? body.file.src : undefined);
      out.mode = "file";
      out.file = [{ selected: true, filePath, contentType: inferBinaryContentType(filePath) }];
      break;
    }
  }
  return out;
};

const parseGraphql = (source: unknown): { query: string; variables: string } => {
  try {
    const g = (typeof source === "string" ? JSON.parse(source) : source) as Obj;
    return {
      query: g.query !== undefined && g.query !== "" ? str(g.query) : "",
      variables: g.variables !== undefined && g.variables !== "" ? (typeof g.variables === "string" ? g.variables : JSON.stringify(g.variables, null, 2)) : "",
    };
  } catch {
    return { query: "", variables: "" };
  }
};

const exampleFrom = (response: Obj, index: number, method: string): BExample => {
  const sanitized = str(response.name).replace(/\r?\n/g, " ").trim();
  const original = isObj(response.originalRequest) ? response.originalRequest : {};
  return {
    name: sanitized || `Example ${index + 1}`,
    description: "",
    request: {
      url: constructUrl(original.url),
      method: typeof original.method === "string" ? original.method.toUpperCase() : method,
      headers: headerEntries(original.header),
      params: paramEntries(original.url),
      body: bodyFrom(original.body, original.header ?? []),
    },
    response: {
      status: (response.code as number) || null,
      statusText: str(response.status),
      headers: normalizeHeaders(response.header)
        .filter((h) => !(h.key == null && h.value == null))
        .map((h) => ({ name: ensureString(h.key), value: ensureString(h.value), enabled: true })),
      body: { type: exampleBodyType(response.header), content: response.body || "" },
    },
  };
};

const requestItem = (i: Obj, name: string, seq: number, path: string, ctx: Ctx): BItem | null => {
  const req = isObj(i.request) ? i.request : typeof i.request === "string" ? { url: i.request, method: "GET" } : {};
  const rawMethod = req.method ?? (typeof i.request === "string" ? "GET" : undefined);
  if (typeof rawMethod !== "string" || !rawMethod.trim()) {
    ctx.warnings.push(`${path}：请求缺少方法，已跳过。`);
    return null;
  }
  const method = rawMethod.toUpperCase();
  const behavior = isObj(i.protocolProfileBehavior) ? i.protocolProfileBehavior : {};
  const settings: Record<string, unknown> = {
    encodeUrl: behavior.disableUrlEncoding !== true,
    forwardAuthorizationHeader: (behavior.followAuthorizationHeader as boolean | undefined) ?? false,
  };
  if (behavior.followRedirects !== undefined) settings.followRedirects = behavior.followRedirects;
  const maxRedirects = behavior.maxRedirects;
  if (typeof maxRedirects === "number" && Number.isFinite(maxRedirects) && maxRedirects >= 0) settings.maxRedirects = Math.trunc(maxRedirects);
  else if (maxRedirects !== undefined) ctx.warnings.push(`${path}：maxRedirects 无效，已忽略。`);
  if (isObj(behavior.disabledSystemHeaders)) {
    const omit = Object.entries(behavior.disabledSystemHeaders).filter(([, v]) => v === true).map(([k]) => k.trim()).filter(Boolean);
    if (omit.length) settings.omitHeaders = omit;
  }

  const item: BItem = {
    type: "http-request",
    name,
    seq,
    settings,
    request: {
      url: constructUrl(req.url),
      method,
      auth: emptyAuth("inherit"),
      headers: headerEntries(req.header),
      params: paramEntries(req.url),
      body: bodyFrom(req.body, req.header),
      docs: description(req.description),
    },
  };
  const r = item.request!;
  if (i.event) scriptsFromEvents(i.event, r, path, ctx);
  if (isObj(req.body) && req.body.mode === "graphql") {
    item.type = "graphql-request";
    r.body = { ...emptyBody(), mode: "graphql", graphql: parseGraphql(req.body.graphql) };
  }
  processAuth(req.auth, r);
  if (Array.isArray(i.response)) item.examples = (i.response as Obj[]).map((res, n) => exampleFrom(isObj(res) ? res : {}, n, method));
  return item;
};

/** Lets the Collection v3 importer place items Postman v2 has no shape for (gRPC, WebSocket). */
export const BRUNO_ITEM = "__brunoItem";

const importItems = (items: unknown, parentPath: string, ctx: Ctx): BItem[] => {
  const out: BItem[] = [];
  const folderNames = new Set<string>();
  const requestNames = new Set<string>();
  asArray(items).forEach((i, index) => {
    const label = isObj(i) && typeof i.name === "string" && i.name ? i.name : `Item ${index + 1}`;
    const path = parentPath ? `${parentPath} / ${label}` : label;
    if (!isObj(i)) {
      ctx.warnings.push(`${path}：条目格式不正确，已跳过。`);
      return;
    }
    if (isObj(i[BRUNO_ITEM])) {
      const item = i[BRUNO_ITEM] as unknown as BItem;
      out.push({ ...item, name: uniqueName(item.name, requestNames), seq: index + 1 });
      return;
    }
    if (!i.request) {
      const name = uniqueName(str(i.name) || "Untitled Folder", folderNames);
      const root: BItem["root"] = {
        docs: description(i.description),
        meta: { name },
        request: { auth: emptyAuth("inherit"), headers: [], script: {}, tests: "", vars: {} },
      };
      processAuth(i.auth, root.request!);
      const folder: BItem = { type: "folder", name, seq: index + 1, root, items: importItems(i.item, path, ctx) };
      if (i.event) scriptsFromEvents(i.event, root.request!, path, ctx);
      out.push(folder);
      return;
    }
    const name = uniqueName(str(i.name) || "Untitled Request", requestNames);
    const item = requestItem(i, name, index + 1, path, ctx);
    if (item) out.push(item);
  });
  return out;
};

/** Postman environment / globals JSON -> Bruno environment (Bruno's postmanToBrunoEnvironment). */
export const postmanEnvironmentToBruno = (env: unknown): BEnvironment => {
  const e = isObj(env) ? env : {};
  return {
    name: str(e.name) || "Untitled Environment",
    variables: asArray<Obj>(e.values)
      .filter((v) => !(v.key == null && v.value == null))
      .map((v) => ({
        name: str(v.key).replace(INVALID_VARIABLE_CHARS, "_"),
        value: v.value ?? "",
        enabled: (v.enabled as boolean | undefined) ?? true,
        secret: v.type === "secret",
      })),
  };
};

export const isPostmanCollection = (json: unknown): boolean => {
  if (!isObj(json)) return false;
  const c = isObj(json.collection) && isObj(json.collection.info) ? json.collection : json;
  const info = isObj(c.info) ? c.info : undefined;
  return !!info && (V2_SCHEMAS.includes(str(info.schema)) || (/postman/.test(str(info.schema)) && /v2\.[01]/.test(str(info.schema))) || (!info.schema && Array.isArray(c.item) && "_postman_id" in info));
};

export const isPostmanEnvironment = (json: unknown): boolean =>
  isObj(json) && Array.isArray(json.values) && (json._postman_variable_scope === "environment" || (typeof json.name === "string" && json._postman_variable_scope === undefined && !("info" in json)));

export const isPostmanGlobals = (json: unknown): boolean => isObj(json) && Array.isArray(json.values) && json._postman_variable_scope === "globals";

export interface PostmanImportOptions {
  /** Already converted environments (Collection v3). */
  brunoEnvironments?: BEnvironment[];
  /** Keep scripts as Postman wrote them instead of translating `pm.*` to `bru.*`. */
  preserveScripts?: boolean;
  environments?: unknown[];
  globals?: unknown;
}

/** Postman collection v2.0 / v2.1 JSON (with environments and globals) -> collection. */
export const postmanToCollection = (json: unknown, options: PostmanImportOptions = {}, extraWarnings: string[] = []): ImportedCollection => {
  if (!isObj(json)) throw new Error("不是 Postman 集合");
  const c = isObj(json.collection) && isObj(json.collection.info) ? json.collection : json;
  const info = isObj(c.info) ? c.info : undefined;
  if (!info) throw new Error("不是 Postman 集合");
  const schema = str(info.schema);
  if (schema && !V2_SCHEMAS.includes(schema) && !/v2\.[01]\.\d/.test(schema)) {
    throw new Error("只支持 Postman Collection v2.0 和 v2.1");
  }
  const warnings: string[] = [...extraWarnings];
  const ctx: Ctx = { warnings, translate: !options.preserveScripts };
  const name = str(info.name) || "Untitled Collection";
  const rootRequest: BRequestDefaults = { auth: emptyAuth("none"), headers: [], script: {}, tests: "", vars: {} };
  if (c.event) scriptsFromEvents(c.event, rootRequest, "集合", ctx);
  if (Array.isArray(c.variable)) {
    rootRequest.vars = {
      req: (c.variable as Obj[])
        .filter((v) => isObj(v) && !(v.key == null && v.value == null))
        .map((v) => ({
          name: str(v.key).replace(INVALID_VARIABLE_CHARS, "_"),
          value: v.value == null ? "" : typeof v.value === "string" ? v.value : JSON.stringify(v.value),
          enabled: !v.disabled,
        })),
    };
  }
  processAuth(c.auth, rootRequest);
  const collection: BCollection = {
    name,
    root: { docs: description(info.description), meta: { name }, request: rootRequest },
    items: importItems(c.item, "", ctx),
    environments: [...(options.environments || []).map(postmanEnvironmentToBruno), ...(options.brunoEnvironments || [])],
  };
  let globals: ImportedGlobal[] | undefined;
  if (options.globals) {
    globals = postmanEnvironmentToBruno(options.globals).variables.map((v) => ({
      name: v.name,
      value: typeof v.value === "string" ? v.value : JSON.stringify(v.value),
      ...(v.secret ? { secret: true } : {}),
      ...(v.enabled === false ? { disabled: true } : {}),
    }));
  }
  return brunoToImported(collection, { warnings, globals });
};

/** Several dropped files: one collection plus any environment and globals exports. */
export const postmanFilesToCollection = (files: ImportFile[], options: Omit<PostmanImportOptions, "environments" | "globals"> = {}): ImportedCollection => {
  let collection: unknown;
  const environments: unknown[] = [];
  let globals: unknown;
  for (const f of files) {
    const json = parseJson(f.text);
    if (isPostmanCollection(json)) collection ??= json;
    else if (isPostmanGlobals(json)) globals = json;
    else if (isPostmanEnvironment(json)) environments.push(json);
  }
  if (!collection) {
    if (environments.length || globals) return postmanEnvironmentsToCollection(environments, globals);
    throw new Error("没有找到 Postman 集合文件");
  }
  return postmanToCollection(collection, { ...options, environments, globals });
};

/**
 * Postman environment (and globals) exports without a collection: only environments, which an
 * import into an open collection adds to it (`environmentsOnly`: no folder is made).
 */
export const postmanEnvironmentsToCollection = (environments: unknown[], globals?: unknown): ImportedCollection => {
  const envs = environments.map(postmanEnvironmentToBruno);
  const name = envs.length === 1 ? envs[0].name : envs.length ? "Postman environments" : "Postman globals";
  const collection: BCollection = { name, root: { meta: { name }, request: { auth: emptyAuth("none"), headers: [], script: {}, tests: "", vars: {} } }, items: [], environments: envs };
  let globalVars: ImportedGlobal[] | undefined;
  if (globals) {
    globalVars = postmanEnvironmentToBruno(globals).variables.map((v) => ({
      name: v.name,
      value: typeof v.value === "string" ? v.value : JSON.stringify(v.value),
      ...(v.secret ? { secret: true } : {}),
      ...(v.enabled === false ? { disabled: true } : {}),
    }));
  }
  return { ...brunoToImported(collection, { globals: globalVars }), environmentsOnly: true };
};
