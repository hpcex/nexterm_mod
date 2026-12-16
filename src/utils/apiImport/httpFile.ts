// `.http` / `.rest` files (VS Code REST Client and JetBrains HTTP Client syntax) -> collection.
// `###` separates requests, `@name = value` defines file variables (collection variables),
// `# @name x` names a request, `{{var}}` stays as written (dynamic variables are mapped to
// Bruno's). JetBrains environment files (http-client.env.json, http-client.private.env.json)
// become environments; values from the private file are secrets.

import type { ImportedCollection, ImportFile } from "./types";
import { emptyAuth, emptyBody, type BBody, type BCollection, type BEnvironment, type BItem, type BKeyValue, type BMultipartEntry, type BVariable } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { curlToBrunoItem } from "./curl";
import { baseName, headerValue, isObj, parseJson, pathParamsOf, queryParamsOf, rawBody, requestNameFromUrl, str, uniqueName } from "./util";

const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT", "PROPFIND", "PROPPATCH", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK", "REPORT", "PURGE"];
const SPECIAL = ["GRAPHQL", "WEBSOCKET", "GRPC"];
const REQUEST_LINE = new RegExp(`^(?:(${[...METHODS, ...SPECIAL].join("|")})\\s+)?(\\S.*?)(?:\\s+HTTP\\/[\\d.]+)?\\s*$`, "i");

/** REST Client / JetBrains dynamic variables -> Bruno's. */
const mapVariables = (text: string, where: string, warnings: string[]): string =>
  text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (m, inner: string) => {
    const t = inner.trim();
    if (/^\$(guid|uuid|random\.uuid)$/.test(t)) return "{{$guid}}";
    if (t === "$timestamp" || t === "$isoTimestamp" || t === "$randomInt") return `{{${t}}}`;
    if (/^\$datetime\s+iso8601$/i.test(t) || /^\$isoTimestamp$/.test(t)) return "{{$isoTimestamp}}";
    const env = /^\$(?:processEnv|dotenv)\s+%?([\w.-]+)$/.exec(t) || /^\$env\.([\w.-]+)$/.exec(t);
    if (env) return `{{process.env.${env[1]}}}`;
    if (/^\$randomInt\s+/.test(t) || /^\$random\.integer\(/.test(t)) {
      warnings.push(`${where}：随机整数的范围参数无法保留，已改为 {{$randomInt}}。`);
      return "{{$randomInt}}";
    }
    if (t.startsWith("$")) {
      warnings.push(`${where}：动态变量 ${t.split(/\s/)[0]} 无法转换，已原样保留。`);
      return m;
    }
    if (/^[\w-]+\.(response|request)\./.test(t)) {
      warnings.push(`${where}：引用其他请求结果的变量（${t}）需要改用变量提取或脚本。`);
      return m;
    }
    return `{{${t}}}`;
  });

interface Block {
  title: string;
  lines: string[];
}

const splitBlocks = (text: string): Block[] => {
  const blocks: Block[] = [{ title: "", lines: [] }];
  for (const line of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const sep = /^###+(.*)$/.exec(line);
    if (sep) blocks.push({ title: sep[1].trim(), lines: [] });
    else blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
};

const isComment = (line: string) => /^\s*(#|\/\/)/.test(line);

/** `--boundary` separated parts -> multipart entries. */
const parseMultipart = (body: string, boundary: string): BMultipartEntry[] => {
  const parts = body.split(new RegExp(`^--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?\\s*$`, "m"));
  const out: BMultipartEntry[] = [];
  for (const part of parts) {
    const p = part.replace(/^\r?\n/, "");
    if (!p.trim()) continue;
    const sep = p.search(/\r?\n\r?\n/);
    const head = sep >= 0 ? p.slice(0, sep) : p;
    const content = (sep >= 0 ? p.slice(sep).replace(/^\r?\n\r?\n/, "") : "").replace(/\r?\n$/, "");
    const disposition = /content-disposition:[^\n]*/i.exec(head)?.[0] || "";
    const name = /name="([^"]*)"/i.exec(disposition)?.[1] ?? "";
    const contentType = /^content-type:\s*(.+)$/im.exec(head)?.[1]?.trim();
    const file = /^<@?\s+(.+)$/.exec(content.trim());
    if (file) out.push({ name, type: "file", value: [file[1].trim()], enabled: true, ...(contentType ? { contentType } : {}) });
    else out.push({ name, type: "text", value: content, enabled: true, ...(contentType ? { contentType } : {}) });
  }
  return out;
};

const graphqlBody = (body: string): { query: string; variables: string } => {
  // The query, then a blank line and a JSON object of variables.
  const m = /^([\s\S]*?)\n\s*\n(\s*\{[\s\S]*\})\s*$/.exec(body);
  if (m && parseJson(m[2]) !== undefined) return { query: m[1].trim(), variables: m[2].trim() };
  return { query: body.trim(), variables: "" };
};

const parseBlock = (block: Block, fileName: string, index: number, fileVars: BVariable[], warnings: string[]): BItem | null => {
  let name = "";
  const settings: Record<string, unknown> = {};
  let i = 0;
  const lines = block.lines;
  // Preamble: comments, directives, file variables, JetBrains pre-request scripts.
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const variable = /^\s*@([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (variable) {
      fileVars.push({ name: variable[1], value: variable[2].trim(), enabled: true });
      continue;
    }
    if (/^\s*<\s*\{%/.test(line)) {
      while (i < lines.length && !/%\}\s*$/.test(lines[i])) i++;
      warnings.push(`${fileName}：JetBrains 的请求前脚本使用 client API，未导入。`);
      continue;
    }
    if (isComment(line)) {
      const directive = /^\s*(?:#|\/\/)\s*@([\w-]+)\s*(.*)$/.exec(line);
      if (directive) {
        const [, key, arg] = directive;
        if (key === "name") name = arg.trim();
        else if (key === "no-redirect") settings.followRedirects = false;
        else if (key === "timeout") {
          const m = /^(\d+)\s*(ms|s|m)?$/.exec(arg.trim());
          if (m) settings.timeout = Number(m[1]) * (m[2] === "ms" ? 1 : m[2] === "m" ? 60000 : 1000);
        } else if (key === "prompt") warnings.push(`${fileName}：@prompt 变量 ${arg.trim().split(/\s/)[0]} 需要在环境中设置。`);
      }
      continue;
    }
    break;
  }
  if (i >= lines.length) return null;
  const where = `${fileName} #${index}`;
  // JetBrains names a request by its `###` title; REST Client by `# @name`.
  name = block.title || name;

  // curl inside a REST Client file.
  if (/^\s*curl\s/i.test(lines[i])) {
    const rest = lines.slice(i);
    const end = rest.findIndex((l, n) => n > 0 && !l.trim());
    const item = curlToBrunoItem(rest.slice(0, end < 0 ? undefined : end).join("\n"), warnings);
    if (name) item.name = name;
    return item;
  }

  const m = REQUEST_LINE.exec(lines[i].trim());
  if (!m) return null;
  let method = (m[1] || "GET").toUpperCase();
  let url = m[2].trim();
  i++;
  // Multi-line query (`    ?a=1` / `    &b=2`).
  while (i < lines.length && /^\s+[?&]/.test(lines[i])) url += lines[i++].trim();
  url = mapVariables(url, where, warnings);

  const headers: BKeyValue[] = [];
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      break;
    }
    if (isComment(line)) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim(), value: mapVariables(line.slice(colon + 1).trim(), where, warnings), enabled: true });
  }

  // Body up to a response handler / response reference.
  const bodyLines: string[] = [];
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>\s*\{%/.test(line) || /^\s*>\s+\S+\.js\s*$/.test(line)) {
      warnings.push(`${where}：JetBrains 的响应处理脚本使用 client API，未导入，请改写为测试脚本。`);
      while (i < lines.length && !/%\}\s*$/.test(lines[i]) && !/\.js\s*$/.test(lines[i])) i++;
      continue;
    }
    if (/^\s*<>\s/.test(line)) continue;
    bodyLines.push(line);
  }
  while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
  // REST Client allows comment lines only before the body; keep the body verbatim.
  const bodyText = mapVariables(bodyLines.join("\n"), where, warnings);

  const requestType = headerValue(headers, "X-Request-Type");
  if (method === "GRAPHQL" || /^graphql$/i.test(requestType || "")) {
    const kept = headers.filter((h) => h.name.toLowerCase() !== "x-request-type");
    return {
      type: "graphql-request",
      name: name || requestNameFromUrl("POST", url),
      settings,
      request: { method: method === "GRAPHQL" ? "POST" : method, url, headers: kept, params: queryParamsOf(url), auth: emptyAuth("inherit"), body: { ...emptyBody(), mode: "graphql", graphql: graphqlBody(bodyText) } },
    };
  }
  if (method === "WEBSOCKET") {
    const messages = bodyText ? bodyText.split(/^===.*$/m).map((s) => s.trim()).filter(Boolean) : [];
    return {
      type: "ws-request",
      name: name || requestNameFromUrl("WS", url),
      settings: { timeout: 0, keepAliveInterval: 0 },
      request: { method: "", url, headers, auth: emptyAuth("inherit"), body: { ...emptyBody(), mode: "ws", ws: messages.map((c, n) => ({ name: `message ${n + 1}`, type: parseJson(c) !== undefined ? "json" : "text", content: c, selected: n === 0 })) } },
    };
  }
  if (method === "GRPC") {
    const g = /^(?:(grpcs?):\/\/)?([^/]+)\/(.+)$/.exec(url);
    return {
      type: "grpc-request",
      name: name || (g ? g[3] : url),
      request: {
        method: g ? `/${g[3]}` : "",
        url: g ? `${g[1] || "grpc"}://${g[2]}` : url,
        headers,
        auth: emptyAuth("inherit"),
        body: { ...emptyBody(), mode: "grpc", grpc: [{ name: "message 1", content: bodyText || "{}" }] },
      },
    };
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith("{{")) {
    const host = headerValue(headers, "Host");
    if (host && url.startsWith("/")) url = `http://${host}${url}`;
  }

  let body: BBody = emptyBody();
  const contentType = headerValue(headers, "Content-Type");
  const fileRef = /^<@?\s+(.+)$/.exec(bodyText.trim());
  if (fileRef && !bodyText.trim().includes("\n")) {
    body.mode = "file";
    body.file = [{ filePath: fileRef[1].trim(), contentType: contentType || "", selected: true }];
  } else if (bodyText && /^multipart\/form-data/i.test(contentType || "")) {
    const boundary = /boundary=("?)([^";]+)\1/i.exec(contentType || "")?.[2];
    if (boundary) {
      body.mode = "multipartForm";
      body.multipartForm = parseMultipart(bodyText, boundary);
      // Bruno writes the boundary itself.
      const ct = headers.find((h) => h.name.toLowerCase() === "content-type");
      if (ct) ct.value = "multipart/form-data";
    } else body = rawBody(bodyText, "text/plain");
  } else if (bodyText) {
    body = rawBody(/^application\/x-www-form-urlencoded/i.test(contentType || "") ? bodyText.replace(/\r?\n\s*/g, "") : bodyText, contentType);
  }
  return {
    type: "http-request",
    name: name || requestNameFromUrl(method, url),
    settings,
    request: { method, url, headers, params: [...queryParamsOf(url), ...pathParamsOf(url)], auth: emptyAuth("inherit"), body },
  };
};

/** Items of one .http file; `fileVars` collects its `@name = value` variables. */
export const parseHttpFile = (text: string, fileName: string, fileVars: BVariable[], warnings: string[]): BItem[] => {
  const items: BItem[] = [];
  const used = new Set<string>();
  splitBlocks(text).forEach((block, n) => {
    const item = parseBlock(block, fileName, n + 1, fileVars, warnings);
    if (item) items.push({ ...item, name: uniqueName(item.name, used) });
  });
  return items;
};

const ENV_FILE = /(^|\/)http-client(\.private)?\.env\.json$/i;

/** http-client.env.json + http-client.private.env.json -> environments (private values are secret). */
const environmentsFrom = (files: ImportFile[], warnings: string[]): BEnvironment[] => {
  const shared = new Map<string, Record<string, unknown>>();
  const priv = new Map<string, Record<string, unknown>>();
  for (const f of files) {
    const m = ENV_FILE.exec(f.path.replace(/\\/g, "/"));
    if (!m) continue;
    const json = parseJson(f.text);
    if (!isObj(json)) continue;
    for (const [env, values] of Object.entries(json)) {
      if (!isObj(values)) continue;
      (m[2] ? priv : shared).set(env, { ...((m[2] ? priv : shared).get(env) || {}), ...values });
    }
  }
  const names = [...new Set([...shared.keys(), ...priv.keys()])].filter((n) => n !== "$shared");
  const common = shared.get("$shared") || {};
  return names.map((name) => {
    const variables: BEnvironment["variables"] = [];
    for (const [k, v] of Object.entries({ ...common, ...(shared.get(name) || {}) })) {
      if (isObj(v)) {
        warnings.push(`环境“${name}”中的 ${k} 是对象（如 SSL 配置），未导入。`);
        continue;
      }
      variables.push({ name: k, value: str(v), enabled: true, secret: false });
    }
    for (const [k, v] of Object.entries(priv.get(name) || {})) {
      if (isObj(v)) continue;
      const existing = variables.find((x) => x.name === k);
      if (existing) {
        existing.value = str(v);
        existing.secret = true;
      } else variables.push({ name: k, value: str(v), enabled: true, secret: true });
    }
    return { name, variables };
  });
};

export const isHttpFile = (f: ImportFile): boolean =>
  /\.(http|rest)$/i.test(f.path) || (!/\.\w+$/.test(f.path) && /^(?:###|(?:GET|POST|PUT|DELETE|PATCH)\s+\S+)/m.test(f.text));

/** One or more .http / .rest files (plus optional JetBrains env files) -> collection. */
export const httpFilesToCollection = (files: ImportFile[], options: { name?: string } = {}): ImportedCollection => {
  const warnings: string[] = [];
  const httpFiles = files.filter((f) => !ENV_FILE.test(f.path.replace(/\\/g, "/")));
  if (!httpFiles.length) throw new Error("没有 .http 文件");
  const fileVars: BVariable[] = [];
  let items: BItem[];
  if (httpFiles.length === 1) {
    items = parseHttpFile(httpFiles[0].text, baseName(httpFiles[0].path), fileVars, warnings);
  } else {
    const used = new Set<string>();
    items = httpFiles.map((f) => {
      const folderName = uniqueName(baseName(f.path), used);
      return { type: "folder" as const, name: folderName, root: { meta: { name: folderName } }, items: parseHttpFile(f.text, baseName(f.path), fileVars, warnings) };
    });
  }
  if (!items.length) throw new Error("文件中没有请求");
  // Later definitions of the same variable win, as in REST Client.
  const vars = new Map<string, BVariable>();
  for (const v of fileVars) vars.set(v.name, { ...v, value: mapVariables(str(v.value), "文件变量", warnings) });
  const name = options.name || (httpFiles.length === 1 ? baseName(httpFiles[0].path) : "HTTP Requests");
  const collection: BCollection = {
    name,
    items,
    environments: environmentsFrom(files, warnings),
    root: vars.size ? { request: { vars: { req: [...vars.values()] } } } : undefined,
  };
  return brunoToImported(collection, { warnings });
};

/** A single `.http` text -> collection. */
export const httpTextToCollection = (text: string, name = "HTTP Requests"): ImportedCollection =>
  httpFilesToCollection([{ path: `${name}.http`, text }], { name });
