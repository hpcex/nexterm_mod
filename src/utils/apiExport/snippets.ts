// Code snippets and commands from a resolved request: curl (bash and Windows cmd), PowerShell
// Invoke-WebRequest, Python requests, JavaScript fetch, Go net/http, grpcurl and websocat.

import type { PreparedGrpc, PreparedRequest, PreparedWebSocket } from "./types";
import { base64ToUtf8 } from "../apiImport/util";

type Header = { name: string; value: string };

const lower = (s: string) => s.toLowerCase();
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Multipart content types carry a boundary the client generates; never pass ours along. */
const headersFor = (req: PreparedRequest): Header[] =>
  req.body.kind === "multipart" ? req.headers.filter((h) => lower(h.name) !== "content-type") : req.headers;

const formEncode = (fields: { name: string; value: string }[]) =>
  fields.map((f) => `${encodeURIComponent(f.name)}=${encodeURIComponent(f.value)}`.replace(/%20/g, "+")).join("&");

// --- quoting --------------------------------------------------------------------------------------

export const bashQuote = (s: string): string => (/^[A-Za-z0-9_\-.,:/@%+=]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Inner text of a `"..."` argument under the C runtime's rules (backslashes only matter before a quote). */
const crtEscape = (s: string): string => {
  let out = "";
  let backslashes = 0;
  for (const ch of s) {
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    out += ch === '"' ? "\\".repeat(backslashes * 2 + 1) + '"' : "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  return out + "\\".repeat(backslashes * 2);
};

/** A cmd.exe argument in the style of Chrome's "Copy as cURL (cmd)": `^"...^"`, specials caret-escaped. */
export const cmdQuote = (s: string): string =>
  '^"' +
  crtEscape(s)
    .replace(/[^a-zA-Z0-9\s_\-:=+~'/.,?;()*`\\]/g, "^$&")
    .replace(/%(?=[a-zA-Z0-9_])/g, "%^")
    .replace(/\r?\n/g, "^\n\n") +
  '^"';

export const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** A double-quoted literal valid in JavaScript, Python and Go. */
const lit = (s: string): string => JSON.stringify(s);

// --- curl -----------------------------------------------------------------------------------------

interface CurlOptions {
  /** One option per line (default true). */
  multiline?: boolean;
}

const curlArgs = (req: PreparedRequest, quote: (s: string) => string, binary: string[]): string[][] => {
  const args: string[][] = [];
  const method = req.method.toUpperCase();
  const hasBody = req.body.kind !== "none";
  if (method === "HEAD" && !hasBody) args.push(["--head"]);
  else if (!(method === "GET" && !hasBody) && !(method === "POST" && hasBody)) args.push(["-X", quote(method)]);
  for (const h of headersFor(req)) args.push(["-H", quote(h.value === "" ? `${h.name};` : `${h.name}: ${h.value}`)]);
  if (req.headers.some((h) => lower(h.name) === "accept-encoding")) args.push(["--compressed"]);
  const body = req.body;
  switch (body.kind) {
    case "text":
      args.push(["--data-raw", quote(body.text)]);
      break;
    case "base64": {
      const text = base64ToUtf8(body.data);
      args.push(text !== undefined ? ["--data-raw", quote(text)] : binary);
      break;
    }
    case "form":
      for (const f of body.fields) args.push(["--data-urlencode", quote(`${encodeURIComponent(f.name).replace(/%20/g, "+")}=${f.value}`)]);
      if (!body.fields.length) args.push(["--data-raw", quote("")]);
      break;
    case "multipart":
      for (const p of body.parts) {
        if ("filePath" in p) args.push(["-F", quote(`${p.name}=@${p.filePath}${p.contentType ? `;type=${p.contentType}` : ""}`)]);
        else if (p.contentType) args.push(["-F", quote(`${p.name}="${p.value.replace(/[\\"]/g, "\\$&")}";type=${p.contentType}`)]);
        else args.push(["--form-string", quote(`${p.name}=${p.value}`)]);
      }
      break;
    case "file":
      args.push(["--data-binary", quote(`@${body.filePath}`)]);
      break;
  }
  return args;
};

const joinCommand = (head: string, args: string[][], multiline: boolean, continuation: string): string =>
  multiline ? [head, ...args.map((a) => `  ${a.join(" ")}`)].join(` ${continuation}\n`) : [head, ...args.map((a) => a.join(" "))].join(" ");

const binaryBody = (req: PreparedRequest) => req.body.kind === "base64" && base64ToUtf8(req.body.data) === undefined;

/** curl for bash / zsh. A binary body is piped through `base64 -d`. */
export const toCurl = (req: PreparedRequest, options: CurlOptions = {}): string => {
  const args = curlArgs(req, bashQuote, ["--data-binary", "@-"]);
  const prefix = binaryBody(req) && req.body.kind === "base64" ? `echo ${bashQuote(req.body.data)} | base64 -d | ` : "";
  return prefix + joinCommand(`curl ${bashQuote(req.url)}`, args, options.multiline !== false, "\\");
};

/** curl for Windows cmd.exe (curl.exe ships with Windows 10+). */
export const toCurlCmd = (req: PreparedRequest, options: CurlOptions = {}): string => {
  const args = curlArgs(req, cmdQuote, ["--data-binary", cmdQuote("@request-body.bin")]);
  const note = binaryBody(req) ? "REM 请先把二进制请求体保存为 request-body.bin\n" : "";
  return note + joinCommand(`curl ${cmdQuote(req.url)}`, args, options.multiline !== false, "^");
};

// --- PowerShell -----------------------------------------------------------------------------------

const STANDARD_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "MERGE"];

export const toPowerShell = (req: PreparedRequest): string => {
  const lines: string[] = [];
  const params: string[] = [`-Uri ${psQuote(req.url)}`];
  const method = req.method.toUpperCase();
  params.push(STANDARD_METHODS.includes(method) ? `-Method ${method}` : `-CustomMethod ${psQuote(method)}`);
  let contentType: string | undefined;
  let userAgent: string | undefined;
  const headers: Header[] = [];
  for (const h of headersFor(req)) {
    if (lower(h.name) === "content-type") contentType = h.value;
    else if (lower(h.name) === "user-agent") userAgent = h.value;
    else headers.push(h);
  }
  if (headers.length) {
    lines.push("$headers = @{");
    for (const h of headers) lines.push(`    ${psQuote(h.name)} = ${psQuote(h.value)}`);
    lines.push("}");
    params.push("-Headers $headers");
  }
  if (contentType) params.push(`-ContentType ${psQuote(contentType)}`);
  if (userAgent) params.push(`-UserAgent ${psQuote(userAgent)}`);
  const body = req.body;
  switch (body.kind) {
    case "text":
      lines.push(`$body = ${psQuote(body.text)}`);
      params.push("-Body $body");
      break;
    case "base64":
      lines.push(`$body = [System.Convert]::FromBase64String(${psQuote(body.data)})`);
      params.push("-Body $body");
      break;
    case "form":
      lines.push(`$body = ${psQuote(formEncode(body.fields))}`);
      params.push("-Body $body");
      if (!contentType) params.push("-ContentType 'application/x-www-form-urlencoded'");
      break;
    case "multipart": {
      lines.unshift("# -Form 需要 PowerShell 7 或更高版本");
      lines.push("$form = @{");
      for (const p of body.parts) lines.push(`    ${psQuote(p.name)} = ${"filePath" in p ? `Get-Item -LiteralPath ${psQuote(p.filePath)}` : psQuote(p.value)}`);
      lines.push("}");
      params.push("-Form $form");
      break;
    }
    case "file":
      params.push(`-InFile ${psQuote(body.filePath)}`);
      break;
  }
  lines.push(`$response = Invoke-WebRequest ${params.join(" `\n    ")}`);
  lines.push("$response.Content");
  return lines.join("\n");
};

// --- Python requests ------------------------------------------------------------------------------

const pyHeaders = (headers: Header[]) => (headers.length ? `{\n${headers.map((h) => `    ${lit(h.name)}: ${lit(h.value)},`).join("\n")}\n}` : "{}");

export const toPythonRequests = (req: PreparedRequest): string => {
  const imports = ["import requests"];
  const lines: string[] = [];
  const kwargs: string[] = [];
  lines.push(`url = ${lit(req.url)}`);
  const headers = headersFor(req);
  if (headers.length) {
    lines.push(`headers = ${pyHeaders(headers)}`);
    kwargs.push("headers=headers");
  }
  const body = req.body;
  switch (body.kind) {
    case "text":
      lines.push(`payload = ${lit(body.text)}`);
      kwargs.push('data=payload.encode("utf-8")');
      break;
    case "base64":
      imports.push("import base64");
      lines.push(`payload = base64.b64decode(${lit(body.data)})`);
      kwargs.push("data=payload");
      break;
    case "form":
      lines.push(`payload = [\n${body.fields.map((f) => `    (${lit(f.name)}, ${lit(f.value)}),`).join("\n")}\n]`);
      kwargs.push("data=payload");
      break;
    case "multipart":
      lines.push(
        `files = [\n${body.parts
          .map((p) =>
            "filePath" in p
              ? `    (${lit(p.name)}, (${lit(fileName(p.filePath))}, open(${lit(p.filePath)}, "rb")${p.contentType ? `, ${lit(p.contentType)}` : ""})),`
              : `    (${lit(p.name)}, (None, ${lit(p.value)}${p.contentType ? `, ${lit(p.contentType)}` : ""})),`,
          )
          .join("\n")}\n]`,
      );
      kwargs.push("files=files");
      break;
    case "file":
      lines.push(`payload = open(${lit(body.filePath)}, "rb")`);
      kwargs.push("data=payload");
      break;
  }
  lines.push(`response = requests.request(${lit(req.method.toUpperCase())}, url${kwargs.map((k) => `, ${k}`).join("")})`);
  lines.push("print(response.status_code)");
  lines.push("print(response.text)");
  return `${imports.join("\n")}\n\n${lines.join("\n")}\n`;
};

// --- JavaScript fetch -----------------------------------------------------------------------------

export const toJavaScriptFetch = (req: PreparedRequest): string => {
  const pre: string[] = [];
  const init: string[] = [`  method: ${lit(req.method.toUpperCase())},`];
  const headers = headersFor(req);
  const dup = new Set<string>();
  const duplicated = headers.some((h) => (dup.has(lower(h.name)) ? true : (dup.add(lower(h.name)), false)));
  if (headers.length) {
    init.push(
      duplicated
        ? `  headers: [\n${headers.map((h) => `    [${lit(h.name)}, ${lit(h.value)}],`).join("\n")}\n  ],`
        : `  headers: {\n${headers.map((h) => `    ${lit(h.name)}: ${lit(h.value)},`).join("\n")}\n  },`,
    );
  }
  const body = req.body;
  let usesFs = false;
  switch (body.kind) {
    case "text":
      init.push(`  body: ${lit(body.text)},`);
      break;
    case "base64":
      init.push(`  body: Uint8Array.from(atob(${lit(body.data)}), (c) => c.charCodeAt(0)),`);
      break;
    case "form":
      init.push(`  body: new URLSearchParams([\n${body.fields.map((f) => `    [${lit(f.name)}, ${lit(f.value)}],`).join("\n")}\n  ]),`);
      break;
    case "multipart":
      pre.push("const form = new FormData();");
      for (const p of body.parts) {
        if ("filePath" in p) {
          usesFs = true;
          pre.push(`form.append(${lit(p.name)}, await fs.openAsBlob(${lit(p.filePath)}${p.contentType ? `, { type: ${lit(p.contentType)} }` : ""}), ${lit(fileName(p.filePath))});`);
        } else if (p.contentType) {
          pre.push(`form.append(${lit(p.name)}, new Blob([${lit(p.value)}], { type: ${lit(p.contentType)} }));`);
        } else {
          pre.push(`form.append(${lit(p.name)}, ${lit(p.value)});`);
        }
      }
      init.push("  body: form,");
      break;
    case "file":
      usesFs = true;
      init.push(`  body: await fs.promises.readFile(${lit(body.filePath)}),`);
      break;
  }
  const head = usesFs ? ['import fs from "node:fs";', ""] : [];
  return [
    ...head,
    ...pre,
    ...(pre.length ? [""] : []),
    `const response = await fetch(${lit(req.url)}, {`,
    ...init,
    "});",
    "console.log(response.status);",
    "console.log(await response.text());",
    "",
  ].join("\n");
};

// --- Go net/http ----------------------------------------------------------------------------------

export const toGoNetHttp = (req: PreparedRequest): string => {
  const imports = new Set(["fmt", "io", "net/http"]);
  const pre: string[] = [];
  let payload = "nil";
  let multipartWriter = false;
  const body = req.body;
  switch (body.kind) {
    case "text":
      imports.add("strings");
      pre.push(`\tpayload := strings.NewReader(${lit(body.text)})`);
      payload = "payload";
      break;
    case "base64":
      imports.add("bytes");
      imports.add("encoding/base64");
      pre.push(`\tdata, err := base64.StdEncoding.DecodeString(${lit(body.data)})`, "\tif err != nil {", "\t\tpanic(err)", "\t}", "\tpayload := bytes.NewReader(data)");
      payload = "payload";
      break;
    case "form":
      imports.add("net/url");
      imports.add("strings");
      pre.push("\tform := url.Values{}");
      for (const f of body.fields) pre.push(`\tform.Add(${lit(f.name)}, ${lit(f.value)})`);
      pre.push("\tpayload := strings.NewReader(form.Encode())");
      payload = "payload";
      break;
    case "multipart":
      imports.add("bytes");
      imports.add("mime/multipart");
      pre.push("\tpayload := &bytes.Buffer{}", "\twriter := multipart.NewWriter(payload)");
      for (const p of body.parts) {
        if ("filePath" in p) {
          imports.add("os");
          imports.add("path/filepath");
          pre.push(
            "\t{",
            `\t\tfile, err := os.Open(${lit(p.filePath)})`,
            "\t\tif err != nil {",
            "\t\t\tpanic(err)",
            "\t\t}",
            `\t\tpart, err := writer.CreateFormFile(${lit(p.name)}, filepath.Base(${lit(p.filePath)}))`,
            "\t\tif err != nil {",
            "\t\t\tpanic(err)",
            "\t\t}",
            "\t\tif _, err := io.Copy(part, file); err != nil {",
            "\t\t\tpanic(err)",
            "\t\t}",
            "\t\tfile.Close()",
            "\t}",
          );
        } else {
          pre.push(`\tif err := writer.WriteField(${lit(p.name)}, ${lit(p.value)}); err != nil {`, "\t\tpanic(err)", "\t}");
        }
      }
      pre.push("\tif err := writer.Close(); err != nil {", "\t\tpanic(err)", "\t}");
      payload = "payload";
      multipartWriter = true;
      break;
    case "file":
      imports.add("os");
      pre.push(`\tpayload, err := os.Open(${lit(body.filePath)})`, "\tif err != nil {", "\t\tpanic(err)", "\t}", "\tdefer payload.Close()");
      payload = "payload";
      break;
  }
  const declaresErr = body.kind === "base64" || body.kind === "file";
  const lines = [
    "package main",
    "",
    "import (",
    ...[...imports].sort().map((i) => `\t${lit(i)}`),
    ")",
    "",
    "func main() {",
    `\tendpoint := ${lit(req.url)}`,
    ...pre,
    `\treq, ${declaresErr ? "err =" : "err :="} http.NewRequest(${lit(req.method.toUpperCase())}, endpoint, ${payload})`,
    "\tif err != nil {",
    "\t\tpanic(err)",
    "\t}",
    ...headersFor(req).map((h) => `\treq.Header.Add(${lit(h.name)}, ${lit(h.value)})`),
    ...(multipartWriter ? ["\treq.Header.Set(\"Content-Type\", writer.FormDataContentType())"] : []),
    "\tres, err := http.DefaultClient.Do(req)",
    "\tif err != nil {",
    "\t\tpanic(err)",
    "\t}",
    "\tdefer res.Body.Close()",
    "\tbody, err := io.ReadAll(res.Body)",
    "\tif err != nil {",
    "\t\tpanic(err)",
    "\t}",
    "\tfmt.Println(res.Status)",
    "\tfmt.Println(string(body))",
    "}",
    "",
  ];
  return lines.join("\n");
};

// --- grpcurl / websocat ---------------------------------------------------------------------------

/** `grpc://host:port/...` -> `host:port`. */
const grpcAddress = (url: string): string => url.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");

export const toGrpcurl = (req: PreparedGrpc, options: CurlOptions = {}): string => {
  const args: string[][] = [];
  if (req.plaintext) args.push(["-plaintext"]);
  if (req.insecure) args.push(["-insecure"]);
  for (const p of req.importPaths) args.push(["-import-path", bashQuote(p)]);
  for (const p of req.protoFiles) args.push(["-proto", bashQuote(p)]);
  for (const m of req.metadata) args.push(["-H", bashQuote(`${m.name}: ${m.value}`)]);
  if (req.messages.length) args.push(["-d", bashQuote(req.messages.join("\n"))]);
  args.push([bashQuote(grpcAddress(req.url))], [bashQuote(req.method.replace(/^\//, ""))]);
  return joinCommand("grpcurl", args, options.multiline !== false, "\\");
};

export const toWebsocat = (req: PreparedWebSocket, options: CurlOptions = {}): string => {
  const args: string[][] = req.headers.map((h) => ["-H", bashQuote(`${h.name}: ${h.value}`)]);
  args.push([bashQuote(req.url)]);
  const command = joinCommand("websocat", args, options.multiline !== false, "\\");
  const messages = req.messages.flatMap((m) => m.split(/\r?\n/)).filter((m) => m.length);
  if (!messages.length) return command;
  const input = messages.length === 1 ? `echo ${bashQuote(messages[0])}` : `printf '%s\\n' ${messages.map(bashQuote).join(" ")}`;
  return `${input} | ${command}`;
};

export type SnippetLanguage = "curl" | "curl-cmd" | "powershell" | "python" | "javascript" | "go";

export const SNIPPET_LANGUAGES: { id: SnippetLanguage; label: string }[] = [
  { id: "curl", label: "cURL (bash)" },
  { id: "curl-cmd", label: "cURL (cmd)" },
  { id: "powershell", label: "PowerShell" },
  { id: "python", label: "Python requests" },
  { id: "javascript", label: "JavaScript fetch" },
  { id: "go", label: "Go net/http" },
];

export const toSnippet = (language: SnippetLanguage, req: PreparedRequest): string => {
  switch (language) {
    case "curl":
      return toCurl(req);
    case "curl-cmd":
      return toCurlCmd(req);
    case "powershell":
      return toPowerShell(req);
    case "python":
      return toPythonRequests(req);
    case "javascript":
      return toJavaScriptFetch(req);
    case "go":
      return toGoNetHttp(req);
  }
};
