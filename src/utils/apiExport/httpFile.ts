// Collection -> one `.http` file (VS Code REST Client syntax; gRPC / WebSocket requests use the
// JetBrains HTTP Client's `GRPC` / `WEBSOCKET` forms). `.http` has no inheritance, so collection
// and folder headers and auth are written into each request; collection variables become
// `@name = value` lines. Scripts, assertions and variable extraction have no `.http` form and are
// reported as warnings.

import type { CollectionData } from "./types";
import { effectiveAuth } from "./prepare";
import { arr, isObj, requestKind, s, variableValue, walkRequests, type Obj } from "./walk";

const BOUNDARY = "----NextermFormBoundary";

/** Encodes a form value but keeps `{{variables}}` readable. */
const encodeKeepingVars = (v: string) =>
  v
    .split(/(\{\{[^}]*\}\})/)
    .map((part) => (/^\{\{[^}]*\}\}$/.test(part) ? part : encodeURIComponent(part)))
    .join("");

const mergedHeaders = (own: unknown, defaults: Obj[], key = "headers") => {
  const out: { name: string; value: string; disabled: boolean }[] = [];
  const add = (list: unknown) => {
    const layer = arr(list).map((h) => ({ name: s(h.name), value: s(h.value), disabled: h.disabled === true }));
    const names = new Set(layer.filter((h) => !h.disabled).map((h) => h.name.toLowerCase()));
    for (let i = out.length - 1; i >= 0; i--) if (names.has(out[i].name.toLowerCase())) out.splice(i, 1);
    out.push(...layer);
  };
  for (const d of defaults) add(d[key]);
  add(own);
  return out;
};

const authLines = (auth: Obj | undefined, where: string, warnings: string[]): { headers: string[]; query?: string } => {
  if (!auth) return { headers: [] };
  switch (s(auth.type)) {
    case "basic":
      return { headers: [`Authorization: Basic ${s(auth.username)}:${s(auth.password)}`] };
    case "digest":
      return { headers: [`Authorization: Digest ${s(auth.username)} ${s(auth.password)}`] };
    case "bearer":
      return { headers: [`Authorization: Bearer ${s(auth.token)}`] };
    case "apikey":
      if (auth.placement === "query") return { headers: [], query: `${encodeKeepingVars(s(auth.key))}=${encodeKeepingVars(s(auth.value))}` };
      return { headers: [`${s(auth.key)}: ${s(auth.value)}`] };
    default:
      warnings.push(`${where}：${s(auth.type)} 认证无法写入 .http 文件，已省略。`);
      return { headers: [] };
  }
};

const bodyLines = (body: unknown, headers: string[]): string[] => {
  if (!isObj(body)) return [];
  const type = s(body.type);
  switch (type) {
    case "json":
    case "xml":
    case "text":
    case "sparql":
      return s(body.data).split(/\r?\n/);
    case "form-urlencoded": {
      const fields = arr(body.data).filter((e) => !e.disabled);
      if (!fields.length) return [];
      return [fields.map((e) => `${encodeKeepingVars(s(e.name))}=${encodeKeepingVars(s(e.value))}`).join("&")];
    }
    case "multipart-form": {
      const idx = headers.findIndex((h) => /^content-type\s*:/i.test(h));
      if (idx >= 0) headers.splice(idx, 1);
      headers.push(`Content-Type: multipart/form-data; boundary=${BOUNDARY}`);
      const lines: string[] = [];
      for (const e of arr(body.data).filter((x) => !x.disabled)) {
        const values = e.type === "file" ? (Array.isArray(e.value) ? e.value.map(s) : [s(e.value)]) : [s(e.value)];
        for (const v of values) {
          lines.push(`--${BOUNDARY}`);
          if (e.type === "file") {
            lines.push(`Content-Disposition: form-data; name="${s(e.name)}"; filename="${v.split(/[\\/]/).pop()}"`);
            if (e.contentType) lines.push(`Content-Type: ${s(e.contentType)}`);
            lines.push("", `< ${v}`);
          } else {
            lines.push(`Content-Disposition: form-data; name="${s(e.name)}"`);
            if (e.contentType) lines.push(`Content-Type: ${s(e.contentType)}`);
            lines.push("", v);
          }
        }
      }
      lines.push(`--${BOUNDARY}--`);
      return lines;
    }
    case "file": {
      const files = arr(body.data);
      const f = files.find((x) => x.selected === true) || files[0];
      if (!f) return [];
      if (f.contentType && !headers.some((h) => /^content-type\s*:/i.test(h))) headers.push(`Content-Type: ${s(f.contentType)}`);
      return [`< ${s(f.filePath)}`];
    }
    default:
      return [];
  }
};

const sanitizeName = (name: string) => name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "request";

export interface HttpExport {
  text: string;
  warnings: string[];
}

export const toHttpFile = (col: CollectionData): HttpExport => {
  const warnings: string[] = [];
  const out: string[] = [];
  const root = isObj(col.root) ? col.root : {};
  const rootRequest = isObj(root.request) ? root.request : undefined;
  const vars = arr(rootRequest?.variables).filter((v) => !v.disabled);
  for (const v of vars) out.push(`@${s(v.name)} = ${variableValue(v.value)}`);
  if (vars.length) out.push("");

  const usedNames = new Set<string>();
  for (const req of walkRequests(col)) {
    const where = [...req.path, req.name].join(" / ");
    const json = req.json;
    const kind = requestKind(json);
    const block = (isObj(json[kind]) ? json[kind] : {}) as Obj;
    const runtime = isObj(json.runtime) ? json.runtime : {};
    if (arr(runtime.scripts).length) warnings.push(`${where}：脚本无法写入 .http 文件，已省略。`);
    if (req.defaults.some((d) => arr(d.scripts).length || arr(d.actions).length)) warnings.push("集合或文件夹的脚本无法写入 .http 文件，已省略。");
    if (arr(runtime.assertions).length) warnings.push(`${where}：断言无法写入 .http 文件，已省略。`);
    if (arr(runtime.actions).length) warnings.push(`${where}：变量提取无法写入 .http 文件，已省略。`);
    if (arr(runtime.variables).length) warnings.push(`${where}：请求变量无法写入 .http 文件，已省略。`);

    if (kind === "other") {
      warnings.push(`${where}：不支持的请求类型，未导出。`);
      continue;
    }
    let name = sanitizeName(req.name);
    for (let n = 2; usedNames.has(name); n++) name = `${sanitizeName(req.name)}_${n}`;
    usedNames.add(name);
    out.push(`### ${req.name}`);
    out.push(`# @name ${name}`);
    const settings = isObj(json.settings) ? json.settings : {};
    if (settings.followRedirects === false) out.push("# @no-redirect");

    const headers = mergedHeaders(block[kind === "grpc" ? "metadata" : "headers"], req.defaults);
    const auth = authLines(effectiveAuth(block.auth, { defaults: req.defaults }), where, warnings);
    const headerLines = [
      ...auth.headers.filter((a) => !headers.some((h) => !h.disabled && h.name.toLowerCase() === a.split(":")[0].toLowerCase())),
      ...headers.map((h) => `${h.disabled ? "# " : ""}${h.name}: ${h.value}`),
    ];
    // `.http` has no path parameters: write their values into the URL.
    const pathValues = new Map(arr(block.params).filter((p) => p.type === "path" && !p.disabled && s(p.value)).map((p) => [s(p.name), s(p.value)]));
    let url = s(block.url).replace(/\/:([A-Za-z0-9_.-]+)(?=[/?#]|$)/g, (all, n: string) => (pathValues.has(n) ? `/${pathValues.get(n)}` : all));
    if (auth.query) url += `${url.includes("?") ? "&" : "?"}${auth.query}`;

    if (kind === "grpc") {
      const method = s(block.method).replace(/^\//, "");
      out.push(`GRPC ${url.replace(/\/$/, "")}/${method}`, ...headerLines);
      const message = block.message;
      const first = Array.isArray(message) ? arr(message)[0]?.message : isObj(message) ? message.data : undefined;
      if (first !== undefined) out.push("", s(isObj(first) ? first.data : first));
      if (Array.isArray(message) && message.length > 1) warnings.push(`${where}：只导出了第一条 gRPC 消息。`);
    } else if (kind === "websocket") {
      out.push(`WEBSOCKET ${url}`, ...headerLines);
      const message = block.message;
      const messages = Array.isArray(message) ? arr(message).map((m) => (isObj(m.message) ? s(m.message.data) : "")) : isObj(message) ? [s(message.data)] : [];
      if (messages.length) out.push("", messages.join("\n===\n"));
    } else if (kind === "graphql") {
      out.push(`${s(block.method) || "POST"} ${url}`, ...headerLines, "X-REQUEST-TYPE: GraphQL");
      const body = isObj(block.body) ? block.body : {};
      out.push("", s(body.query));
      if (s(body.variables).trim()) out.push("", s(body.variables));
    } else {
      const body = bodyLines(block.body, headerLines);
      const bodyType = isObj(block.body) ? s(block.body.type) : "";
      const ct = { json: "application/json", xml: "application/xml", "form-urlencoded": "application/x-www-form-urlencoded" }[bodyType];
      if (ct && body.length && !headerLines.some((h) => /^content-type\s*:/i.test(h))) headerLines.push(`Content-Type: ${ct}`);
      out.push(`${s(block.method) || "GET"} ${url}`, ...headerLines);
      if (body.length) out.push("", ...body);
    }
    out.push("");
  }
  return { text: out.join("\n").replace(/\n+$/, "\n"), warnings: [...new Set(warnings)] };
};
