// OpenCollection request file -> PreparedRequest / PreparedGrpc / PreparedWebSocket, without
// resolving variables (the backend does that for real sends). Used for previews, "copy as
// command" of an unsaved draft and the round-trip tests. Inherited headers and auth come from
// `defaults`: the `request` blocks of opencollection.yml and the enclosing folder.yml files,
// outermost first.

import type { PreparedGrpc, PreparedRequest, PreparedWebSocket } from "./types";
import { utf8ToBase64 } from "../apiImport/util";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const s = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : String(v));

export interface PrepareContext {
  /** `request` blocks of the collection and folders, outermost first. */
  defaults?: unknown[];
}

const enabled = (list: unknown) => arr(list).filter((e) => e.disabled !== true);

/** Collection -> folder -> request headers; a later header replaces an earlier one of the same name. */
const mergedHeaders = (own: unknown, ctx: PrepareContext, key = "headers"): { name: string; value: string }[] => {
  const out: { name: string; value: string }[] = [];
  const add = (list: unknown) => {
    const layer = enabled(list).map((h) => ({ name: s(h.name), value: s(h.value) }));
    const names = new Set(layer.map((h) => h.name.toLowerCase()));
    for (let i = out.length - 1; i >= 0; i--) if (names.has(out[i].name.toLowerCase())) out.splice(i, 1);
    out.push(...layer);
  };
  for (const d of ctx.defaults || []) if (isObj(d)) add(d[key]);
  add(own);
  return out;
};

/**
 * The auth that applies: the request's own, or for `inherit` the nearest folder / collection that
 * sets one. Like Bruno, a folder without auth (or inheriting) is skipped.
 */
export const effectiveAuth = (auth: unknown, ctx: PrepareContext): Obj | undefined => {
  if (auth !== "inherit") return isObj(auth) ? auth : undefined;
  const layers = (ctx.defaults || []).filter(isObj);
  for (let i = layers.length - 1; i >= 0; i--) {
    const a = layers[i].auth;
    if (isObj(a) && a.type !== "none") return a;
  }
  return undefined;
};

const hasHeader = (headers: { name: string }[], name: string) => headers.some((h) => h.name.toLowerCase() === name.toLowerCase());

const applyAuth = (auth: Obj | undefined, headers: { name: string; value: string }[], url: string): string => {
  if (!auth) return url;
  const type = s(auth.type);
  if (type === "basic" && !hasHeader(headers, "Authorization")) {
    headers.push({ name: "Authorization", value: `Basic ${utf8ToBase64(`${s(auth.username)}:${s(auth.password)}`)}` });
  } else if (type === "bearer" && !hasHeader(headers, "Authorization")) {
    headers.push({ name: "Authorization", value: `Bearer ${s(auth.token)}` });
  } else if (type === "apikey" && s(auth.key)) {
    if (auth.placement === "query") {
      const sep = url.includes("?") ? "&" : "?";
      return `${url}${sep}${encodeURIComponent(s(auth.key))}=${encodeURIComponent(s(auth.value))}`;
    }
    if (!hasHeader(headers, s(auth.key))) headers.push({ name: s(auth.key), value: s(auth.value) });
  }
  return url;
};

/** Replaces `:name` path segments with the enabled path parameters. */
export const applyPathParams = (url: string, params: unknown): string => {
  const values = new Map(enabled(params).filter((p) => p.type === "path").map((p) => [s(p.name), s(p.value)]));
  if (!values.size) return url;
  const q = url.search(/[?#]/);
  const base = q >= 0 ? url.slice(0, q) : url;
  const rest = q >= 0 ? url.slice(q) : "";
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i.exec(base)!;
  const path = m[2].replace(/\/:([A-Za-z0-9_.-]+)/g, (all, name: string) => (values.has(name) ? `/${values.get(name)}` : all));
  return `${m[1] || ""}${path}${rest}`;
};

const DEFAULT_CONTENT_TYPES: Record<string, string> = {
  json: "application/json",
  xml: "application/xml",
  text: "text/plain",
  sparql: "application/sparql-query",
  "form-urlencoded": "application/x-www-form-urlencoded",
};

/** An http or graphql request file -> PreparedRequest. */
export const preparedFromRequest = (json: unknown, ctx: PrepareContext = {}): PreparedRequest => {
  const doc = isObj(json) ? json : {};
  const graphql = isObj(doc.graphql);
  const block = (graphql ? doc.graphql : doc.http) as Obj | undefined;
  if (!isObj(block)) throw new Error("不是 HTTP / GraphQL 请求");
  const headers = mergedHeaders(block.headers, ctx);
  let url = applyPathParams(s(block.url), block.params);
  url = applyAuth(effectiveAuth(block.auth, ctx), headers, url);
  const method = s(block.method) || (graphql ? "POST" : "GET");
  let body: PreparedRequest["body"] = { kind: "none" };
  const b = isObj(block.body) ? block.body : undefined;
  if (graphql) {
    if (b) {
      let variables: unknown = {};
      try {
        variables = b.variables ? JSON.parse(s(b.variables)) : {};
      } catch {
        variables = {};
      }
      body = { kind: "text", text: JSON.stringify({ query: s(b.query), variables }) };
      if (!hasHeader(headers, "Content-Type")) headers.push({ name: "Content-Type", value: "application/json" });
    }
  } else if (b) {
    const type = s(b.type);
    if (type === "json" || type === "text" || type === "xml" || type === "sparql") body = { kind: "text", text: s(b.data) };
    else if (type === "form-urlencoded") body = { kind: "form", fields: enabled(b.data).map((e) => ({ name: s(e.name), value: s(e.value) })) };
    else if (type === "multipart-form") {
      const parts: Extract<PreparedRequest["body"], { kind: "multipart" }>["parts"] = [];
      for (const e of enabled(b.data)) {
        const ct = e.contentType ? { contentType: s(e.contentType) } : {};
        if (e.type === "file") for (const p of Array.isArray(e.value) ? e.value : [e.value]) parts.push({ name: s(e.name), filePath: s(p), ...ct });
        else parts.push({ name: s(e.name), value: s(e.value), ...ct });
      }
      body = { kind: "multipart", parts };
    } else if (type === "file") {
      const files = arr(b.data);
      const f = files.find((x) => x.selected === true) || files[0];
      if (f) {
        body = { kind: "file", filePath: s(f.filePath) };
        if (!hasHeader(headers, "Content-Type")) headers.push({ name: "Content-Type", value: s(f.contentType) || "application/octet-stream" });
      }
    }
    const ct = DEFAULT_CONTENT_TYPES[type];
    if (ct && body.kind !== "none" && !hasHeader(headers, "Content-Type")) headers.push({ name: "Content-Type", value: ct });
  }
  return { method, url, headers, body };
};

const messagesOf = (message: unknown): string[] => {
  if (Array.isArray(message)) {
    return message.filter(isObj).map((m) => (isObj(m.message) ? s(m.message.data) : s(m.message)));
  }
  if (isObj(message)) return [s(message.data)];
  return [];
};

/** A gRPC request file -> PreparedGrpc. */
export const preparedGrpcFromRequest = (json: unknown, ctx: PrepareContext & { protoFiles?: string[]; importPaths?: string[] } = {}): PreparedGrpc => {
  const doc = isObj(json) ? json : {};
  const g = isObj(doc.grpc) ? doc.grpc : undefined;
  if (!g) throw new Error("不是 gRPC 请求");
  const url = s(g.url);
  const metadata = mergedHeaders(g.metadata, ctx);
  applyAuth(effectiveAuth(g.auth, ctx), metadata, url);
  return {
    url,
    method: s(g.method).replace(/^\//, ""),
    metadata,
    messages: messagesOf(g.message),
    protoFiles: g.protoFilePath ? [s(g.protoFilePath), ...(ctx.protoFiles || [])] : [...(ctx.protoFiles || [])],
    importPaths: [...(ctx.importPaths || [])],
    plaintext: /^(grpc|http):\/\//i.test(url) || !/^[a-z]+:\/\//i.test(url),
    insecure: false,
  };
};

/** A WebSocket request file -> PreparedWebSocket. */
export const preparedWebSocketFromRequest = (json: unknown, ctx: PrepareContext = {}): PreparedWebSocket => {
  const doc = isObj(json) ? json : {};
  const w = isObj(doc.websocket) ? doc.websocket : undefined;
  if (!w) throw new Error("不是 WebSocket 请求");
  const headers = mergedHeaders(w.headers, ctx);
  const url = applyAuth(effectiveAuth(w.auth, ctx), headers, s(w.url));
  return { url, headers, messages: messagesOf(w.message) };
};
