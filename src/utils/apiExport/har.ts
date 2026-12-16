// Sent requests (and their responses) -> HAR 1.2.

import type { HarEntryInput, PreparedRequest } from "./types";
import { base64ToUtf8, decodeComponent } from "../apiImport/util";

type Obj = Record<string, unknown>;

const byteLength = (text: string) => new TextEncoder().encode(text).length;
const base64Length = (b64: string) => {
  const clean = b64.replace(/\s+/g, "");
  return Math.floor((clean.length * 3) / 4) - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0);
};

const header = (headers: { name: string; value: string }[], name: string) =>
  headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

const queryString = (url: string) => {
  const q = url.split("#")[0].split("?")[1];
  if (!q) return [];
  return q
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf("=");
      return { name: decodeComponent(eq >= 0 ? pair.slice(0, eq) : pair), value: decodeComponent(eq >= 0 ? pair.slice(eq + 1) : "") };
    });
};

const requestCookies = (headers: { name: string; value: string }[]) =>
  headers
    .filter((h) => h.name.toLowerCase() === "cookie")
    .flatMap((h) => h.value.split(";"))
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const eq = c.indexOf("=");
      return { name: eq >= 0 ? c.slice(0, eq) : c, value: eq >= 0 ? c.slice(eq + 1) : "" };
    });

const responseCookies = (headers: { name: string; value: string }[]) =>
  headers
    .filter((h) => h.name.toLowerCase() === "set-cookie")
    .map((h) => {
      const [pair, ...attrs] = h.value.split(";");
      const eq = pair.indexOf("=");
      const cookie: Obj = { name: pair.slice(0, Math.max(eq, 0)).trim(), value: eq >= 0 ? pair.slice(eq + 1).trim() : "" };
      for (const a of attrs) {
        const [k, ...v] = a.trim().split("=");
        const key = k.toLowerCase();
        const val = v.join("=");
        if (key === "path") cookie.path = val;
        else if (key === "domain") cookie.domain = val;
        else if (key === "expires") cookie.expires = val;
        else if (key === "httponly") cookie.httpOnly = true;
        else if (key === "secure") cookie.secure = true;
      }
      return cookie;
    });

const postData = (req: PreparedRequest): { data?: Obj; size: number } => {
  const ct = header(req.headers, "Content-Type") || "";
  const body = req.body;
  switch (body.kind) {
    case "none":
      return { size: 0 };
    case "text":
      return { data: { mimeType: ct, text: body.text }, size: byteLength(body.text) };
    case "base64": {
      const text = base64ToUtf8(body.data);
      return text !== undefined
        ? { data: { mimeType: ct, text }, size: byteLength(text) }
        : { data: { mimeType: ct, text: body.data, encoding: "base64" }, size: base64Length(body.data) };
    }
    case "form": {
      const text = body.fields.map((f) => `${encodeURIComponent(f.name)}=${encodeURIComponent(f.value)}`).join("&");
      return { data: { mimeType: ct || "application/x-www-form-urlencoded", params: body.fields.map((f) => ({ name: f.name, value: f.value })), text }, size: byteLength(text) };
    }
    case "multipart":
      return {
        data: {
          mimeType: ct || "multipart/form-data",
          params: body.parts.map((p) =>
            "filePath" in p
              ? { name: p.name, fileName: p.filePath.split(/[\\/]/).pop(), ...(p.contentType ? { contentType: p.contentType } : {}) }
              : { name: p.name, value: p.value, ...(p.contentType ? { contentType: p.contentType } : {}) },
          ),
        },
        size: -1,
      };
    case "file":
      return { data: { mimeType: ct || "application/octet-stream", params: [], text: "", comment: body.filePath }, size: -1 };
  }
};

export interface HarOptions {
  creator?: { name: string; version: string };
  /** HTTP version written for requests and responses (default "HTTP/1.1"). */
  httpVersion?: string;
}

export const toHar = (entries: HarEntryInput[], options: HarOptions = {}): Obj => {
  const httpVersion = options.httpVersion || "HTTP/1.1";
  return {
    log: {
      version: "1.2",
      creator: options.creator || { name: "Nexterm", version: "1" },
      entries: entries.map(({ request, response }) => {
        const pd = postData(request);
        let content: Obj = { size: 0, mimeType: "" };
        let bodySize = 0;
        if (response) {
          const mimeType = header(response.headers, "Content-Type") || "";
          if (response.bodyText !== undefined) {
            bodySize = byteLength(response.bodyText);
            content = { size: bodySize, mimeType, text: response.bodyText };
          } else if (response.bodyBase64 !== undefined) {
            bodySize = base64Length(response.bodyBase64);
            content = { size: bodySize, mimeType, text: response.bodyBase64, encoding: "base64" };
          } else content = { size: 0, mimeType };
        }
        const time = response?.timeMs ?? 0;
        return {
          startedDateTime: response?.startedAt || new Date(0).toISOString(),
          time,
          request: {
            method: request.method.toUpperCase(),
            url: request.url,
            httpVersion,
            cookies: requestCookies(request.headers),
            headers: request.headers.map((h) => ({ name: h.name, value: h.value })),
            queryString: queryString(request.url),
            ...(pd.data ? { postData: pd.data } : {}),
            headersSize: -1,
            bodySize: pd.size,
          },
          response: {
            status: response?.status ?? 0,
            statusText: response?.statusText ?? "",
            httpVersion,
            cookies: response ? responseCookies(response.headers) : [],
            headers: (response?.headers || []).map((h) => ({ name: h.name, value: h.value })),
            content,
            redirectURL: response ? header(response.headers, "Location") || "" : "",
            headersSize: -1,
            bodySize: response ? bodySize : -1,
          },
          cache: {},
          timings: { send: 0, wait: time, receive: 0 },
        };
      }),
    },
  };
};

/** HAR text, pretty-printed. */
export const stringifyHar = (entries: HarEntryInput[], options: HarOptions = {}): string => JSON.stringify(toHar(entries, options), null, 2);
