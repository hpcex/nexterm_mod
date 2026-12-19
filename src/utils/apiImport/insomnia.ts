// Insomnia v4 export (JSON) and v5 collection (YAML) -> collection. Follows Bruno's converter
// (packages/bruno-converters/src/insomnia, https://github.com/usebruno/bruno, MIT License,
// Copyright (c) Anoop M D, Anusree P S and Contributors) for requests, bodies and environments
// (`{{ _.a.b }}` -> `{{a.b}}`, environment data flattened to dotted names, sub-environments merged
// over the base one), and also brings over folder auth / headers / variables, scripts (the
// `insomnia.*` API is Postman's, translated to Bruno's), gRPC and WebSocket requests, and the
// template tags that have a Bruno equivalent.

import { parse as parseYaml } from "yaml";
import type { ImportedCollection } from "./types";
import { emptyAuth, emptyBody, type BAuth, type BBody, type BCollection, type BEnvironment, type BItem, type BKeyValue, type BRequestDefaults, type BVariable } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { postmanScriptToBru } from "./scripts/postmanToBru";
import { joinTokens, prevSignificant, tokenizeJs } from "./scripts/jsTokens";
import { asArray, isObj, parseFormUrlEncoded, parseJson, str, uniqueName, type Obj } from "./util";

const FAKER_TAG = /\{%\s*faker\s+['"](\w+)['"]\s*%\}/g;

/** `{{ _.a }}` -> `{{a}}` and the template tags Bruno has a dynamic variable for. */
const normalizeTemplate = (value: unknown, where: string, warnings: string[]): string => {
  let v = str(value);
  v = v.replace(/\{\{\s*(?:_\.)?([^{}%]+?)\s*\}\}/g, (_m, name: string) => `{{${name.replace(/\s+/g, "")}}}`);
  v = v.replace(/\{%\s*uuid(?:\s+['"]v[14]['"])?\s*%\}/g, "{{$guid}}");
  v = v.replace(/\{%\s*now\s+['"](iso-8601|unix|millis)['"][^%]*%\}/g, (m, kind: string) =>
    kind === "iso-8601" ? "{{$isoTimestamp}}" : kind === "unix" ? "{{$timestamp}}" : m,
  );
  v = v.replace(FAKER_TAG, (_m, name: string) => `{{$${name}}}`);
  const left = v.match(/\{%\s*([\w-]+)/g);
  if (left) {
    const tags = [...new Set(left.map((t) => t.replace(/^\{%\s*/, "")))];
    warnings.push(`${where}：Insomnia 模板标签 ${tags.join("、")} 无法转换，已原样保留。`);
  }
  return v;
};

/** `insomnia.x` -> `pm.x`, then Postman -> Bruno. */
const translateScript = (code: unknown, where: string, warnings: string[]): string => {
  const text = str(code);
  if (!text.trim()) return "";
  const tokens = tokenizeJs(text);
  const renamed = tokens.map((t, i) => {
    if (t.type !== "ident" || t.text !== "insomnia") return t;
    const p = prevSignificant(tokens, i);
    return p >= 0 && (tokens[p].text === "." || tokens[p].text === "?.") ? t : { ...t, text: "pm" };
  });
  return postmanScriptToBru(joinTokens(renamed), where, warnings);
};

const flatten = (data: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> => {
  if (isObj(data)) {
    for (const [k, v] of Object.entries(data)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (isObj(v)) flatten(v, key, out);
      else out[key] = v;
    }
  }
  return out;
};

const toEnv = (name: string, data: Record<string, unknown>, color?: unknown): BEnvironment => ({
  name,
  ...(typeof color === "string" && color ? { color } : {}),
  variables: Object.entries(data).map(([k, v]) => ({ name: k, value: Array.isArray(v) ? JSON.stringify(v) : String(v), enabled: true, secret: false })),
});

const authFrom = (a: unknown, where: string, warnings: string[]): BAuth | undefined => {
  if (!isObj(a) || !a.type) return undefined;
  const n = (v: unknown) => normalizeTemplate(v, where, warnings);
  if (a.disabled === true) return emptyAuth("none");
  switch (str(a.type)) {
    case "none":
      return emptyAuth("none");
    case "inherit":
      return emptyAuth("inherit");
    case "basic":
      return { mode: "basic", basic: { username: n(a.username), password: n(a.password) } };
    case "bearer":
      if (a.prefix && str(a.prefix) !== "Bearer") warnings.push(`${where}：Bearer 认证的前缀“${str(a.prefix)}”无法保留。`);
      return { mode: "bearer", bearer: { token: n(a.token) } };
    case "digest":
      return { mode: "digest", digest: { username: n(a.username), password: n(a.password) } };
    case "ntlm": {
      const user = n(a.username);
      const slash = user.indexOf("\\");
      return { mode: "ntlm", ntlm: { username: slash >= 0 ? user.slice(slash + 1) : user, password: n(a.password), domain: slash >= 0 ? user.slice(0, slash) : "" } };
    }
    case "apikey":
      if (a.addTo === "cookie") warnings.push(`${where}：API Key 放在 Cookie 中的方式不支持，已改为请求头。`);
      return { mode: "apikey", apikey: { key: n(a.key), value: n(a.value), placement: a.addTo === "queryParams" ? "queryparams" : "header" } };
    case "iam":
      return { mode: "awsv4", awsv4: { accessKeyId: n(a.accessKeyId), secretAccessKey: n(a.secretAccessKey), sessionToken: n(a.sessionToken), service: n(a.service), region: n(a.region), profileName: "" } };
    case "oauth1":
      return {
        mode: "oauth1",
        oauth1: {
          consumerKey: n(a.consumerKey), consumerSecret: n(a.consumerSecret), accessToken: n(a.tokenKey), accessTokenSecret: n(a.tokenSecret),
          callbackUrl: a.callback ? n(a.callback) : null, verifier: a.verifier ? n(a.verifier) : null, signatureMethod: str(a.signatureMethod) || "HMAC-SHA1",
          privateKey: a.privateKey ? n(a.privateKey) : null, privateKeyType: "text", timestamp: a.timestamp ? n(a.timestamp) : null, nonce: a.nonce ? n(a.nonce) : null,
          version: str(a.version) || "1.0", realm: a.realm ? n(a.realm) : null, placement: "header", includeBodyHash: false,
        },
      };
    case "oauth2": {
      const grant = str(a.grantType) || "authorization_code";
      return {
        mode: "oauth2",
        oauth2: {
          grantType: ["authorization_code", "client_credentials", "password", "implicit"].includes(grant) ? grant : "authorization_code",
          accessTokenUrl: n(a.accessTokenUrl), authorizationUrl: n(a.authorizationUrl), callbackUrl: n(a.redirectUrl), clientId: n(a.clientId),
          clientSecret: n(a.clientSecret), scope: n(a.scope), state: n(a.state), username: n(a.username), password: n(a.password),
          pkce: a.usePkce === true, credentialsPlacement: a.credentialsInBody ? "body" : "basic_auth_header", tokenPlacement: "header",
          tokenHeaderPrefix: str(a.tokenPrefix) || "Bearer", refreshTokenUrl: "",
        },
      };
    }
    default:
      warnings.push(`${where}：不支持 Insomnia 的 ${str(a.type)} 认证，已改为继承。`);
      return emptyAuth("inherit");
  }
};

const keyValues = (list: unknown, where: string, warnings: string[]): BKeyValue[] =>
  asArray<Obj>(list)
    .filter((p) => isObj(p) && (p.name !== undefined || p.value !== undefined))
    .map((p) => ({ name: normalizeTemplate(p.name, where, warnings), value: normalizeTemplate(p.value, where, warnings), enabled: !p.disabled, ...(p.description ? { description: str(p.description) } : {}) }));

const bodyFrom = (body: unknown, where: string, warnings: string[]): { body: BBody; graphql: boolean } => {
  const out = emptyBody();
  if (!isObj(body)) return { body: out, graphql: false };
  const mimeRaw = str(body.mimeType);
  const mime = mimeRaw.split(";")[0].trim().toLowerCase();
  const text = normalizeTemplate(body.text, where, warnings);
  if (mime === "application/graphql") {
    const g = parseJson(str(body.text)) as Obj | undefined;
    out.mode = "graphql";
    out.graphql = {
      query: g ? normalizeTemplate(g.query, where, warnings) : "",
      variables: g && g.variables !== undefined ? JSON.stringify(g.variables, null, 2) : "",
    };
    return { body: out, graphql: true };
  }
  if (/json/.test(mime)) {
    out.mode = "json";
    out.json = text;
  } else if (mime === "application/x-www-form-urlencoded") {
    out.mode = "formUrlEncoded";
    out.formUrlEncoded = Array.isArray(body.params) ? keyValues(body.params, where, warnings) : parseFormUrlEncoded(text);
  } else if (mime === "multipart/form-data") {
    out.mode = "multipartForm";
    out.multipartForm = asArray<Obj>(body.params).map((p) =>
      p.type === "file"
        ? { type: "file" as const, name: normalizeTemplate(p.name, where, warnings), value: p.fileName ? [str(p.fileName)] : [], enabled: !p.disabled }
        : { type: "text" as const, name: normalizeTemplate(p.name, where, warnings), value: normalizeTemplate(p.value, where, warnings), enabled: !p.disabled },
    );
  } else if (/xml/.test(mime)) {
    out.mode = "xml";
    out.xml = text;
  } else if (body.fileName) {
    out.mode = "file";
    out.file = [{ filePath: str(body.fileName), contentType: mimeRaw, selected: true }];
  } else if (mime === "text/plain" || text) {
    out.mode = "text";
    out.text = text;
  }
  return { body: out, graphql: false };
};

/** A request in either format (v5 keeps scripts and settings in sub-objects). */
const requestItem = (r: Obj, name: string, where: string, inherit: boolean, warnings: string[]): BItem | null => {
  const url = normalizeTemplate(r.url, where, warnings);
  const docs = str(r.description ?? (isObj(r.meta) ? r.meta.description : ""));
  const auth = authFrom(r.authentication, where, warnings) ?? emptyAuth(inherit ? "inherit" : "none");
  const headers = keyValues(r.headers, where, warnings);
  const kind = str(r._type);
  if (kind === "grpc_request" || r.protoMethodName !== undefined) {
    const method = str(r.protoMethodName);
    let grpcUrl = url;
    if (grpcUrl && !/^[a-z]+:\/\//i.test(grpcUrl) && !grpcUrl.startsWith("{{")) grpcUrl = `grpc://${grpcUrl}`;
    warnings.push(`${where}：gRPC 请求的 proto 文件需要在请求默认设置中重新指定。`);
    return {
      type: "grpc-request",
      name,
      request: {
        url: grpcUrl,
        method: method && !method.startsWith("/") ? `/${method}` : method,
        auth,
        headers: keyValues(r.metadata, where, warnings),
        body: { ...emptyBody(), mode: "grpc", grpc: [{ name: "message 1", content: isObj(r.body) ? normalizeTemplate(r.body.text, where, warnings) : "{}" }] },
        docs,
      },
    };
  }
  if (kind === "websocket_request" || (!r.method && /^wss?:\/\//i.test(url))) {
    return { type: "ws-request", name, settings: { timeout: 0, keepAliveInterval: 0 }, request: { url, method: "", auth, headers, body: { ...emptyBody(), mode: "ws", ws: [] }, docs } };
  }
  if (!r.method) return null;
  const { body, graphql } = bodyFrom(r.body, where, warnings);
  const settings = isObj(r.settings) ? r.settings : {};
  const scripts = isObj(r.scripts) ? r.scripts : {};
  const encodeUrl = settings.encodeUrl !== false && r.settingEncodeUrl !== false;
  const follow = settings.followRedirects ?? r.settingFollowRedirects;
  const item: BItem = {
    type: graphql ? "graphql-request" : "http-request",
    name,
    settings: { encodeUrl, forwardAuthorizationHeader: false, ...(follow === "off" ? { followRedirects: false } : follow === "on" ? { followRedirects: true } : {}) },
    request: {
      url,
      method: str(r.method).toUpperCase(),
      auth,
      headers,
      params: [
        ...keyValues(r.parameters, where, warnings).map((p) => ({ ...p, type: "query" as const })),
        ...keyValues(r.pathParameters, where, warnings).map((p) => ({ ...p, type: "path" as const, enabled: true })),
      ],
      body,
      docs,
      script: {
        req: translateScript(scripts.preRequest ?? r.preRequestScript, where, warnings),
        res: translateScript(scripts.afterResponse ?? r.afterResponseScript, where, warnings),
      },
    },
  };
  return item;
};

const folderRoot = (f: Obj, name: string, where: string, warnings: string[]): NonNullable<BItem["root"]> => {
  const request: BRequestDefaults = { auth: authFrom(f.authentication, where, warnings) ?? emptyAuth("inherit") };
  const headers = keyValues(f.headers, where, warnings);
  if (headers.length) request.headers = headers;
  const vars: BVariable[] = Object.entries(flatten(f.environment)).map(([k, v]) => ({ name: k, value: str(v), enabled: true }));
  if (vars.length) request.vars = { req: vars };
  const scripts = isObj(f.scripts) ? f.scripts : {};
  const req = translateScript(scripts.preRequest ?? f.preRequestScript, where, warnings);
  const res = translateScript(scripts.afterResponse ?? f.afterResponseScript, where, warnings);
  if (req || res) request.script = { req, res };
  const docs = str(f.description ?? (isObj(f.meta) ? f.meta.description : ""));
  return { meta: { name }, request, ...(docs ? { docs } : {}) };
};

const hasAuth = (f: Obj) => isObj(f.authentication) && !!f.authentication.type && f.authentication.type !== "none";

const sortKey = (r: Obj): number => {
  const k = r.metaSortKey ?? (isObj(r.meta) ? r.meta.sortKey : undefined);
  return typeof k === "number" ? k : Number.POSITIVE_INFINITY;
};

const v4Collection = (data: Obj, warnings: string[]): BCollection => {
  const resources = asArray<Obj>(data.resources).filter(isObj);
  const workspace = resources.find((r) => r._type === "workspace");
  if (!workspace) throw new Error("Insomnia 导出中没有工作区");
  const name = str(workspace.name) || "Untitled Collection";
  const KINDS = ["request", "request_group", "grpc_request", "websocket_request"];
  const build = (parentId: unknown, path: string, inherit: boolean): BItem[] => {
    const children = resources.filter((r) => r.parentId === parentId && KINDS.includes(str(r._type)));
    const stable = children.map((c, i) => ({ c, i })).sort((a, b) => sortKey(a.c) - sortKey(b.c) || a.i - b.i).map((x) => x.c);
    const folderNames = new Set<string>();
    const requestNames = new Set<string>();
    const out: BItem[] = [];
    for (const r of stable) {
      if (r._type === "request_group") {
        const fname = uniqueName(str(r.name) || "Untitled Folder", folderNames);
        const where = path ? `${path} / ${fname}` : fname;
        out.push({ type: "folder", name: fname, root: folderRoot(r, fname, where, warnings), items: build(r._id, where, inherit || hasAuth(r)) });
      } else {
        const rname = uniqueName(str(r.name) || "Untitled Request", requestNames);
        const item = requestItem(r, rname, path ? `${path} / ${rname}` : rname, inherit, warnings);
        if (item) out.push(item);
      }
    }
    return out;
  };
  const items = build(workspace._id, "", false);
  const envs = resources.filter((r) => r._type === "environment");
  const base = envs.find((e) => e.parentId === workspace._id);
  const baseFlat = flatten(base?.data);
  const environments: BEnvironment[] = [];
  if (base) environments.push(toEnv(str(base.name) || "Base Environment", baseFlat, base.color));
  envs
    .filter((e) => e !== base)
    .forEach((e, i) => environments.push(toEnv(str(e.name).trim() || `Environment ${i + 1}`, { ...baseFlat, ...flatten(e.data) }, e.color)));
  return { name, items, environments, root: { meta: { name }, docs: str(workspace.description) } };
};

const v5Collection = (data: Obj, warnings: string[]): BCollection => {
  const name = str(data.name) || "Untitled Collection";
  const build = (list: unknown, path: string, inherit: boolean): BItem[] => {
    const entries = asArray<Obj>(list).filter(isObj);
    const stable = entries.map((c, i) => ({ c, i })).sort((a, b) => sortKey(a.c) - sortKey(b.c) || a.i - b.i).map((x) => x.c);
    const folderNames = new Set<string>();
    const requestNames = new Set<string>();
    const out: BItem[] = [];
    for (const r of stable) {
      if (Array.isArray(r.children)) {
        const fname = uniqueName(str(r.name) || "Untitled Folder", folderNames);
        const where = path ? `${path} / ${fname}` : fname;
        out.push({ type: "folder", name: fname, root: folderRoot(r, fname, where, warnings), items: build(r.children, where, inherit || hasAuth(r)) });
      } else {
        const rname = uniqueName(str(r.name) || "Untitled Request", requestNames);
        const item = requestItem(r, rname, path ? `${path} / ${rname}` : rname, inherit, warnings);
        if (item) out.push(item);
      }
    }
    return out;
  };
  const environments: BEnvironment[] = [];
  const baseEnv = isObj(data.environments) ? data.environments : undefined;
  if (baseEnv) {
    const baseFlat = flatten(baseEnv.data);
    environments.push(toEnv(str(baseEnv.name).trim() || "Environment 1", baseFlat, baseEnv.color));
    asArray<Obj>(baseEnv.subEnvironments).forEach((sub, i) => {
      environments.push(toEnv(str(sub.name).trim() || `Environment ${i + 2}`, { ...baseFlat, ...flatten(sub.data) }, sub.color));
    });
  }
  const meta = isObj(data.meta) ? data.meta : {};
  return { name, items: build(data.collection, "", false), environments, root: { meta: { name }, docs: str(meta.description) } };
};

export const parseInsomnia = (input: string | unknown): Obj => {
  if (isObj(input)) return input;
  const text = str(input).replace(/^﻿/, "");
  const doc = /^\s*[{[]/.test(text) ? parseJson(text) : parseYaml(text);
  if (!isObj(doc)) throw new Error("不是 Insomnia 导出文件");
  return doc;
};

export const isInsomnia = (doc: unknown): boolean =>
  isObj(doc) && ((doc._type === "export" && Array.isArray(doc.resources)) || str(doc.type).startsWith("collection.insomnia.rest/") || (Array.isArray(doc.resources) && (doc.resources as Obj[]).some((r) => isObj(r) && r._type === "workspace")));

/** Insomnia v4 JSON export or v5 YAML collection -> collection. */
export const insomniaToCollection = (input: string | unknown): ImportedCollection => {
  const doc = parseInsomnia(input);
  const warnings: string[] = [];
  let col: BCollection;
  if (str(doc.type).startsWith("collection.insomnia.rest/5")) col = v5Collection(doc, warnings);
  else if (Array.isArray(doc.resources)) col = v4Collection(doc, warnings);
  else throw new Error("不是 Insomnia v4 / v5 导出文件");
  return brunoToImported(col, { warnings });
};
