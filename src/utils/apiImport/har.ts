// HAR (HTTP Archive, browser devtools "Save all as HAR") -> collection: each entry becomes a
// request, its response an example. Entries are grouped in a folder per host when there are
// several hosts. WebSocket entries (Chrome's `_webSocketMessages`) become WebSocket requests with
// the sent messages.

import type { ImportedCollection } from "./types";
import { emptyAuth, emptyBody, type BBody, type BCollection, type BItem, type BKeyValue, type BMultipartEntry } from "./bruno/model";
import { brunoToImported } from "./bruno/collection";
import { asArray, base64ToUtf8, exampleBodyType, isObj, parseFormUrlEncoded, parseJson, queryParamsOf, rawBody, requestNameFromUrl, str, uniqueName, type Obj } from "./util";

const DROPPED_HEADERS = new Set(["content-length"]);

const headersOf = (list: unknown): BKeyValue[] =>
  asArray<Obj>(list)
    .filter((h) => isObj(h) && typeof h.name === "string" && !h.name.startsWith(":") && !DROPPED_HEADERS.has(h.name.toLowerCase()))
    .map((h) => ({ name: str(h.name), value: str(h.value), enabled: true }));

const bodyOf = (postData: unknown, warnings: string[], where: string): BBody => {
  if (!isObj(postData)) return emptyBody();
  const mime = str(postData.mimeType);
  const type = mime.split(";")[0].trim().toLowerCase();
  const text = str(postData.text);
  const params = asArray<Obj>(postData.params).filter(isObj);
  if (type === "multipart/form-data") {
    const body = emptyBody();
    body.mode = "multipartForm";
    if (params.length) {
      body.multipartForm = params.map((p): BMultipartEntry =>
        p.fileName
          ? { name: str(p.name), type: "file", value: [str(p.fileName)], enabled: true, ...(p.contentType ? { contentType: str(p.contentType) } : {}) }
          : { name: str(p.name), type: "text", value: str(p.value), enabled: true },
      );
    } else {
      warnings.push(`${where}：multipart 请求体没有字段信息，已按文本导入。`);
      return { ...emptyBody(), mode: "text", text };
    }
    return body;
  }
  if (type === "application/x-www-form-urlencoded") {
    const body = emptyBody();
    body.mode = "formUrlEncoded";
    body.formUrlEncoded = text ? parseFormUrlEncoded(text) : params.map((p) => ({ name: str(p.name), value: str(p.value), enabled: true }));
    return body;
  }
  if (!text) return emptyBody();
  if (postData.encoding === "base64") {
    const decoded = base64ToUtf8(text);
    if (decoded === undefined) {
      warnings.push(`${where}：二进制请求体未导入。`);
      return emptyBody();
    }
    return rawBody(decoded, mime);
  }
  return rawBody(text, mime);
};

const exampleOf = (entry: Obj, item: BItem): NonNullable<BItem["examples"]>[number] | undefined => {
  const res = isObj(entry.response) ? entry.response : undefined;
  if (!res || !res.status) return undefined;
  const content = isObj(res.content) ? res.content : {};
  let text = str(content.text);
  if (content.encoding === "base64") text = base64ToUtf8(text) ?? "";
  const mime = str(content.mimeType);
  const type = exampleBodyType(mime);
  if (type === "json") {
    const v = parseJson(text);
    if (v !== undefined) text = JSON.stringify(v, null, 2);
  }
  const status = Number(res.status);
  return {
    name: `${status} ${str(res.statusText)}`.trim(),
    description: "",
    request: { url: item.request!.url, method: item.request!.method, headers: item.request!.headers, params: item.request!.params, body: item.request!.body },
    response: { status, statusText: str(res.statusText), headers: headersOf(res.headers), body: { type, content: text } },
  };
};

const hostOf = (url: string) => /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1] || "";

export const isHar = (doc: unknown): boolean => isObj(doc) && isObj(doc.log) && Array.isArray(doc.log.entries);

export interface HarOptions {
  name?: string;
  /** Keep responses as examples (default true). */
  examples?: boolean;
}

export const harToCollection = (input: string | unknown, options: HarOptions = {}): ImportedCollection => {
  const doc = typeof input === "string" ? parseJson(input) : input;
  if (!isHar(doc)) throw new Error("不是 HAR 文件");
  const log = (doc as Obj).log as Obj;
  const warnings: string[] = [];
  const entries = asArray<Obj>(log.entries).filter(isObj);
  const items: BItem[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const req = isObj(entry.request) ? entry.request : undefined;
    const url = str(req?.url);
    if (!req || !/^(https?|wss?):\/\//i.test(url)) {
      skipped++;
      continue;
    }
    const method = str(req.method).toUpperCase() || "GET";
    const name = requestNameFromUrl(method, url);
    const headers = headersOf(req.headers);
    if (/^wss?:/i.test(url) || entry._resourceType === "websocket") {
      const sent = asArray<Obj>(entry._webSocketMessages).filter((m) => isObj(m) && m.type === "send" && m.opcode !== 2);
      items.push({
        type: "ws-request",
        name: requestNameFromUrl("WS", url),
        settings: { timeout: 0, keepAliveInterval: 0 },
        request: {
          url,
          method: "",
          auth: emptyAuth("none"),
          headers: headers.filter((h) => !/^(sec-websocket-|upgrade$|connection$)/i.test(h.name)),
          body: { ...emptyBody(), mode: "ws", ws: sent.slice(0, 50).map((m, i) => ({ name: `message ${i + 1}`, type: parseJson(str(m.data)) !== undefined ? "json" : "text", content: str(m.data), selected: i === 0 })) },
        },
      });
      continue;
    }
    const where = name;
    const item: BItem = {
      type: "http-request",
      name,
      request: { url, method, auth: emptyAuth("none"), headers, params: queryParamsOf(url), body: bodyOf(req.postData, warnings, where) },
    };
    if (options.examples !== false) {
      const ex = exampleOf(entry, item);
      if (ex) item.examples = [ex];
    }
    items.push(item);
  }
  if (skipped) warnings.push(`跳过了 ${skipped} 个不是 HTTP 的条目。`);

  const hosts = [...new Set(items.map((i) => hostOf(i.request!.url)))];
  let tree: BItem[];
  if (hosts.length > 1) {
    tree = hosts.map((host) => {
      const used = new Set<string>();
      return {
        type: "folder" as const,
        name: host || "other",
        root: { meta: { name: host || "other" } },
        items: items.filter((i) => hostOf(i.request!.url) === host).map((i) => ({ ...i, name: uniqueName(i.name, used) })),
      };
    });
  } else {
    const used = new Set<string>();
    tree = items.map((i) => ({ ...i, name: uniqueName(i.name, used) }));
  }
  const pages = asArray<Obj>(log.pages);
  const name = options.name || str(pages[0]?.title) || (hosts.length === 1 ? hosts[0] : "") || "HAR";
  const collection: BCollection = { name, items: tree, environments: [] };
  return brunoToImported(collection, { warnings });
};
