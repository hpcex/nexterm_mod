// Small helpers shared by the importers.

import type { BBody, BKeyValue, BParam } from "./bruno/model";
import { emptyBody } from "./bruno/model";

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const asArray = <T = unknown>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** Non-string values as text: objects as JSON, null / undefined as the fallback. */
export const str = (v: unknown, fallback = ""): string => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === "string") return v;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
};

/** Splits a URL into the part before `?`, the query (without `?`) and the fragment (with `#`). */
export const splitUrl = (url: string): { base: string; query: string; hash: string } => {
  const hashAt = url.indexOf("#");
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const rest = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const q = rest.indexOf("?");
  return q >= 0 ? { base: rest.slice(0, q), query: rest.slice(q + 1), hash } : { base: rest, query: "", hash };
};

/** Query parameters of a URL as written (not decoded, so `{{vars}}` and escapes stay as they are). */
export const queryParamsOf = (url: string): BParam[] => {
  const { query } = splitUrl(url);
  if (!query) return [];
  return query
    .split("&")
    .filter((p) => p.length > 0)
    .map((pair) => {
      const eq = pair.indexOf("=");
      return {
        name: eq >= 0 ? pair.slice(0, eq) : pair,
        value: eq >= 0 ? pair.slice(eq + 1) : "",
        type: "query" as const,
        enabled: true,
      };
    });
};

/** `:name` path segments of a URL, as Bruno path parameters. */
export const pathParamsOf = (url: string, values: Record<string, string> = {}): BParam[] => {
  const { base } = splitUrl(url);
  const path = base.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  const out: BParam[] = [];
  for (const m of path.matchAll(/\/:([A-Za-z0-9_.-]+)/g)) {
    if (!out.some((p) => p.name === m[1])) out.push({ name: m[1], value: values[m[1]] ?? "", type: "path", enabled: true });
  }
  return out;
};

export const decodeComponent = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
};

/** `a=1&b=2` -> form fields, decoded. */
export const parseFormUrlEncoded = (text: string): BKeyValue[] =>
  text
    .split("&")
    .filter((p) => p.length > 0)
    .map((pair) => {
      const eq = pair.indexOf("=");
      return {
        name: decodeComponent(eq >= 0 ? pair.slice(0, eq) : pair),
        value: decodeComponent(eq >= 0 ? pair.slice(eq + 1) : ""),
        enabled: true,
      };
    });

export const headerValue = (headers: { name: string; value: string; enabled?: boolean }[], name: string): string | undefined =>
  headers.find((h) => h.enabled !== false && h.name.toLowerCase() === name.toLowerCase())?.value;

const JSON_TYPE = /^[\w\-.+]+\/([\w\-.+]+\+)?json\b/i;
const XML_TYPE = /^[\w\-.+]+\/([\w\-.+]+\+)?xml\b/i;

export const isJsonType = (contentType: string | undefined): boolean => !!contentType && JSON_TYPE.test(contentType.trim());
export const isXmlType = (contentType: string | undefined): boolean => !!contentType && XML_TYPE.test(contentType.trim());

const looksLikeJson = (text: string): boolean => {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return false;
  return parseJson(t) !== undefined || /\{\{[^}]+\}\}/.test(t);
};

/** A raw body as Bruno would hold it, choosing the mode from the content type (or the text). */
export const rawBody = (text: string, contentType: string | undefined): BBody => {
  const body = emptyBody();
  const ct = (contentType || "").toLowerCase();
  if (isJsonType(ct) || (!ct && looksLikeJson(text))) {
    body.mode = "json";
    body.json = text;
  } else if (isXmlType(ct)) {
    body.mode = "xml";
    body.xml = text;
  } else if (ct.startsWith("application/sparql-query")) {
    body.mode = "sparql";
    body.sparql = text;
  } else if (ct.startsWith("application/x-www-form-urlencoded")) {
    body.mode = "formUrlEncoded";
    body.formUrlEncoded = parseFormUrlEncoded(text);
  } else {
    body.mode = "text";
    body.text = text;
  }
  return body;
};

/** Re-indents a JSON text with two spaces when it parses; otherwise returns it unchanged. */
export const prettyJson = (text: string): string => {
  const v = parseJson(text);
  return v === undefined ? text : JSON.stringify(v, null, 2);
};

/** Postman's duplicate-name rule: `name`, `name_1`, `name_2`, ... within one folder. */
export const uniqueName = (base: string, used: Set<string>): string => {
  let name = base;
  let n = 1;
  while (used.has(name)) name = `${base}_${n++}`;
  used.add(name);
  return name;
};

const STATUS_TEXT: Record<number, string> = {
  100: "Continue", 101: "Switching Protocols", 200: "OK", 201: "Created", 202: "Accepted",
  203: "Non-Authoritative Information", 204: "No Content", 205: "Reset Content", 206: "Partial Content",
  301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 307: "Temporary Redirect",
  308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden",
  404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable", 408: "Request Timeout", 409: "Conflict",
  410: "Gone", 411: "Length Required", 412: "Precondition Failed", 413: "Payload Too Large", 414: "URI Too Long",
  415: "Unsupported Media Type", 416: "Range Not Satisfiable", 418: "I'm a teapot", 422: "Unprocessable Entity",
  423: "Locked", 425: "Too Early", 426: "Upgrade Required", 428: "Precondition Required", 429: "Too Many Requests",
  431: "Request Header Fields Too Large", 451: "Unavailable For Legal Reasons", 500: "Internal Server Error",
  501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
};

export const statusText = (code: number): string => STATUS_TEXT[code] || "";

/** A response body type for an example, from its content type. */
export const exampleBodyType = (contentType: string | undefined): string => {
  const ct = (contentType || "").toLowerCase();
  if (isJsonType(ct)) return "json";
  if (isXmlType(ct)) return "xml";
  if (/^[\w\-.+]+\/([\w\-.+]+\+)?html\b/.test(ct)) return "html";
  return "text";
};

export const utf8ToBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};

export const base64ToUtf8 = (b64: string): string | undefined => {
  try {
    const bin = atob(b64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** Base64 data as text when it is UTF-8 without control characters (other than tab / newlines). */
export const base64ToText = (b64: string): string | undefined => {
  const text = base64ToUtf8(b64);
  return text !== undefined && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? text : undefined;
};

/** The last path segment of a file path, without its extension. */
export const baseName = (path: string): string => {
  const file = path.split(/[\\/]/).pop() || path;
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(0, dot) : file;
};

/** A short request name from a URL: `GET /users/{{id}}`. */
export const requestNameFromUrl = (method: string, url: string): string => {
  const { base } = splitUrl(url);
  const path = base.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") || "/";
  return `${method.toUpperCase()} ${path}`.slice(0, 100);
};
