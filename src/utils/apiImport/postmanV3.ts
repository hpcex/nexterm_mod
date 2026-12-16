// Postman Collection v3 (Postman v12 "native Git" YAML: one `*.request.yaml` per request, folder
// and collection metadata in `.resources/definition.yaml`, examples in
// `.resources/<request>.resources/examples/*.example.yaml`, environments in
// `*.environment.yaml`), or the same tree as one JSON / YAML document (`$kind: collection` with
// nested `items`). HTTP and GraphQL requests are rewritten as Collection v2.1 items and go
// through the v2 importer, so both formats convert the same way; gRPC and WebSocket requests
// become Bruno items directly.

import { parse as parseYaml } from "yaml";
import type { ImportedCollection, ImportFile } from "./types";
import { emptyAuth, emptyBody, type BEnvironment, type BItem, type BRequest } from "./bruno/model";
import { BRUNO_ITEM, postmanToCollection, processAuth, type PostmanImportOptions } from "./postman";
import { postmanScriptToBru } from "./scripts/postmanToBru";
import { asArray, isObj, parseJson, str, type Obj } from "./util";

type V3Node =
  | { kind: "folder"; def: Obj; name: string; order?: number; children: V3Node[] }
  | { kind: "request"; entity: Obj; name: string; order?: number; examples: Obj[]; messages: Obj[] };

const parseDoc = (f: ImportFile): unknown => {
  const text = f.text.replace(/^﻿/, "");
  if (/\.json$/i.test(f.path)) return parseJson(text);
  try {
    return parseYaml(text);
  } catch {
    return undefined;
  }
};

/** `[{key, value, ...}]` or `{ name: value }` -> list of entries. */
const keyValues = (v: unknown): Obj[] => {
  if (Array.isArray(v)) return v.filter(isObj);
  if (isObj(v)) return Object.entries(v).map(([key, value]) => ({ key, value: str(value) }));
  return [];
};

const toV2Auth = (auth: unknown, where: string, warnings: string[]): Obj | undefined => {
  let a = auth;
  if (Array.isArray(a)) {
    if (a.length > 1) warnings.push(`${where}：只导入了多重认证中的第一种。`);
    a = a[0];
  }
  if (!isObj(a)) return undefined;
  const type = str(a.type);
  if (!type || type === "inherit") return undefined;
  if (type === "noauth") return { type: "noauth" };
  return { type, [type]: keyValues(a.credentials).map((c) => ({ key: str(c.key), value: c.value, type: "string" })) };
};

const SCRIPT_EVENTS: Record<string, string> = {
  beforeRequest: "prerequest",
  afterResponse: "test",
  beforeQuery: "prerequest",
  "http:beforeRequest": "prerequest",
  "http:afterResponse": "test",
  "graphql:beforeQuery": "prerequest",
  "graphql:afterResponse": "test",
};

const toV2Events = (scripts: unknown, where: string, warnings: string[]): Obj[] | undefined => {
  const events: Obj[] = [];
  for (const s of asArray<Obj>(scripts)) {
    const listen = SCRIPT_EVENTS[str(s.type)];
    if (!listen) {
      warnings.push(`${where}：不支持 ${str(s.type)} 脚本，已跳过。`);
      continue;
    }
    // A scope may hold both http and graphql scripts of the same kind; keep the first.
    if (events.some((e) => e.listen === listen)) continue;
    events.push({ listen, script: { type: "text/javascript", exec: str(s.code).split("\n") } });
  }
  return events.length ? events : undefined;
};

const toV2Body = (body: unknown): Obj | undefined => {
  if (!isObj(body)) return undefined;
  const type = str(body.type);
  switch (type) {
    case "json":
    case "xml":
    case "text":
    case "html":
    case "javascript":
      return { mode: "raw", raw: str(body.content), options: { raw: { language: type === "json" || type === "xml" ? type : "text" } } };
    case "urlencoded":
      return { mode: "urlencoded", urlencoded: keyValues(body.content) };
    case "formdata":
      return {
        mode: "formdata",
        formdata: asArray<Obj>(body.content).map((p) =>
          p.type === "file" ? { ...p, type: "file", src: p.src } : { ...p, type: "text" },
        ),
      };
    case "file":
      return { mode: "file", file: { src: isObj(body.content) ? str(body.content.src) : "" } };
    case "graphql": {
      const c = isObj(body.content) ? body.content : {};
      return { mode: "graphql", graphql: { query: str(c.query), variables: str(c.variables) } };
    }
    default:
      return undefined;
  }
};

const toV2Url = (url: string, queryParams: unknown, pathVariables: unknown): Obj => {
  const query = keyValues(queryParams).map((q) => ({ key: q.key ?? null, value: q.value ?? null, ...(q.disabled ? { disabled: true } : {}), ...(q.description ? { description: q.description } : {}) }));
  const variable = keyValues(pathVariables).map((v) => ({ key: v.key, value: v.value, ...(v.description ? { description: v.description } : {}) }));
  return { raw: url, ...(query.length ? { query } : {}), ...(variable.length ? { variable } : {}) };
};

const toV2Behavior = (settings: unknown): Obj | undefined => {
  if (!isObj(settings)) return undefined;
  const b: Obj = {};
  if (typeof settings.followRedirects === "boolean") b.followRedirects = settings.followRedirects;
  if (settings.maxRedirects !== undefined) b.maxRedirects = settings.maxRedirects;
  if (typeof settings.disableUrlEncoding === "boolean") b.disableUrlEncoding = settings.disableUrlEncoding;
  if (typeof settings.followAuthorizationHeader === "boolean") b.followAuthorizationHeader = settings.followAuthorizationHeader;
  if (Array.isArray(settings.disabledSystemHeaders)) {
    b.disabledSystemHeaders = Object.fromEntries(settings.disabledSystemHeaders.map((h) => [str(h), true]));
  }
  return Object.keys(b).length ? b : undefined;
};

const toV2Example = (ex: Obj, method: string): Obj => {
  const req = isObj(ex.request) ? ex.request : {};
  const res = isObj(ex.response) ? ex.response : {};
  const body = isObj(res.body) ? res.body : {};
  return {
    name: str(ex.name),
    originalRequest: {
      method: str(req.method) || method,
      url: toV2Url(str(req.url), req.queryParams, req.pathVariables),
      header: keyValues(req.headers),
      ...(toV2Body(req.body) ? { body: toV2Body(req.body) } : {}),
    },
    code: res.statusCode,
    status: str(res.statusText),
    header: keyValues(res.headers),
    body: str(body.content),
  };
};

const grpcItem = (node: Extract<V3Node, { kind: "request" }>, where: string, warnings: string[]): BItem => {
  const e = node.entity;
  const settings = isObj(e.settings) ? e.settings : {};
  let url = str(e.url);
  if (url && !/^[a-z]+:\/\//i.test(url) && !url.startsWith("{{")) url = `${settings.secureConnection ? "grpcs" : "grpc"}://${url}`;
  const methodPath = str(e.methodPath);
  const request: BRequest = {
    url,
    method: methodPath ? (methodPath.startsWith("/") ? methodPath : `/${methodPath}`) : "",
    auth: emptyAuth("inherit"),
    headers: keyValues(e.metadata).map((m) => ({ name: str(m.key), value: str(m.value), enabled: !m.disabled, ...(m.description ? { description: str(m.description) } : {}) })),
    body: { ...emptyBody(), mode: "grpc", grpc: [{ name: "message 1", content: isObj(e.message) ? str(e.message.content) : "{}" }] },
    script: {},
    docs: str(e.description),
  };
  processAuth(toV2Auth(e.auth, where, warnings), request);
  const keys: Record<string, "beforeCallStart" | "afterMessageReceive" | "afterCallEnd"> = {
    beforeInvoke: "beforeCallStart",
    onIncomingMessage: "afterMessageReceive",
    afterResponse: "afterCallEnd",
  };
  for (const s of asArray<Obj>(e.scripts)) {
    const key = keys[str(s.type)];
    if (key) request.script![key] = postmanScriptToBru(str(s.code), where, warnings);
  }
  if (e.methodDescriptor) warnings.push(`${where}：gRPC 请求内嵌的 proto 定义未导入，请改用服务器反射或 .proto 文件。`);
  return { type: "grpc-request", name: node.name, request };
};

const WS_TYPES: Record<string, string> = { json: "json", xml: "xml", text: "text", html: "text", hex: "binary", base64: "binary" };

const websocketItem = (node: Extract<V3Node, { kind: "request" }>, where: string, warnings: string[]): BItem => {
  const e = node.entity;
  const query = keyValues(e.queryParams).filter((q) => !q.disabled && q.key);
  let url = str(e.url);
  if (query.length && !url.includes("?")) url += `?${query.map((q) => `${q.key}=${str(q.value)}`).join("&")}`;
  const inline = Array.isArray(e.messages) ? (e.messages as Obj[]) : [];
  const messages = [...inline, ...node.messages];
  if (messages.some((m) => m.contentType === "hex" || m.contentType === "base64")) {
    warnings.push(`${where}：十六进制 / base64 消息按二进制消息导入，请检查内容。`);
  }
  const request: BRequest = {
    url,
    method: "",
    auth: emptyAuth("inherit"),
    headers: keyValues(e.headers).map((h) => ({ name: str(h.key), value: str(h.value), enabled: !h.disabled, ...(h.description ? { description: str(h.description) } : {}) })),
    body: {
      ...emptyBody(),
      mode: "ws",
      ws: messages.map((m, i) => ({ name: str(m.name) || `message ${i + 1}`, type: WS_TYPES[str(m.contentType)] || "text", content: str(m.content), selected: i === 0 })),
    },
    docs: str(e.description),
  };
  processAuth(toV2Auth(e.auth, where, warnings), request);
  const settings = isObj(e.settings) ? e.settings : {};
  return { type: "ws-request", name: node.name, request, settings: { timeout: Number(settings.handshakeTimeout) || 0, keepAliveInterval: 0 } };
};

const toV2Item = (node: V3Node, parent: string, warnings: string[]): Obj | null => {
  const where = parent ? `${parent} / ${node.name}` : node.name;
  if (node.kind === "folder") {
    const def = node.def;
    return {
      name: node.name,
      ...(def.description ? { description: str(def.description) } : {}),
      ...(toV2Auth(def.auth, where, warnings) ? { auth: toV2Auth(def.auth, where, warnings) } : {}),
      ...(toV2Events(def.scripts, where, warnings) ? { event: toV2Events(def.scripts, where, warnings) } : {}),
      item: node.children.map((c) => toV2Item(c, where, warnings)).filter(Boolean),
    };
  }
  const e = node.entity;
  const kind = str(e.$kind);
  if (kind === "grpc-request") return { name: node.name, [BRUNO_ITEM]: grpcItem(node, where, warnings) };
  if (kind === "websocket-request") return { name: node.name, [BRUNO_ITEM]: websocketItem(node, where, warnings) };
  if (kind !== "http-request" && kind !== "graphql-request") {
    warnings.push(`${where}：不支持 ${kind || "未知"} 类型的请求，已跳过。`);
    return null;
  }
  const method = kind === "graphql-request" ? "POST" : str(e.method) || "GET";
  const body =
    kind === "graphql-request"
      ? { mode: "graphql", graphql: { query: str(e.query), variables: str(e.variables) } }
      : toV2Body(e.body);
  const auth = e.auth === undefined ? undefined : toV2Auth(e.auth, where, warnings);
  const event = toV2Events(e.scripts, where, warnings);
  const behavior = toV2Behavior(e.settings);
  return {
    name: node.name,
    request: {
      method,
      url: toV2Url(str(e.url), e.queryParams, e.pathVariables),
      header: keyValues(e.headers),
      ...(body ? { body } : {}),
      ...(auth ? { auth } : {}),
      ...(e.description ? { description: str(e.description) } : {}),
    },
    ...(event ? { event } : {}),
    ...(behavior ? { protocolProfileBehavior: behavior } : {}),
    ...(node.examples.length || Array.isArray(e.examples)
      ? { response: [...(Array.isArray(e.examples) ? (e.examples as Obj[]) : []), ...node.examples].filter(isObj).map((x) => toV2Example(x, method)) }
      : {}),
  };
};

const byOrder = (a: V3Node, b: V3Node) => {
  const ao = a.order ?? Number.POSITIVE_INFINITY;
  const bo = b.order ?? Number.POSITIVE_INFINITY;
  return ao !== bo ? ao - bo : a.name.localeCompare(b.name);
};

/** The nested single-document form. */
const nodesFromItems = (items: unknown): V3Node[] =>
  asArray<Obj>(items)
    .filter(isObj)
    .map((it): V3Node =>
      it.$kind === "collection"
        ? { kind: "folder", def: it, name: str(it.name) || "Untitled Folder", children: nodesFromItems(it.items) }
        : { kind: "request", entity: it, name: str(it.name) || "Untitled Request", examples: [], messages: [] },
    );

const dirOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};
const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The directory form: builds the tree from file paths. */
const nodesFromFiles = (docs: { path: string; doc: Obj }[], warnings: string[]): { root: Obj; rootName: string; nodes: V3Node[] } => {
  const defs = new Map<string, Obj>();
  const requests: { dir: string; stem: string; doc: Obj }[] = [];
  const examples = new Map<string, Obj[]>();
  const messages = new Map<string, Obj[]>();
  for (const { path, doc } of docs) {
    let m: RegExpExecArray | null;
    if ((m = /^(?:(.*)\/)?\.resources\/definition\.ya?ml$/i.exec(path))) defs.set(m[1] || "", doc);
    else if ((m = /^(?:(.*)\/)?\.resources\/(.+)\.resources\/examples\/[^/]+\.ya?ml$/i.exec(path))) {
      const key = `${m[1] || ""}\n${m[2]}`;
      examples.set(key, [...(examples.get(key) || []), doc]);
    } else if ((m = /^(?:(.*)\/)?\.resources\/(.+)\.resources\/messages\/[^/]+\.ya?ml$/i.exec(path))) {
      const key = `${m[1] || ""}\n${m[2]}`;
      messages.set(key, [...(messages.get(key) || []), doc]);
    } else if ((m = /^(?:(.*)\/)?([^/]+)\.request\.ya?ml$/i.exec(path))) requests.push({ dir: m[1] || "", stem: m[2], doc });
  }
  // The collection root: the shallowest directory with a definition, else the requests' common prefix.
  const dirs = [...defs.keys(), ...requests.map((r) => r.dir)];
  const depth = (d: string) => (d ? d.split("/").length : 0);
  let rootDir = [...defs.keys()].sort((a, b) => depth(a) - depth(b))[0];
  if (rootDir === undefined) {
    const parts = dirs.map((d) => (d ? d.split("/") : []));
    const common: string[] = [];
    for (let i = 0; parts.length && parts.every((p) => p.length > i && p[i] === parts[0][i]); i++) common.push(parts[0][i]);
    rootDir = common.join("/");
  }
  const inRoot = (d: string) => d === rootDir || rootDir === "" || d.startsWith(`${rootDir}/`);
  if (dirs.some((d) => !inRoot(d))) warnings.push("文件中包含多个集合，只导入了其中一个。");

  const folders = new Map<string, Extract<V3Node, { kind: "folder" }>>();
  const folderFor = (dir: string): Extract<V3Node, { kind: "folder" }> => {
    let f = folders.get(dir);
    if (f) return f;
    const def = defs.get(dir) || {};
    f = { kind: "folder", def, name: str(def.name) || lastSegment(dir) || "Untitled Folder", order: typeof def.order === "number" ? def.order : undefined, children: [] };
    folders.set(dir, f);
    if (dir !== rootDir) folderFor(dirOf(dir) === dir ? rootDir : inRoot(dirOf(dir)) ? dirOf(dir) : rootDir).children.push(f);
    return f;
  };
  const root = folderFor(rootDir);
  for (const dir of defs.keys()) if (inRoot(dir)) folderFor(dir);
  for (const r of requests) {
    if (!inRoot(r.dir)) continue;
    const key = `${r.dir}\n${r.stem}`;
    folderFor(r.dir).children.push({
      kind: "request",
      entity: r.doc,
      name: str(r.doc.name) || r.stem,
      order: typeof r.doc.order === "number" ? r.doc.order : undefined,
      examples: (examples.get(key) || []).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)),
      messages: (messages.get(key) || []).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)),
    });
  }
  const sortTree = (f: Extract<V3Node, { kind: "folder" }>) => {
    f.children.sort(byOrder);
    f.children.forEach((c) => c.kind === "folder" && sortTree(c));
  };
  sortTree(root);
  return { root: root.def, rootName: root.name, nodes: root.children };
};

const environmentFrom = (doc: Obj, fallbackName: string): BEnvironment => ({
  name: str(doc.name) || fallbackName,
  variables: asArray<Obj>(doc.values).map((v) => ({
    name: str(v.key),
    value: v.secret === true ? "" : str(v.value),
    enabled: v.disabled === true ? false : v.enabled === false ? false : true,
    secret: v.secret === true,
    ...(v.description ? { description: str(v.description) } : {}),
  })),
});

/** Whether the files look like a Postman Collection v3 (directory or single document). */
export const isPostmanV3 = (files: ImportFile[]): boolean =>
  files.some((f) => /\.request\.ya?ml$/i.test(f.path) || /(^|\/)\.resources\/definition\.ya?ml$/i.test(f.path)) ||
  files.some((f) => /^\s*["']?\$kind["']?\s*:\s*["']?collection/m.test(f.text) && /\bitems\b/.test(f.text));

export const postmanV3ToCollection = (files: ImportFile[], options: Pick<PostmanImportOptions, "preserveScripts"> = {}): ImportedCollection => {
  const warnings: string[] = [];
  const docs = files.map((f) => ({ path: f.path.replace(/\\/g, "/").replace(/^\.\//, ""), doc: parseDoc(f) })).filter((d): d is { path: string; doc: Obj } => isObj(d.doc));
  const environments = docs
    .filter((d) => /\.environment\.ya?ml$/i.test(d.path) || (!("$kind" in d.doc) && Array.isArray(d.doc.values) && typeof d.doc.name === "string"))
    .map((d) => environmentFrom(d.doc, lastSegment(d.path).replace(/\.environment\.ya?ml$/i, "")));

  let root: Obj;
  let rootName: string;
  let nodes: V3Node[];
  const single = docs.find((d) => d.doc.$kind === "collection" && Array.isArray(d.doc.items));
  if (single && !docs.some((d) => /\.request\.ya?ml$/i.test(d.path))) {
    root = single.doc;
    rootName = str(root.name) || "Untitled Collection";
    nodes = nodesFromItems(root.items);
  } else {
    ({ root, rootName, nodes } = nodesFromFiles(docs, warnings));
  }
  if (!nodes.length && !Object.keys(root).length) throw new Error("没有找到 Postman Collection v3 的请求");

  const variables = keyValues(root.variables);
  if (variables.some((v) => v.secret === true)) warnings.push("集合变量中的秘密变量没有值，导入为普通变量，请补充。");
  const v2 = {
    info: { name: rootName, schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json", ...(root.description ? { description: str(root.description) } : {}) },
    item: nodes.map((n) => toV2Item(n, "", warnings)).filter(Boolean),
    ...(variables.length ? { variable: variables.map((v) => ({ key: v.key, value: v.secret === true ? "" : v.value, ...(v.disabled ? { disabled: true } : {}) })) } : {}),
    ...(toV2Auth(root.auth, "集合", warnings) ? { auth: toV2Auth(root.auth, "集合", warnings) } : {}),
    ...(toV2Events(root.scripts, "集合", warnings) ? { event: toV2Events(root.scripts, "集合", warnings) } : {}),
  };
  return postmanToCollection(v2, { ...options, brunoEnvironments: environments }, warnings);
};
