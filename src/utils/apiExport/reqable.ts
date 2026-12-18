// Reqable Collection APIs 3.0. Keep templates intact and never resolve environment values.
import { activeBody, bodyMode, defaultContentType } from "../apiBody";
import type { ImportedItem } from "../apiImport/types";
import { parseQuery, splitUrl } from "../apiUrl";
import { applyPathParams } from "./prepare";
import type { CollectionData } from "./types";
import { arr, isObj, randomId, requestKind, s, type Obj } from "./walk";

const pairs = (rows: unknown) => arr(rows).map((row) => ({
  key: s(row.name), value: s(row.value), ...(row.disabled === true ? { disabled: true } : {}),
}));

function urlOf(block: Obj) {
  const params = arr(block.params);
  const { base, query, hash } = splitUrl(applyPathParams(s(block.url), params.filter((p) => s(p.value).trim())));
  const rows = params.filter((p) => p.type === "query");
  // The editor mirrors enabled query rows in the URL. Some imported files only have one copy.
  const inline = parseQuery(query);
  const enabled = rows.filter((p) => !p.disabled);
  const mirrored = enabled.length === inline.length && enabled.every((p, i) => p.name === inline[i].name && s(p.value) === inline[i].value);
  const list = query === null || mirrored ? rows : [...inline, ...rows.filter((p) => p.disabled)];
  return { base, ...(list.length ? { query: pairs(list) } : {}), ...(hash !== null ? { fragment: hash } : {}) };
}

function authOf(auth: unknown, where: string, warnings: string[]): Obj {
  if (auth === "inherit") return { mode: "inherit" };
  if (!isObj(auth) || auth.type === "none") return { mode: "none" };
  switch (auth.type) {
    case "basic": return { mode: "basic", data: { key: s(auth.username), value: s(auth.password) } };
    case "bearer": return { mode: "bearer", data: { token: s(auth.token) } };
    case "digest": return { mode: "digest", data: { username: s(auth.username), password: s(auth.password) } };
    case "apikey": return { mode: "apikey", data: { type: auth.placement === "query" ? 1 : 0, key: s(auth.key), value: s(auth.value) } };
    default:
      warnings.push(where + "：已省略 " + s(auth.type) + " 认证。");
      return { mode: "none" };
  }
}

const metadata = (doc: Obj) => ({
  script: { wordWrap: true, isEnabled: false },
  documentation: { content: s(isObj(doc.docs) ? doc.docs.content : doc.docs), updatedAt: null },
});

function warnRuntime(runtime: unknown, where: string, warnings: string[]) {
  if (!isObj(runtime)) return;
  if (["scripts", "assertions", "actions", "variables"].some((k) => arr(runtime[k]).length)) {
    warnings.push(where + "：已省略脚本、断言或局部变量。");
  }
}

function properties(name: string, layers: Obj[], isRoot: boolean, where: string, warnings: string[]) {
  let headers: Obj[] = [];
  let auth: unknown = isRoot ? undefined : "inherit";
  for (const doc of layers) {
    if (!isObj(doc.request)) continue;
    const req = doc.request;
    warnRuntime(req, where, warnings);
    const own = arr(req.headers);
    const names = new Set(own.filter((h) => !h.disabled).map((h) => s(h.name).toLowerCase()));
    headers = [...headers.filter((h) => !names.has(s(h.name).toLowerCase())), ...own];
    if (req.auth && req.auth !== "inherit") auth = req.auth;
  }
  return { name, query: [], headers: pairs(headers), ...metadata(layers[layers.length - 1]), authorization: authOf(auth, where, warnings) };
}

function httpBody(block: Obj, where: string, warnings: string[]): { body: Obj; contentType: string } {
  const b = activeBody(block.body);
  if (Array.isArray(block.body) && block.body.length > 1) warnings.push(where + "：仅导出选中的请求体。");
  const type = bodyMode(b);
  let contentType = defaultContentType(type);
  let body: Obj = { mode: "none" };
  if (b) {
    switch (type) {
      case "json":
      case "xml":
      case "text":
      case "sparql":
        body = { mode: type === "sparql" || type === "text" ? "raw" : type, text: s(b.data) };
        break;
      case "form-urlencoded":
        body = { mode: "urlencode", urlencodes: pairs(b.data) };
        break;
      case "multipart-form": {
        contentType = ""; // Reqable supplies the boundary.
        const multiparts = arr(b.data).flatMap((part) => {
          const file = part.type === "file";
          const values = file && Array.isArray(part.value) ? part.value : [part.value];
          return values.map((v) => ({
            name: s(part.name), type: file ? 1 : 0, themeType: 0, disabled: part.disabled === true, payload: s(v),
            ...(part.contentType ? { headers: [{ key: "Content-Type", value: s(part.contentType) }] } : {}),
          }));
        });
        body = { mode: "multipart", multiparts };
        break;
      }
      case "file": {
        const files = arr(b.data);
        const file = files.find((f) => f.selected) ?? files[0];
        if (file) {
          body = { mode: "binary", path: s(file.filePath) };
          contentType = s(file.contentType) || "application/octet-stream";
        }
        break;
      }
      default:
        if (b.type && b.type !== "none") warnings.push(where + "：已省略无法转换的请求体。");
    }
  }
  return { body, contentType };
}

function headersOf(block: Obj, body: Obj, contentType: string, settings: Obj) {
  const headers = pairs(block.headers);
  const own = new Set(headers.filter((h) => !h.disabled).map((h) => h.key.toLowerCase()));
  const omit = new Set(Array.isArray(settings.omitHeaders) ? settings.omitHeaders.map((h) => s(h).toLowerCase()) : []);
  const defaults: Record<string, string> = {
    "Reqable-Id": "", Host: "", "User-Agent": "", Connection: "keep-alive", Accept: "*/*", "Accept-Encoding": "gzip, deflate, br",
  };
  if (contentType) defaults["Content-Type"] = contentType;
  if (body.mode !== "none") defaults["Content-Length"] = "";
  const internal = Object.entries(defaults)
    .filter(([k]) => !own.has(k.toLowerCase()))
    .map(([key, value]) => ({ key, value, internal: true, ...(omit.has(key.toLowerCase()) ? { disabled: true } : {}) }));
  return [...internal, ...headers];
}

function requestOf(name: string, doc: Obj, where: string, warnings: string[]): Obj | null {
  const kind = requestKind(doc);
  const block = doc[kind];
  if (!isObj(block) || kind === "other") {
    warnings.push(where + "：无法识别请求类型，已跳过。");
    return null;
  }
  const common = { id: randomId(), name, ...metadata(doc) };
  warnRuntime(doc.runtime, where, warnings);
  if (arr(doc.examples).length) warnings.push(where + "：未导出响应示例。");
  const authorization = authOf(block.auth, where, warnings);
  if (kind === "grpc") {
    const method = /^\/?(?:(.+)\.)?([^./]+)\/([^/]+)$/.exec(s(block.method));
    if (!method) {
      warnings.push(where + "：缺少 gRPC 服务或方法，已跳过。");
      return null;
    }
    const types: Record<string, string> = { unary: "unary", "client-streaming": "clientStreaming", "server-streaming": "serverStreaming", "bidi-streaming": "bidirectionalStreaming", "bidirectional-streaming": "bidirectionalStreaming" };
    const messages = arr(block.message);
    if (messages.length > 1) warnings.push(where + "：仅导出一条 gRPC 消息。");
    const message = (messages.find((m) => m.selected) ?? messages[0])?.message ?? block.message;
    return {
      ...common, type: "grpc", url: s(block.url), authorization, metadata: pairs(block.metadata),
      message: s(isObj(message) ? message.data : message),
      definition: block.protoFilePath ? { type: "localFile", filePath: s(block.protoFilePath) } : { type: "serverReflection" },
      method: { name: method[3], service: { name: method[2], package: method[1] ?? "" }, type: types[s(block.methodType)] ?? "unary" },
    };
  }
  const url = urlOf(block);
  if (kind === "websocket") {
    const msg = isObj(block.message) ? block.message : arr(block.message)[0]?.message;
    const mode = isObj(msg) ? s(msg.type) : "";
    if (block.message) warnings.push(where + "：WebSocket 已导出连接配置，未导出消息内容。");
    return { ...common, type: "websocket", url, headers: pairs(block.headers), authorization, sendType: ["json", "xml"].includes(mode) ? mode : "text" };
  }
  const method = s(block.method).toUpperCase() || (kind === "graphql" ? "POST" : "GET");
  const settings = isObj(doc.settings) ? doc.settings : {};
  let payload = httpBody(block, where, warnings);
  if (kind === "graphql" && isObj(block.body)) {
    const query = s(block.body.query);
    const variables = s(block.body.variables).trim();
    if (method === "GET") {
      url.query = [...(url.query ?? []).filter((p) => p.key !== "query" && p.key !== "variables"), { key: "query", value: query }];
      if (variables) url.query.push({ key: "variables", value: variables });
    } else {
      const text = '{"query":' + JSON.stringify(query) + (variables ? ',"variables":' + variables : "") + "}";
      payload = { body: { mode: "json", text }, contentType: "application/json" };
    }
    warnings.push(where + "：GraphQL 已转换为 HTTP 请求。");
  }
  const { body, contentType } = payload;
  return {
    ...common, type: "api", method, url, headers: headersOf(block, body, contentType, settings),
    showInternalHeaders: false, body, authorization,
    settings: {
      protocol: 0, proxy: { type: "unset", value: "" },
      maxRedirect: settings.followRedirects === false ? 0 : (settings.maxRedirects ?? 5),
      autoSave: true, autoCookie: true, autoId: true, sslVerify: true, omitEqualSign: true,
    },
  };
}

export function toReqableCollection(col: CollectionData) {
  const warnings: string[] = [];
  const visit = (items: ImportedItem[], parent: string): Obj[] => {
    const out: Obj[] = [];
    for (const item of items) {
      const where = parent ? parent + " / " + item.name : item.name;
      if (item.kind === "folder") {
        out.push({ type: "folder", id: randomId(), properties: properties(item.name, [item.folder ?? {}], false, where, warnings), items: visit(item.items, where) });
      } else {
        const api = requestOf(item.name, item.json, where, warnings);
        if (api) out.push(api);
      }
    }
    return out;
  };
  const collection = {
    version: "3.0", info: "Reqable Collection APIs", type: "collection", id: randomId(),
    properties: properties(col.name, [col.root, ...(col.ancestors ?? [])], true, col.name, warnings),
    items: visit(col.items, ""), revision: -1,
  };
  return { collection, warnings };
}
