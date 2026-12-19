// Reqable's exported collection JSON -> the OpenCollection-shaped interchange model used by
// the other API importers. Reqable keeps folders and requests in one `items` tree, with request
// fields such as `{ base, query }`, `{ key, value }` and `{ mode, text }` instead of Bruno's
// `http` block.

import { stringifyQuery } from "../apiUrl";
import type { ImportedCollection } from "./types";
import { emptyAuth, emptyBody, type BAuth, type BBody, type BCollection, type BFolderRoot, type BItem, type BKeyValue, type BParam } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { isObj, queryParamsOf, splitUrl, str, uniqueName, type Obj } from "./util";

const INTERNAL_HEADERS = new Set(["reqable-id", "host", "user-agent", "connection", "accept", "accept-encoding", "content-length"]);

export const isReqable = (doc: unknown): boolean =>
  isObj(doc) && doc.type === "collection" && typeof doc.version === "string" && typeof doc.info === "string" && Array.isArray(doc.items);

const whereName = (path: string, name: string): string => (path ? `${path} / ${name}` : name);

const headersOf = (raw: unknown, bodyMode: string, showInternal: boolean): BKeyValue[] => {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObj).flatMap((h): BKeyValue[] => {
    const key = str(h.key).trim();
    const internal = h.internal === true;
    const keepInternalContentType = internal && key.toLowerCase() === "content-type" && bodyMode === "raw";
    if (!key || (internal && !showInternal && !keepInternalContentType) || (internal && INTERNAL_HEADERS.has(key.toLowerCase()))) return [];
    return [{ name: key, value: str(h.value), enabled: h.disabled !== true }];
  });
};

const paramsOf = (url: Obj): { url: string; params: BParam[] } => {
  const rawBase = str(url.base);
  const split = splitUrl(rawBase);
  const params = queryParamsOf(rawBase);
  for (const q of Array.isArray(url.query) ? url.query.filter(isObj) : []) {
    const name = str(q.key);
    if (!name) continue;
    params.push({ name, value: str(q.value), type: "query", enabled: q.disabled !== true });
  }
  const query = stringifyQuery(params.filter((p) => p.enabled !== false));
  const hash = url.fragment != null ? "#" + str(url.fragment) : split.hash;
  return { url: split.base + (query ? "?" + query : "") + hash, params };
};

const authOf = (raw: unknown, where: string, warnings: string[]): BAuth => {
  if (!isObj(raw)) return emptyAuth("inherit");
  const mode = str(raw.mode).toLowerCase();
  const data = isObj(raw.data) ? raw.data : {};
  switch (mode) {
    case "inherit":
      return emptyAuth("inherit");
    case "none":
      return emptyAuth("none");
    case "bearer":
      return { mode: "bearer", bearer: { token: str(data.token) } };
    case "basic":
      return { mode: "basic", basic: { username: str(data.key ?? data.username), password: str(data.value ?? data.password) } };
    case "digest":
      return { mode, digest: { username: str(data.username), password: str(data.password) } };
    case "apikey":
    case "api-key":
      return { mode: "apikey", apikey: { key: str(data.key), value: str(data.value), placement: data.type === 1 || str(data.placement || data.addTo) === "query" ? "queryparams" : "header" } };
    default:
      warnings.push(`${where}：Reqable 的 ${mode || "未知"} 认证无法转换，已改为继承。`);
      return emptyAuth("inherit");
  }
};

const bodyOf = (raw: unknown, where: string, warnings: string[]): BBody => {
  const body = emptyBody();
  if (!isObj(raw)) return body;
  const mode = str(raw.mode).toLowerCase();
  switch (mode) {
    case "none":
    case "":
      return body;
    case "json":
      body.mode = "json";
      body.json = str(raw.text);
      return body;
    case "xml":
      body.mode = "xml";
      body.xml = str(raw.text);
      return body;
    case "binary":
      body.mode = "file";
      body.file = [{ filePath: str(raw.path), contentType: "", selected: true }];
      return body;
    case "multipart":
      body.mode = "multipartForm";
      body.multipartForm = (Array.isArray(raw.multiparts) ? raw.multiparts : []).filter(isObj).map((part) => {
        const headers = Array.isArray(part.headers) ? part.headers.filter(isObj) : [];
        const contentType = str(headers.find((h) => str(h.key).toLowerCase() === "content-type")?.value);
        const file = part.type === 1;
        return { name: str(part.name), type: file ? "file" : "text", value: file ? [str(part.payload)] : str(part.payload), contentType, enabled: !part.disabled };
      });
      return body;
    case "raw":
    case "text":
      body.mode = "text";
      body.text = str(raw.text);
      return body;
    case "urlencode":
    case "form-urlencoded":
    case "formurlencoded":
      body.mode = "formUrlEncoded";
      body.formUrlEncoded = (Array.isArray(raw.urlencodes) ? raw.urlencodes : Array.isArray(raw.fields) ? raw.fields : [])
        .filter(isObj)
        .map((p) => ({ name: str(p.key ?? p.name), value: str(p.value), enabled: p.disabled !== true }));
      return body;
    default:
      warnings.push(`${where}：Reqable 的请求体模式 ${mode} 无法转换，已按文本导入。`);
      body.mode = "text";
      body.text = str(raw.text);
      return body;
  }
};

const defaultsOf = (properties: unknown, where: string, warnings: string[]): BFolderRoot => {
  const p = isObj(properties) ? properties : {};
  const bodyMode = "none";
  const headers = headersOf(p.headers, bodyMode, p.showInternalHeaders === true);
  const auth = authOf(p.authorization, where, warnings);
  const docs = isObj(p.documentation) ? str(p.documentation.content) : "";
  const request = {
    ...(headers.length ? { headers } : {}),
    ...(auth.mode !== "none" ? { auth } : {}),
  };
  return { meta: { name: str(p.name) || where || "Untitled Folder" }, ...(Object.keys(request).length ? { request } : {}), ...(docs ? { docs } : {}) };
};

const apiItem = (raw: Obj, path: string, warnings: string[]): BItem => {
  const name = str(raw.name) || "Untitled Request";
  const where = whereName(path, name);
  const url = isObj(raw.url) ? paramsOf(raw.url) : { url: str(raw.url), params: [] as BParam[] };
  if (raw.type === "grpc" && isObj(raw.method) && isObj(raw.method.service)) {
    const service = raw.method.service;
    const method = "/" + [service.package, service.name].filter(Boolean).join(".") + "/" + str(raw.method.name);
    const types: Record<string, string> = { clientStreaming: "client-streaming", serverStreaming: "server-streaming", bidirectionalStreaming: "bidi-streaming" };
    return {
      type: "grpc-request", name,
      request: {
        method, methodType: types[str(raw.method.type)] ?? "unary", url: str(raw.url),
        body: { mode: "grpc", grpc: [{ name: "Message", content: str(raw.message) }] },
        headers: headersOf(raw.metadata, "none", false), auth: authOf(raw.authorization, where, warnings),
        protoPath: isObj(raw.definition) ? str(raw.definition.filePath) : "",
        docs: isObj(raw.documentation) ? str(raw.documentation.content) : "",
      },
    };
  }
  const body = bodyOf(raw.body, where, warnings);
  const headers = headersOf(raw.headers, str(isObj(raw.body) ? raw.body.mode : "none"), raw.showInternalHeaders === true);
  const auth = authOf(raw.authorization, where, warnings);
  const docs = isObj(raw.documentation) ? str(raw.documentation.content) : "";
  const settings = isObj(raw.settings) ? raw.settings : {};
  if (settings.sslVerify === false) warnings.push(`${where}：Reqable 的“忽略证书错误”未能随集合导入，请在 Nexterm 中单独设置。`);
  return {
    type: raw.type === "websocket" ? "ws-request" : "http-request",
    name,
    request: { method: str(raw.method).toUpperCase() || "GET", url: url.url, params: url.params, headers, auth, body, ...(docs ? { docs } : {}) },
    settings: {
      encodeUrl: true,
      followRedirects: settings.maxRedirect !== 0,
      maxRedirects: typeof settings.maxRedirect === "number" ? settings.maxRedirect : 5,
      forwardAuthorizationHeader: true,
    },
  };
};

const itemsOf = (items: unknown, path: string, warnings: string[]): BItem[] => {
  if (!Array.isArray(items)) return [];
  const folderNames = new Set<string>();
  const requestNames = new Set<string>();
  const out: BItem[] = [];
  for (const raw of items.filter(isObj)) {
    const kind = str(raw.type).toLowerCase();
    if (kind === "folder") {
      const base = str(isObj(raw.properties) ? raw.properties.name : raw.name) || "Untitled Folder";
      const name = uniqueName(base, folderNames);
      const where = whereName(path, name);
      out.push({ type: "folder", name, root: defaultsOf(raw.properties, where, warnings), items: itemsOf(raw.items, where, warnings) });
    } else if (kind === "api" || kind === "websocket" || (kind === "grpc" && isObj(raw.method) && isObj(raw.method.service))) {
      const item = apiItem(raw, path, warnings);
      item.name = uniqueName(item.name, requestNames);
      out.push(item);
    } else {
      warnings.push(`${whereName(path, str(raw.name) || kind || "未知条目")}：Reqable 条目类型不支持，已跳过。`);
    }
  }
  return out;
};

/** Reqable Collection APIs JSON -> the common imported collection model. */
export const reqableToCollection = (input: string | unknown): ImportedCollection => {
  const doc = typeof input === "string" ? JSON.parse(input.replace(/^﻿/, "")) : input;
  if (!isReqable(doc)) throw new Error("不是 Reqable Collection APIs 文件");
  const warnings: string[] = [];
  const name = str(isObj(doc.properties) ? doc.properties.name : "") || "Reqable Collection";
  const col: BCollection = {
    name,
    root: defaultsOf(doc.properties, name, warnings),
    items: itemsOf(doc.items, "", warnings),
    environments: [],
  };
  return brunoToImported(col, { warnings });
};

