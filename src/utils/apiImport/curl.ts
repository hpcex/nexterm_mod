// cURL command -> one HTTP (or GraphQL) request. Understands bash, Windows cmd and PowerShell
// quoting (see shellWords.ts), so "Copy as cURL" from any browser works.

import type { ImportedRequest } from "./types";
import { emptyAuth, emptyBody, type BAuth, type BBody, type BItem, type BKeyValue, type BMultipartEntry } from "./bruno/model";
import { brunoItemToImported } from "./bruno/collection";
import { findCommand, splitCommands, programName } from "./shellWords";
import {
  headerValue,
  isJsonType,
  parseFormUrlEncoded,
  parseJson,
  pathParamsOf,
  queryParamsOf,
  rawBody,
  requestNameFromUrl,
  splitUrl,
} from "./util";

/** Whether pasted text is a curl command (for the URL bar and quick connect). */
export const looksLikeCurl = (text: string): boolean => {
  const t = text.trim().replace(/^\$\s+/, "");
  if (!/^curl(?:\.exe)?\s/i.test(t)) return false;
  const commands = splitCommands(t);
  return commands.length > 0 && programName(commands[0][0]) === "curl" && commands[0].length > 1;
};

// Options that take an argument. Anything not listed is treated as a flag.
const WITH_ARG = new Set([
  "-X", "--request", "-H", "--header", "-d", "--data", "--data-ascii", "--data-raw", "--data-binary", "--data-urlencode",
  "--json", "-F", "--form", "--form-string", "-u", "--user", "-b", "--cookie", "-A", "--user-agent", "-e", "--referer",
  "--url", "-T", "--upload-file", "-o", "--output", "-w", "--write-out", "-D", "--dump-header", "-c", "--cookie-jar",
  "-x", "--proxy", "-U", "--proxy-user", "--connect-timeout", "-m", "--max-time", "--max-redirs", "--retry",
  "--retry-delay", "--retry-max-time", "--cacert", "--capath", "-E", "--cert", "--key", "--cert-type", "--key-type",
  "--pass", "--resolve", "--connect-to", "--interface", "-r", "--range", "-z", "--time-cond", "--oauth2-bearer",
  "--aws-sigv4", "--limit-rate", "-y", "--speed-time", "-Y", "--speed-limit", "--local-port", "-K", "--config",
  "--trace", "--trace-ascii", "--stderr", "--unix-socket", "--abstract-unix-socket", "--proto", "--proto-redir",
  "--noproxy", "--proxy-header", "--request-target", "--variable", "--expand-url", "--ciphers", "--tls-max",
  "--max-filesize", "--keepalive-time", "--dns-servers", "--doh-url", "--hostpubsha256", "--pinnedpubkey",
]);

// Short flags without an argument, so `-sSL` can be split.
const SHORT_FLAGS = new Set("sSLkIGivfgNOJnRqZ0123456#".split(""));

const IGNORED_SILENTLY = new Set([
  "-s", "--silent", "-S", "--show-error", "-v", "--verbose", "-i", "--include", "-f", "--fail", "--fail-with-body",
  "-o", "--output", "-O", "--remote-name", "-w", "--write-out", "-D", "--dump-header", "-#", "--progress-bar",
  "-N", "--no-buffer", "--connect-timeout", "--retry", "--retry-delay", "--retry-max-time", "--http1.1", "--http2",
  "--http2-prior-knowledge", "--http1.0", "-1", "-2", "-3", "-4", "-6", "--tlsv1.2", "--tlsv1.3", "--path-as-is",
  "-c", "--cookie-jar", "--cacert", "--capath", "-g", "--globoff", "--location-trusted", "-J", "--remote-header-name",
  "--no-keepalive", "--tcp-nodelay", "--limit-rate", "-q", "--disable", "--raw", "--styled-output", "--no-progress-meter",
]);

interface DataPart {
  kind: "data" | "raw" | "binary" | "urlencode" | "json";
  value: string;
}

const encodeFormComponent = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");

/** Normalizes the argument list: splits `-sSL`, `-XPOST`, `-HName: v`. */
const normalizeArgs = (args: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-[A-Za-z#0-9]{2,}$/.test(a) || (/^-[A-Za-z]./.test(a) && !a.startsWith("--"))) {
      // Bundled short options; the first one taking an argument consumes the rest.
      let j = 1;
      while (j < a.length) {
        const flag = "-" + a[j];
        if (WITH_ARG.has(flag)) {
          out.push(flag);
          if (j + 1 < a.length) out.push(a.slice(j + 1));
          else if (i + 1 < args.length) out.push(args[++i]);
          j = a.length;
          break;
        }
        if (!SHORT_FLAGS.has(a[j])) {
          out.push(a); // not a bundle we understand; keep as is
          j = a.length;
          break;
        }
        out.push(flag);
        j++;
      }
      continue;
    }
    out.push(a);
    if (WITH_ARG.has(a) && i + 1 < args.length) out.push(args[++i]);
  }
  return out;
};

const ensureScheme = (url: string): string => {
  if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || url.startsWith("{{")) return url;
  return `http://${url}`;
};

const parseFormField = (spec: string, literal: boolean, warnings: string[]): BMultipartEntry => {
  const eq = spec.indexOf("=");
  const name = eq >= 0 ? spec.slice(0, eq) : spec;
  const rest = eq >= 0 ? spec.slice(eq + 1) : "";
  if (literal) return { name, type: "text", value: rest, enabled: true };
  // value[;type=...][;filename=...]; a "quoted" value is literal text.
  let value = "";
  let params = "";
  let quoted = false;
  if (rest.startsWith('"')) {
    quoted = true;
    let i = 1;
    while (i < rest.length && rest[i] !== '"') {
      if (rest[i] === "\\" && i + 1 < rest.length) {
        value += rest[i + 1];
        i += 2;
      } else value += rest[i++];
    }
    params = rest.slice(i + 1);
  } else {
    const m = /;(?:type|filename|headers|encoder)=/.exec(rest);
    value = m ? rest.slice(0, m.index) : rest;
    params = m ? rest.slice(m.index) : "";
  }
  const contentType = /;type=([^;]+)/.exec(params)?.[1]?.trim();
  const ct = contentType ? { contentType } : {};
  if (!quoted && value.startsWith("@")) return { name, type: "file", value: [value.slice(1)], enabled: true, ...ct };
  if (!quoted && value.startsWith("<")) {
    warnings.push(`表单字段“${name}”的内容取自文件（${value.slice(1)}），已改为上传该文件。`);
    return { name, type: "file", value: [value.slice(1)], enabled: true, ...ct };
  }
  return { name, type: "text", value, enabled: true, ...ct };
};

const encodeDataUrlencode = (spec: string, warnings: string[]): string => {
  // content | =content | name=content | @file | name@file
  const eq = spec.indexOf("=");
  const at = spec.indexOf("@");
  if (eq >= 0 && (at < 0 || eq < at)) {
    const name = spec.slice(0, eq);
    const content = spec.slice(eq + 1);
    return name ? `${name}=${encodeFormComponent(content)}` : encodeFormComponent(content);
  }
  if (at >= 0) {
    warnings.push(`--data-urlencode 引用了文件（${spec.slice(at + 1)}），导入时无法读取，已忽略。`);
    return "";
  }
  return encodeFormComponent(spec);
};

const isGraphqlPayload = (text: string): { query: string; variables?: unknown; operationName?: string } | null => {
  const v = parseJson(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.query !== "string") return null;
  if (Object.keys(o).some((k) => !["query", "variables", "operationName", "extensions"].includes(k))) return null;
  if (!/^\s*(?:query|mutation|subscription|fragment|\{|#)/.test(o.query)) return null;
  return { query: o.query, variables: o.variables, operationName: typeof o.operationName === "string" ? o.operationName : undefined };
};

export interface CurlOptions {
  /** Request name; defaults to `METHOD /path`. */
  name?: string;
  /** Force the request type; by default a GraphQL JSON payload becomes a GraphQL request. */
  type?: "http" | "graphql";
}

/** Parses a curl command into a Bruno request item; throws when the text is not a curl command. */
export const curlToBrunoItem = (text: string, warnings: string[] = [], options: CurlOptions = {}): BItem => {
  const found = findCommand(text, "curl");
  if (!found) throw new Error("不是 curl 命令");
  const args = normalizeArgs(found.args);

  let method: string | undefined;
  let url: string | undefined;
  const headers: BKeyValue[] = [];
  const data: DataPart[] = [];
  const form: BMultipartEntry[] = [];
  let user: string | undefined;
  let authKind: "basic" | "digest" | "ntlm" | "aws" = "basic";
  let awsSpec = "";
  let bearer: string | undefined;
  let getMode = false;
  let head = false;
  let compressed = false;
  let uploadFile: string | undefined;
  let maxRedirects: number | undefined;
  let timeoutMs: number | undefined;
  let jsonFlag = false;
  const extraUrls: string[] = [];

  const addHeader = (line: string) => {
    if (line.startsWith("@")) {
      warnings.push(`请求头取自文件（${line.slice(1)}），导入时无法读取，已忽略。`);
      return;
    }
    const colon = line.indexOf(":");
    if (colon < 0) {
      // `Name;` sends an empty header.
      if (line.endsWith(";")) headers.push({ name: line.slice(0, -1).trim(), value: "", enabled: true });
      return;
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!value) return; // `Name:` removes a curl default header
    headers.push({ name, value, enabled: true });
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i] ?? "";
    switch (a) {
      case "-X":
      case "--request":
        method = next().toUpperCase();
        break;
      case "-H":
      case "--header":
        addHeader(next());
        break;
      case "-d":
      case "--data":
      case "--data-ascii":
        data.push({ kind: "data", value: next() });
        break;
      case "--data-raw":
        data.push({ kind: "raw", value: next() });
        break;
      case "--data-binary":
        data.push({ kind: "binary", value: next() });
        break;
      case "--data-urlencode":
        data.push({ kind: "urlencode", value: next() });
        break;
      case "--json":
        data.push({ kind: "json", value: next() });
        jsonFlag = true;
        break;
      case "-F":
      case "--form":
        form.push(parseFormField(next(), false, warnings));
        break;
      case "--form-string":
        form.push(parseFormField(next(), true, warnings));
        break;
      case "-u":
      case "--user":
        user = next();
        break;
      case "--basic":
        authKind = "basic";
        break;
      case "--digest":
        authKind = "digest";
        break;
      case "--ntlm":
        authKind = "ntlm";
        break;
      case "--aws-sigv4":
        authKind = "aws";
        awsSpec = next();
        break;
      case "--oauth2-bearer":
        bearer = next();
        break;
      case "-b":
      case "--cookie": {
        const v = next();
        if (v.includes("=")) headers.push({ name: "Cookie", value: v, enabled: true });
        else warnings.push(`Cookie 取自文件（${v}），导入时无法读取，已忽略。`);
        break;
      }
      case "-A":
      case "--user-agent":
        headers.push({ name: "User-Agent", value: next(), enabled: true });
        break;
      case "-e":
      case "--referer":
        headers.push({ name: "Referer", value: next().replace(/;auto$/, ""), enabled: true });
        break;
      case "--url":
        if (url === undefined) url = next();
        else extraUrls.push(next());
        break;
      case "-G":
      case "--get":
        getMode = true;
        break;
      case "-I":
      case "--head":
        head = true;
        break;
      case "-T":
      case "--upload-file":
        uploadFile = next();
        break;
      case "--compressed":
        compressed = true;
        break;
      case "-L":
      case "--location":
        break; // redirects are followed by default
      case "--max-redirs": {
        const n = Number(next());
        if (Number.isFinite(n) && n >= 0) maxRedirects = Math.trunc(n);
        break;
      }
      case "-m":
      case "--max-time": {
        const n = Number(next());
        if (Number.isFinite(n) && n > 0) timeoutMs = Math.round(n * 1000);
        break;
      }
      case "-k":
      case "--insecure":
        warnings.push("curl 使用了 -k（忽略证书错误），需要在集合设置中单独开启。");
        break;
      case "-x":
      case "--proxy":
        next();
        warnings.push("curl 指定的代理未导入，网络路由在会话中设置。");
        break;
      case "-E":
      case "--cert":
      case "--key":
        next();
        warnings.push("curl 指定的客户端证书未导入，请在集合设置中配置。");
        break;
      default:
        if (a.startsWith("-") && a.length > 1) {
          if (WITH_ARG.has(a)) next();
          if (!IGNORED_SILENTLY.has(a)) warnings.push(`忽略了 curl 选项 ${a}。`);
        } else if (url === undefined) {
          url = a;
        } else {
          extraUrls.push(a);
        }
    }
  }

  if (url === undefined) throw new Error("curl 命令中没有 URL");
  if (extraUrls.length) warnings.push("curl 命令包含多个 URL，只导入了第一个。");
  url = ensureScheme(url);

  // Request body text (curl joins several -d with "&").
  const fileData = data.find((d) => (d.kind === "data" || d.kind === "binary" || d.kind === "json") && d.value.startsWith("@"));
  const dataText = data
    .filter((d) => d !== fileData)
    .map((d) => (d.kind === "urlencode" ? encodeDataUrlencode(d.value, warnings) : d.value))
    .filter((s, _i, all) => s !== "" || all.length === 1)
    .join("&");
  const hasData = data.length > 0;

  if (getMode && hasData) {
    const { base, query, hash } = splitUrl(url);
    const q = [query, dataText].filter(Boolean).join("&");
    url = `${base}${q ? `?${q}` : ""}${hash}`;
  }

  if (jsonFlag) {
    if (!headerValue(headers, "Content-Type")) headers.push({ name: "Content-Type", value: "application/json", enabled: true });
    if (!headerValue(headers, "Accept")) headers.push({ name: "Accept", value: "application/json", enabled: true });
  }
  if (compressed && !headerValue(headers, "Accept-Encoding")) {
    headers.push({ name: "Accept-Encoding", value: "deflate, gzip, br, zstd", enabled: true });
  }

  if (!method) {
    if (head) method = "HEAD";
    else if (uploadFile) method = "PUT";
    else if ((hasData && !getMode) || form.length) method = "POST";
    else method = "GET";
  }

  let body: BBody = emptyBody();
  const contentType = headerValue(headers, "Content-Type");
  let type: BItem["type"] = "http-request";
  if (form.length) {
    body.mode = "multipartForm";
    body.multipartForm = form;
    // curl -F sets the content type with its boundary; drop a hand-written one without it.
    const idx = headers.findIndex((h) => h.name.toLowerCase() === "content-type" && /^multipart\/form-data\s*$/i.test(h.value));
    if (idx >= 0) headers.splice(idx, 1);
  } else if (uploadFile || fileData) {
    const path = uploadFile ?? fileData!.value.slice(1);
    if (fileData?.kind === "data") warnings.push("curl -d @文件 会去掉文件中的换行，导入后按原文件发送。");
    body.mode = "file";
    body.file = [{ filePath: path, contentType: contentType || "", selected: true }];
  } else if (hasData && !getMode) {
    const gql = options.type !== "http" ? isGraphqlPayload(dataText) : null;
    if (gql && (options.type === "graphql" || !contentType || isJsonType(contentType))) {
      type = "graphql-request";
      body = emptyBody();
      body.mode = "graphql";
      body.graphql = {
        query: gql.query,
        variables: gql.variables === undefined || gql.variables === null ? "" : JSON.stringify(gql.variables, null, 2),
      };
    } else if (!contentType) {
      const parsed = dataText.length && !/^\s*[[{<]/.test(dataText) && /^[^=&\s]+=/.test(dataText) ? parseFormUrlEncoded(dataText) : null;
      if (parsed) {
        body.mode = "formUrlEncoded";
        body.formUrlEncoded = parsed;
      } else {
        body = rawBody(dataText, undefined);
      }
    } else {
      body = rawBody(dataText, contentType);
    }
  } else if (options.type === "graphql") {
    type = "graphql-request";
    body.mode = "graphql";
    body.graphql = { query: "", variables: "" };
  }

  let auth: BAuth = emptyAuth("none");
  if (bearer !== undefined) {
    auth = { mode: "bearer", bearer: { token: bearer } };
  } else if (user !== undefined) {
    const colon = user.indexOf(":");
    const username = colon >= 0 ? user.slice(0, colon) : user;
    const password = colon >= 0 ? user.slice(colon + 1) : "";
    if (colon < 0) warnings.push("curl -u 没有给出密码，导入后请补充。");
    if (authKind === "aws") {
      const [, , region = "", service = ""] = awsSpec.split(":");
      auth = { mode: "awsv4", awsv4: { accessKeyId: username, secretAccessKey: password, sessionToken: "", service, region, profileName: "" } };
    } else if (authKind === "ntlm") {
      const slash = username.indexOf("\\");
      auth = {
        mode: "ntlm",
        ntlm: { username: slash >= 0 ? username.slice(slash + 1) : username, password, domain: slash >= 0 ? username.slice(0, slash) : "" },
      };
    } else {
      auth = { mode: authKind, [authKind]: { username, password } };
    }
  }

  const settings: Record<string, unknown> = { encodeUrl: true };
  if (maxRedirects !== undefined) settings.maxRedirects = maxRedirects;
  if (timeoutMs !== undefined) settings.timeout = timeoutMs;

  const params = [...queryParamsOf(url), ...pathParamsOf(url)];
  return {
    type,
    name: options.name || requestNameFromUrl(method, url),
    settings,
    request: { method, url, headers, params, body, auth },
  };
};

/** cURL command -> request (pushes what could not be converted into `warnings`). */
export const curlToRequest = (text: string, warnings: string[] = [], options: CurlOptions = {}): ImportedRequest =>
  brunoItemToImported({ ...curlToBrunoItem(text, warnings, options), seq: 1 }) as ImportedRequest;
