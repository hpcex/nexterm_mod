// Bruno `.bru` collections (bruno.json, collection.bru, folder.bru, environments/*.bru, one .bru
// per request) -> collection. The block syntax and its meaning follow @usebruno/lang
// (v2/src/bruToJson.js, collectionBruToJson.js, envToJson.js) and the mapping to Bruno's model
// follows bruno-filestore (src/formats/bru), https://github.com/usebruno/bruno, MIT License,
// Copyright (c) Anoop M D, Anusree P S and Contributors. The model then becomes OpenCollection the
// way Bruno writes a yml collection, so converting here gives the files Bruno would write.

import type { ImportedCollection, ImportFile } from "./types";
import {
  emptyBody,
  type BAuth,
  type BBody,
  type BCollection,
  type BConfig,
  type BEnvironment,
  type BFolderRoot,
  type BItem,
  type BKeyValue,
  type BMultipartEntry,
  type BOAuth2AdditionalParam,
  type BParam,
  type BRequest,
  type BRequestDefaults,
  type BVariable,
} from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { isObj, parseJson, str, type Obj } from "./util";

// --- block syntax ---------------------------------------------------------------------------------

interface Annotation {
  name: string;
  value?: string;
}

export interface BruPair {
  key: string;
  value: string | string[];
  annotations: Annotation[];
}

export interface BruBlock {
  name: string;
  pairs?: BruPair[];
  text?: string;
  list?: string[];
}

const TEXT_BLOCKS = /^(?:body|body:json|body:text|body:xml|body:sparql|body:graphql|body:graphql:vars|script:[\w:-]+|tests|docs|example)$/;

const outdent = (lines: string[], spaces = 2): string => lines.map((l) => l.replace(new RegExp(`^ {${spaces}}`), "")).join("\n");

const unescapeDoubleQuoted = (v: string) =>
  v.replace(/\\(r|n|t|"|\\)/g, (_m, c: string) => ({ r: "\r", n: "\n", t: "\t", '"': '"', "\\": "\\" })[c] ?? c);

const parseAnnotationArg = (raw: string): string => {
  const s = raw.trim();
  if (s.startsWith("'''")) {
    const inner = s.replace(/^'''/, "").replace(/'''$/, "");
    const lines = inner.split(/\r?\n/);
    if (lines[0] === "") lines.shift();
    if (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length), 1e9);
    return lines.map((l) => (l.trim() ? l.slice(indent === 1e9 ? 0 : indent) : "")).join("\n");
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.startsWith('"') && s.endsWith('"')) return unescapeDoubleQuoted(s.slice(1, -1));
  return s;
};

const ANNOTATION_LINE = /^\s*@([^\s():]+)(\(([\s\S]*)\))?\s*$/;

/** The pairs of a dictionary block body (`key: value`, `~disabled: x`, `'''` values, lists, annotations). */
const parsePairs = (lines: string[]): BruPair[] => {
  const pairs: BruPair[] = [];
  let annotations: Annotation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s*@/.test(line) && !/^\s*@[^\s():]+\s*:/.test(line)) {
      let full = line;
      if (/\('''/.test(full) && !/'''\)\s*$/.test(full)) {
        while (i + 1 < lines.length && !/'''\)\s*$/.test(full)) full += "\n" + lines[++i];
      }
      const m = ANNOTATION_LINE.exec(full);
      if (m) {
        annotations.push(m[2] ? { name: m[1], value: parseAnnotationArg(m[3]) } : { name: m[1] });
        continue;
      }
    }
    const t = line.replace(/^\s+/, "");
    let key: string;
    let rest: string;
    const quoted = /^(~?)"((?:\\"|[^"\n])*)"\s*:(.*)$/.exec(t);
    if (quoted) {
      key = quoted[1] + quoted[2].replace(/\\"/g, '"');
      rest = quoted[3];
    } else {
      const colon = t.indexOf(":");
      if (colon < 0) continue;
      key = t.slice(0, colon).trim();
      rest = t.slice(colon + 1);
    }
    let value: string | string[] = rest.trim();
    if (value === "'''" || /^'''\s*$/.test(value)) {
      const content: string[] = [];
      let tail = "";
      while (i + 1 < lines.length) {
        const next = lines[++i];
        const close = /^\s*'''(.*)$/.exec(next);
        if (close) {
          tail = close[1].trim();
          break;
        }
        content.push(next);
      }
      value = content.map((l) => l.slice(4)).join("\n").trim();
      if (tail) value = `${value} ${tail}`;
    } else if (value === "[") {
      const items: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[++i].trim();
        if (next === "]") break;
        if (next) items.push(...next.split(",").map((x) => x.trim()).filter(Boolean));
      }
      value = items;
    }
    pairs.push({ key, value, annotations });
    annotations = [];
  }
  return pairs;
};

/** Splits a .bru file into its top-level blocks. */
export const parseBruBlocks = (text: string): BruBlock[] => {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const blocks: BruBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // `color: #fff`, `extends: base` (environment files)
    const inline = /^([\w-]+):\s*(.*)$/.exec(line);
    if (inline && !/[{[]\s*$/.test(line)) {
      blocks.push({ name: inline[1], text: inline[2].trim() });
      continue;
    }
    const header = /^(\S.*?)\s*([{[])\s*$/.exec(line);
    if (!header) continue;
    const name = header[1];
    const body: string[] = [];
    if (header[2] === "[") {
      while (i + 1 < lines.length && lines[i + 1].trim() !== "]") body.push(lines[++i]);
      i++;
      const list = body.join("\n").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      blocks.push({ name, list });
      continue;
    }
    while (i + 1 < lines.length && lines[i + 1] !== "}" && lines[i + 1] !== "}\r") body.push(lines[++i]);
    i++;
    if (TEXT_BLOCKS.test(name)) {
      while (body.length && !body[0].trim()) body.shift();
      blocks.push({ name, text: outdent(body) });
    } else {
      blocks.push({ name, pairs: parsePairs(body) });
    }
  }
  return blocks;
};

// --- blocks -> Bruno model ------------------------------------------------------------------------

const VAR_TYPES = ["string", "number", "boolean", "object"];

const kv = (p: BruPair): BKeyValue & { annotations: Annotation[] } => {
  let name = p.key;
  let enabled = true;
  if (name.startsWith("~")) {
    name = name.slice(1);
    enabled = false;
  }
  const desc = p.annotations.find((a) => a.name === "description");
  return { name, value: Array.isArray(p.value) ? p.value.join(",") : p.value, enabled, annotations: p.annotations, ...(desc ? { description: desc.value ?? "" } : {}) };
};

const typedValue = (v: BVariable, annotations: Annotation[]): BVariable => {
  const t = [...annotations].reverse().find((a) => VAR_TYPES.includes(a.name));
  if (!t || t.name === "string") return v;
  const raw = str(v.value);
  let value: unknown = raw;
  if (t.name === "number" && raw.trim() !== "" && !Number.isNaN(Number(raw))) value = Number(raw);
  if (t.name === "boolean" && (raw === "true" || raw === "false")) value = raw === "true";
  if (t.name === "object") value = parseJson(raw) ?? raw;
  return { ...v, value, dataType: t.name as BVariable["dataType"] };
};

const toVars = (pairs: BruPair[] | undefined, typed: boolean): BVariable[] =>
  (pairs || []).map((p) => {
    const { name, value, enabled, description, annotations } = kv(p);
    const local = name.startsWith("@");
    const v: BVariable = { name: local ? name.slice(1) : name, value, enabled, local, ...(description !== undefined ? { description } : {}) };
    return typed ? typedValue(v, annotations) : v;
  });

const dict = (pairs: BruPair[] | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const p of pairs || []) out[p.key] = Array.isArray(p.value) ? p.value.join(",") : p.value;
  return out;
};

const lists = (pairs: BruPair[] | undefined): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const p of pairs || []) if (Array.isArray(p.value)) out[p.key] = p.value;
  return out;
};

const parseBool = (v: unknown) => v === true || v === "true";
const safeJson = (v: string | undefined) => (v === undefined ? undefined : parseJson(v));

const oauth2From = (d: Record<string, string>): NonNullable<BAuth["oauth2"]> => {
  const grantType = d.grant_type || "";
  const base = {
    grantType,
    credentialsPlacement: d.credentials_placement || "body",
    credentialsId: d.credentials_id || "credentials",
    tokenSource: d.token_source || "access_token",
    tokenPlacement: d.token_placement || "header",
    tokenHeaderPrefix: d.token_header_prefix || "",
    tokenQueryKey: d.token_query_key || "access_token",
    autoFetchToken: d.auto_fetch_token !== undefined ? ((safeJson(d.auto_fetch_token) as boolean | null) ?? true) : true,
    autoRefreshToken: d.auto_refresh_token !== undefined ? ((safeJson(d.auto_refresh_token) as boolean | null) ?? false) : false,
  };
  const s = (k: string) => d[k] ?? "";
  switch (grantType) {
    case "password":
      return { ...base, accessTokenUrl: s("access_token_url"), refreshTokenUrl: s("refresh_token_url"), username: s("username"), password: s("password"), clientId: s("client_id"), clientSecret: s("client_secret"), scope: s("scope") };
    case "authorization_code":
      return {
        ...base, callbackUrl: s("callback_url"), authorizationUrl: s("authorization_url"), accessTokenUrl: s("access_token_url"), refreshTokenUrl: s("refresh_token_url"),
        clientId: s("client_id"), clientSecret: s("client_secret"), scope: s("scope"), state: s("state"), pkce: d.pkce !== undefined ? ((safeJson(d.pkce) as boolean | null) ?? false) : false,
      };
    case "client_credentials":
      return { ...base, accessTokenUrl: s("access_token_url"), refreshTokenUrl: s("refresh_token_url"), clientId: s("client_id"), clientSecret: s("client_secret"), scope: s("scope") };
    case "implicit": {
      const { autoRefreshToken: _a, credentialsPlacement: _c, ...rest } = base;
      void _a;
      void _c;
      return { ...rest, callbackUrl: s("callback_url"), authorizationUrl: s("authorization_url"), clientId: s("client_id"), scope: s("scope"), state: s("state") };
    }
    default:
      return { grantType: "" };
  }
};

/** The auth blocks (`auth:basic { ... }`, ...) of a file, with `mode` set from elsewhere. */
const authFrom = (blocks: BruBlock[], mode: string): BAuth => {
  const auth: BAuth = { mode };
  const get = (name: string) => blocks.find((b) => b.name === name)?.pairs;
  const d = (name: string) => dict(get(name));
  if (get("auth:basic")) auth.basic = { username: d("auth:basic").username ?? "", password: d("auth:basic").password ?? "" };
  if (get("auth:bearer")) auth.bearer = { token: d("auth:bearer").token ?? "" };
  if (get("auth:digest")) auth.digest = { username: d("auth:digest").username ?? "", password: d("auth:digest").password ?? "" };
  if (get("auth:ntlm")) auth.ntlm = { username: d("auth:ntlm").username ?? "", password: d("auth:ntlm").password ?? "", domain: d("auth:ntlm").domain ?? "" };
  if (get("auth:wsse")) auth.wsse = { username: d("auth:wsse").username ?? "", password: d("auth:wsse").password ?? "" };
  if (get("auth:apikey")) auth.apikey = { key: d("auth:apikey").key ?? "", value: d("auth:apikey").value ?? "", placement: d("auth:apikey").placement ?? "" };
  if (get("auth:awsv4")) {
    const a = d("auth:awsv4");
    auth.awsv4 = { accessKeyId: a.accessKeyId ?? "", secretAccessKey: a.secretAccessKey ?? "", sessionToken: a.sessionToken ?? "", service: a.service ?? "", region: a.region ?? "", profileName: a.profileName ?? "" };
  }
  if (get("auth:akamai-edgegrid")) {
    const a = d("auth:akamai-edgegrid");
    const max = a.maxBodySize ?? "";
    auth.akamaiEdgegrid = {
      accessToken: a.accessToken ?? "", clientToken: a.clientToken ?? "", clientSecret: a.clientSecret ?? "", nonce: a.nonce ?? "", timestamp: a.timestamp ?? "",
      baseURL: a.baseURL ?? "", headersToSign: a.headersToSign ?? "", maxBodySize: max === "" || Number.isNaN(Number(max)) ? null : Number(max),
    };
  }
  if (get("auth:oauth1")) {
    const a = d("auth:oauth1");
    const pk = a.private_key ?? "";
    const isFile = pk.startsWith("@file(") && pk.endsWith(")");
    auth.oauth1 = {
      consumerKey: a.consumer_key ?? "", consumerSecret: a.consumer_secret ?? "", accessToken: a.access_token ?? "", accessTokenSecret: a.token_secret ?? "",
      callbackUrl: a.callback_url ?? "", verifier: a.verifier ?? "", signatureMethod: a.signature_method ?? "", privateKey: isFile ? pk.slice(6, -1) : pk,
      privateKeyType: isFile ? "file" : "text", timestamp: a.timestamp ?? "", nonce: a.nonce ?? "", version: a.version ?? "", realm: a.realm ?? "",
      placement: a.placement ?? "", includeBodyHash: a.include_body_hash === "true",
    };
  }
  if (get("auth:oauth2")) {
    const o = oauth2From(d("auth:oauth2"));
    const params = (block: string, sendIn: BOAuth2AdditionalParam["sendIn"]) =>
      (get(block) || []).map((p) => ({ ...kv(p), sendIn })).map(({ name, value, enabled, sendIn: s }) => ({ name, value, enabled, sendIn: s }));
    const prefix = "auth:oauth2:additional_params:";
    const authorization = [...params(`${prefix}auth_req:headers`, "headers"), ...params(`${prefix}auth_req:queryparams`, "queryparams")];
    const token = [...params(`${prefix}access_token_req:headers`, "headers"), ...params(`${prefix}access_token_req:queryparams`, "queryparams"), ...params(`${prefix}access_token_req:body`, "body")];
    const refresh = [...params(`${prefix}refresh_token_req:headers`, "headers"), ...params(`${prefix}refresh_token_req:queryparams`, "queryparams"), ...params(`${prefix}refresh_token_req:body`, "body")];
    const additional: NonNullable<typeof o.additionalParameters> = {};
    if (authorization.length) additional.authorization = authorization;
    if (token.length) additional.token = token;
    if (refresh.length) additional.refresh = refresh;
    if (Object.keys(additional).length) o.additionalParameters = additional;
    auth.oauth2 = o;
  }
  return auth;
};

const scriptsFrom = (blocks: BruBlock[]): BRequestDefaults["script"] => {
  const script: NonNullable<BRequestDefaults["script"]> = {};
  const keys: Record<string, keyof typeof script> = {
    "script:pre-request": "req",
    "script:post-response": "res",
    "script:grpc:before-call-start": "beforeCallStart",
    "script:grpc:before-message-send": "beforeMessageSend",
    "script:grpc:after-message-receive": "afterMessageReceive",
    "script:grpc:after-call-end": "afterCallEnd",
  };
  for (const b of blocks) if (keys[b.name]) script[keys[b.name]] = b.text ?? "";
  return script;
};

const textOf = (blocks: BruBlock[], name: string) => blocks.find((b) => b.name === name)?.text;

const multipartFrom = (pairs: BruPair[] | undefined): BMultipartEntry[] =>
  (pairs || []).map((p) => {
    const e = kv(p);
    let value = str(e.value);
    let contentType = "";
    const m = /^(.*?)\s*@contentType\((.*?)\)\s*$/s.exec(value);
    if (m) {
      value = m[1];
      contentType = m[2];
    }
    const entry: BMultipartEntry = { name: e.name, type: "text", value, enabled: e.enabled, ...(e.description !== undefined ? { description: e.description } : {}), contentType };
    if (value.startsWith("@file(") && value.endsWith(")")) {
      entry.type = "file";
      entry.value = value.slice(6, -1).split("|").filter(Boolean);
    }
    return entry;
  });

const bodyFrom = (blocks: BruBlock[], mode: string): BBody => {
  const body: BBody = { ...emptyBody(), mode: mode as BBody["mode"] };
  const json = textOf(blocks, "body:json") ?? textOf(blocks, "body");
  if (json !== undefined) body.json = json;
  const text = textOf(blocks, "body:text");
  if (text !== undefined) body.text = text;
  const xml = textOf(blocks, "body:xml");
  if (xml !== undefined) body.xml = xml;
  const sparql = textOf(blocks, "body:sparql");
  if (sparql !== undefined) body.sparql = sparql;
  const gq = textOf(blocks, "body:graphql");
  const gv = textOf(blocks, "body:graphql:vars");
  if (gq !== undefined || gv !== undefined) body.graphql = { query: gq ?? "", variables: gv ?? "" };
  const form = blocks.find((b) => b.name === "body:form-urlencoded");
  if (form) body.formUrlEncoded = (form.pairs || []).map((p) => {
    const { annotations: _a, ...e } = kv(p);
    void _a;
    return e;
  });
  const multipart = blocks.find((b) => b.name === "body:multipart-form");
  if (multipart) body.multipartForm = multipartFrom(multipart.pairs);
  const file = blocks.find((b) => b.name === "body:file");
  if (file) {
    body.file = (file.pairs || []).map((p) => {
      const e = kv(p);
      let value = str(e.value);
      let contentType = "";
      const m = /^(.*?)\s*@contentType\((.*?)\)\s*$/s.exec(value);
      if (m) {
        value = m[1].trim();
        contentType = m[2].trim();
      }
      return { filePath: value.startsWith("@file(") && value.endsWith(")") ? value.slice(6, -1) : value, contentType, selected: e.enabled !== false };
    });
  }
  const grpc = blocks.filter((b) => b.name === "body:grpc");
  if (grpc.length) {
    body.mode = "grpc";
    body.grpc = grpc.map((b) => ({ name: dict(b.pairs).name ?? "", content: dict(b.pairs).content ?? "" }));
  }
  const ws = blocks.filter((b) => b.name === "body:ws");
  if (ws.length) {
    body.mode = "ws";
    body.ws = ws.map((b) => {
      const d = dict(b.pairs);
      return { name: d.name ?? "", type: d.type ?? "", content: d.content ?? "", selected: d.selected === "true" };
    });
  }
  return body;
};

const keyValuesOf = (blocks: BruBlock[], name: string): BKeyValue[] =>
  blocks
    .filter((b) => b.name === name)
    .flatMap((b) => b.pairs || [])
    .map((p) => {
      const { annotations: _a, ...e } = kv(p);
      void _a;
      return e;
    });

const settingsFrom = (blocks: BruBlock[]): Record<string, unknown> => {
  const b = blocks.find((x) => x.name === "settings");
  if (!b) return {};
  const s = dict(b.pairs);
  const out: Record<string, unknown> = { encodeUrl: parseBool(s.encodeUrl), timeout: 0 };
  if (s.timeout !== undefined) out.timeout = s.timeout === "inherit" ? "inherit" : Number.isNaN(parseInt(s.timeout, 10)) ? 0 : parseInt(s.timeout, 10);
  if (s.followRedirects !== undefined) out.followRedirects = parseBool(s.followRedirects);
  if (s.maxRedirects) {
    const n = Number(s.maxRedirects);
    if (Number.isFinite(n) && n >= 0) out.maxRedirects = Math.trunc(n);
  }
  if (s.forwardAuthorizationHeader !== undefined) out.forwardAuthorizationHeader = parseBool(s.forwardAuthorizationHeader);
  const keepAlive = Number(s.keepAliveInterval);
  if (keepAlive) out.keepAliveInterval = keepAlive;
  const omit = lists(b.pairs).omitHeaders;
  if (omit?.length) out.omitHeaders = omit.map((h) => h.trim()).filter(Boolean);
  return out;
};

const HTTP_METHODS = ["get", "post", "put", "delete", "patch", "options", "head", "connect", "trace"];

/** One request .bru file -> Bruno item (bruno-filestore `parseBruRequest`). */
export const bruRequestToItem = (text: string, warnings: string[] = [], where = ""): BItem => {
  const blocks = parseBruBlocks(text);
  const meta = dict(blocks.find((b) => b.name === "meta")?.pairs);
  const metaLists = lists(blocks.find((b) => b.name === "meta")?.pairs);
  const typeName = meta.type || "http";
  const type: BItem["type"] = typeName === "graphql" ? "graphql-request" : typeName === "grpc" ? "grpc-request" : typeName === "ws" ? "ws-request" : "http-request";
  if (typeName === "app") warnings.push(`${where}：Bruno 的 app 条目不支持，已按 HTTP 请求导入。`);
  if (blocks.some((b) => b.name === "example")) warnings.push(`${where}：.bru 文件中的示例响应未导入。`);
  const httpBlock = blocks.find((b) => HTTP_METHODS.includes(b.name) || b.name === "http");
  const http = dict(httpBlock?.pairs);
  const grpc = dict(blocks.find((b) => b.name === "grpc")?.pairs);
  const ws = dict(blocks.find((b) => b.name === "ws")?.pairs);
  const seq = Number(meta.seq || 1);
  const request: BRequest = {
    method: type === "grpc-request" ? grpc.method ?? "" : String(httpBlock?.name === "http" ? http.method ?? "" : httpBlock?.name ?? "").toUpperCase(),
    url: type === "grpc-request" ? grpc.url ?? "" : type === "ws-request" ? ws.url ?? "" : http.url ?? "",
    headers: keyValuesOf(blocks, type === "grpc-request" ? "metadata" : "headers"),
    auth: authFrom(blocks, (type === "grpc-request" ? grpc.auth : type === "ws-request" ? ws.auth : http.auth) || "none"),
    script: scriptsFrom(blocks),
    vars: {
      req: toVars(blocks.find((b) => b.name === "vars:pre-request")?.pairs, true),
      res: toVars(blocks.find((b) => b.name === "vars:post-response")?.pairs, false),
    },
    assertions: keyValuesOf(blocks, "assert"),
    tests: textOf(blocks, "tests") ?? "",
    docs: textOf(blocks, "docs") ?? "",
  };
  if (type === "grpc-request") {
    if (grpc.methodType) request.methodType = grpc.methodType;
    if (grpc.protoPath) request.protoPath = grpc.protoPath;
    const body = bodyFrom(blocks, "grpc");
    request.body = body.grpc?.length ? body : { ...emptyBody(), mode: "grpc", grpc: [{ name: "message 1", content: "{}" }] };
  } else if (type === "ws-request") {
    const body = bodyFrom(blocks, "ws");
    request.body = body.ws?.length ? body : { ...emptyBody(), mode: "ws", ws: [{ name: "message 1", content: "{}" }] };
  } else {
    request.params = [
      ...keyValuesOf(blocks, "params:query").map((p) => ({ ...p, type: "query" as const })),
      ...keyValuesOf(blocks, "query").map((p) => ({ ...p, type: "query" as const })),
      ...keyValuesOf(blocks, "params:path").map((p) => ({ ...p, type: "path" as const })),
    ] as BParam[];
    request.body = bodyFrom(blocks, http.body || (blocks.some((b) => b.name === "body") ? "json" : "none"));
  }
  return {
    type,
    name: meta.name || where || "Untitled Request",
    seq: Number.isNaN(seq) ? 1 : seq,
    tags: metaLists.tags || [],
    settings: settingsFrom(blocks),
    request,
  };
};

/** collection.bru / folder.bru -> folder root (`collectionBruToJson`). */
export const bruFolderRoot = (text: string): BFolderRoot => {
  const blocks = parseBruBlocks(text);
  const meta = dict(blocks.find((b) => b.name === "meta")?.pairs);
  const metaLists = lists(blocks.find((b) => b.name === "meta")?.pairs);
  const mode = dict(blocks.find((b) => b.name === "auth")?.pairs).mode || "inherit";
  const seq = meta.seq !== undefined ? Number(meta.seq) : undefined;
  return {
    meta: { ...(meta.name ? { name: meta.name } : {}), ...(seq !== undefined && !Number.isNaN(seq) ? { seq } : {}), ...(metaLists.tags ? { tags: metaLists.tags } : {}) },
    request: {
      headers: keyValuesOf(blocks, "headers"),
      auth: authFrom(blocks, mode),
      script: scriptsFrom(blocks),
      vars: { req: toVars(blocks.find((b) => b.name === "vars:pre-request")?.pairs, true), res: toVars(blocks.find((b) => b.name === "vars:post-response")?.pairs, false) },
      tests: textOf(blocks, "tests") ?? "",
    },
    docs: textOf(blocks, "docs") ?? "",
  };
};

/** environments/<name>.bru -> environment (`envToJson`). Secret values are not in the file. */
export const bruEnvironment = (text: string, name: string): BEnvironment => {
  const blocks = parseBruBlocks(text);
  const vars = blocks.find((b) => b.name === "vars")?.pairs || [];
  const secrets = blocks.find((b) => b.name === "vars:secret")?.list || [];
  const env: BEnvironment = {
    name,
    variables: [
      ...vars.map((p) => {
        const { name: n, value, enabled, description, annotations } = kv(p);
        return typedValue({ name: n, value, enabled, ...(description !== undefined ? { description } : {}) }, annotations) as BEnvironment["variables"][number];
      }),
      ...secrets.map((s) => (s.startsWith("~") ? { name: s.slice(1), value: "", enabled: false, secret: true } : { name: s, value: "", enabled: true, secret: true })),
    ],
  };
  const color = blocks.find((b) => b.name === "color")?.text;
  if (color) env.color = color;
  const ext = blocks.find((b) => b.name === "extends");
  if (ext?.text) env.extends = ext.text;
  else if (ext?.list?.length) env.extends = ext.list.map((x) => x.replace(/^"(.*)"$/, "$1"));
  return env;
};

const configFrom = (json: unknown): BConfig => {
  if (!isObj(json)) return {};
  const cfg: BConfig = {};
  if (typeof json.name === "string") cfg.name = json.name;
  if (json.collectionVersion !== undefined) cfg.version = str(json.collectionVersion);
  if (Array.isArray(json.ignore)) cfg.ignore = json.ignore.map((x) => str(x));
  if (isObj(json.scripts)) cfg.scripts = json.scripts as BConfig["scripts"];
  if (isObj(json.presets)) cfg.presets = json.presets as BConfig["presets"];
  if (isObj(json.protobuf)) cfg.protobuf = json.protobuf as BConfig["protobuf"];
  if (isObj(json.proxy)) cfg.proxy = json.proxy as Obj;
  if (isObj(json.clientCertificates)) cfg.clientCertificates = json.clientCertificates as BConfig["clientCertificates"];
  return cfg;
};

export const isBruCollection = (files: ImportFile[]): boolean =>
  files.some((f) => /(^|\/)bruno\.json$/i.test(f.path.replace(/\\/g, "/"))) || files.some((f) => /\.bru$/i.test(f.path) && /^meta\s*\{/m.test(f.text));

/** A Bruno collection directory (as files) -> collection. */
export const bruToCollection = (files: ImportFile[]): ImportedCollection => {
  const warnings: string[] = [];
  const norm = files.map((f) => ({ path: f.path.replace(/\\/g, "/").replace(/^\.\//, ""), text: f.text }));
  const brunoJson = norm.filter((f) => /(^|\/)bruno\.json$/i.test(f.path)).sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0];
  const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  let rootDir: string;
  if (brunoJson) rootDir = dirOf(brunoJson.path);
  else {
    const collectionBru = norm.find((f) => /(^|\/)collection\.bru$/i.test(f.path));
    if (collectionBru) rootDir = dirOf(collectionBru.path);
    else {
      const dirs = norm.filter((f) => /\.bru$/i.test(f.path)).map((f) => dirOf(f.path).split("/").filter(Boolean));
      const common: string[] = [];
      for (let i = 0; dirs.length && dirs.every((d) => d.length > i && d[i] === dirs[0][i]); i++) common.push(dirs[0][i]);
      rootDir = common.join("/");
    }
  }
  const rel = (p: string) => (rootDir ? (p.startsWith(`${rootDir}/`) ? p.slice(rootDir.length + 1) : null) : p);

  const config = configFrom(brunoJson ? parseJson(brunoJson.text) : undefined);
  const name = config.name || rootDir.split("/").pop() || "Untitled Collection";
  const environments: BEnvironment[] = [];
  const folderRoots = new Map<string, BFolderRoot>();
  const requests: { dir: string; item: BItem }[] = [];
  let root: BFolderRoot | undefined;
  let scriptFiles = 0;
  for (const f of norm) {
    const r = rel(f.path);
    if (r === null) continue;
    if (/^environments\/[^/]+\.bru$/i.test(r)) {
      environments.push(bruEnvironment(f.text, r.slice("environments/".length, -4)));
    } else if (/^collection\.bru$/i.test(r)) {
      root = bruFolderRoot(f.text);
    } else if (/(^|\/)folder\.bru$/i.test(r)) {
      folderRoots.set(dirOf(r), bruFolderRoot(f.text));
    } else if (/\.bru$/i.test(r)) {
      requests.push({ dir: dirOf(r), item: bruRequestToItem(f.text, warnings, r) });
    } else if (/\.js$/i.test(r) && !r.startsWith("node_modules/")) {
      scriptFiles++;
    }
  }
  if (scriptFiles) warnings.push(`集合中的 ${scriptFiles} 个 .js 文件没有导入，请手动复制到集合目录。`);

  // Folders from directories (including ones that only hold subfolders).
  const folders = new Map<string, BItem>();
  const topItems: BItem[] = [];
  const folderFor = (dir: string): BItem[] => {
    if (!dir) return topItems;
    let f = folders.get(dir);
    if (!f) {
      const fr = folderRoots.get(dir);
      const dirName = dir.split("/").pop()!;
      f = { type: "folder", name: fr?.meta?.name || dirName, items: [], root: { ...fr, meta: { ...fr?.meta, name: fr?.meta?.name || dirName } }, ...(fr?.meta?.seq !== undefined ? { seq: fr.meta.seq } : {}) };
      folders.set(dir, f);
      folderFor(dirOf(dir)).push(f);
    }
    return f.items!;
  };
  for (const dir of folderRoots.keys()) folderFor(dir);
  for (const r of requests) folderFor(r.dir).push(r.item);
  const sortItems = (items: BItem[]) => {
    items.sort((a, b) => (a.seq ?? Number.POSITIVE_INFINITY) - (b.seq ?? Number.POSITIVE_INFINITY) || a.name.localeCompare(b.name));
    items.forEach((i) => i.items && sortItems(i.items));
  };
  sortItems(topItems);

  const collection: BCollection = { name, items: topItems, environments, root, brunoConfig: { ...config, name } };
  return brunoToImported(collection, { warnings });
};
