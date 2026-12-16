// `grpcurl` and `websocat` commands -> a gRPC / WebSocket request. Messages may also come from
// `echo '...' |` in front of the command.

import type { ImportedRequest } from "./types";
import { emptyAuth, emptyBody, type BItem, type BKeyValue } from "./bruno/model";
import { brunoItemToImported } from "./bruno/collection";
import { findCommand, programName } from "./shellWords";
import { parseJson, prettyJson } from "./util";

/** Splits concatenated JSON values (`{"a":1} {"a":2}`), as grpcurl reads `-d`. */
export const splitJsonStream = (text: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      if (start < 0) start = i;
    } else if (c === "{" || c === "[") {
      if (depth === 0 && start < 0) start = i;
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    } else if (depth === 0 && !/\s/.test(c) && start < 0) {
      start = i;
    } else if (depth === 0 && /\s/.test(c) && start >= 0 && !/^[[{"]/.test(text[start])) {
      out.push(text.slice(start, i));
      start = -1;
    }
  }
  if (start >= 0) out.push(text.slice(start).trim());
  return out.filter((s) => s.trim());
};

/** `echo 'x' | cmd` / `printf '%s' 'x' | cmd`: the text piped into the command. */
const pipedInput = (commands: string[][], program: string): string | undefined => {
  const at = commands.findIndex((c) => programName(c[0]) === program);
  const prev = at > 0 ? commands[at - 1] : undefined;
  if (!prev) return undefined;
  const p = programName(prev[0]);
  if (p === "echo") return prev.slice(1).filter((w) => !/^-[neE]+$/.test(w)).join(" ");
  if (p === "printf") {
    // printf '%s\n' a b -> one line per argument; printf 'text' -> the text.
    if (prev.length > 2) return prev.slice(2).join(/\\n|\n/.test(prev[1]) ? "\n" : "");
    return (prev[1] ?? "").replace(/\\n/g, "\n");
  }
  return undefined;
};

/** Go-style flags: `-flag value`, `-flag=value`, `--flag value`. */
const readFlags = (args: string[], withValue: Set<string>) => {
  const flags: { name: string; value: string }[] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^--?([\w.-]+)(?:=([\s\S]*))?$/.exec(a);
    if (!m || /^-\d/.test(a)) {
      positional.push(a);
      continue;
    }
    if (m[2] !== undefined) flags.push({ name: m[1], value: m[2] });
    else if (withValue.has(m[1]) && i + 1 < args.length) flags.push({ name: m[1], value: args[++i] });
    else flags.push({ name: m[1], value: "" });
  }
  return { flags, positional };
};

const header = (line: string): BKeyValue | null => {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim(), enabled: true };
};

const GRPCURL_VALUE_FLAGS = new Set([
  "d", "H", "rpc-header", "reflect-header", "proto", "import-path", "protoset", "protoset-out", "authority", "servername",
  "cacert", "cert", "key", "max-time", "connect-timeout", "keepalive-time", "max-msg-sz", "format", "user-agent", "alts-handshaker-service",
  "alts-target-service-account", "msg-template",
]);

/** grpcurl invocation -> Bruno gRPC item. */
export const grpcurlToBrunoItem = (text: string, warnings: string[] = []): BItem => {
  const found = findCommand(text, "grpcurl");
  if (!found) throw new Error("不是 grpcurl 命令");
  const { flags, positional } = readFlags(found.args, GRPCURL_VALUE_FLAGS);
  if (positional.some((p) => p === "list" || p === "describe")) throw new Error("grpcurl list / describe 命令不能导入为请求");
  const [address, symbol] = positional;
  if (!address || !symbol) throw new Error("grpcurl 命令缺少地址或方法");
  const flag = (n: string) => flags.filter((f) => f.name === n).map((f) => f.value);
  const plaintext = flags.some((f) => f.name === "plaintext" && f.value !== "false");
  const headers = [...flag("H"), ...flag("rpc-header")].map(header).filter((h): h is BKeyValue => !!h);
  if (flag("reflect-header").length) warnings.push("-reflect-header 只用于服务器反射，未导入。");
  const protos = flag("proto");
  const importPaths = flag("import-path");
  if (protos.length > 1 || importPaths.length) warnings.push("请在集合设置中添加 .proto 文件和导入路径（-proto / -import-path）。");
  if (flag("protoset").length) warnings.push("不支持 -protoset，请改用服务器反射或 .proto 文件。");
  if (flags.some((f) => f.name === "insecure")) warnings.push("grpcurl 使用了 -insecure（忽略证书错误），需要在集合设置中单独开启。");
  if (flag("cert").length || flag("key").length) warnings.push("客户端证书未导入，请在集合设置中配置。");
  let data = flag("d")[0];
  if (data === "@") {
    data = pipedInput(found.commands, "grpcurl") ?? "";
    if (!data) warnings.push("grpcurl 从标准输入读取消息，导入后请补充消息内容。");
  }
  const messages = data ? splitJsonStream(data) : [];
  const method = symbol.includes("/") ? symbol : symbol.replace(/\.([^.]+)$/, "/$1");
  const host = address.replace(/^(?:grpcs?|https?):\/\//, "");
  const item: BItem = {
    type: "grpc-request",
    name: method.split("/").pop() || method,
    request: {
      url: `${plaintext ? "grpc" : "grpcs"}://${host}`,
      method: method.startsWith("/") ? method : `/${method}`,
      headers,
      auth: emptyAuth("inherit"),
      body: { ...emptyBody(), mode: "grpc", grpc: (messages.length ? messages : ["{}"]).map((m, i) => ({ name: `message ${i + 1}`, content: prettyJson(m) })) },
      ...(protos[0] ? { protoPath: protos[0] } : {}),
    },
  };
  return item;
};

const WEBSOCAT_VALUE_FLAGS = new Set(["H", "header", "protocol", "origin", "ping-interval", "ping-timeout", "max-messages", "max-messages-rev", "buffer-size", "ua", "user-agent", "basic-auth"]);

/** websocat invocation -> Bruno WebSocket item. */
export const websocatToBrunoItem = (text: string, warnings: string[] = []): BItem => {
  const found = findCommand(text, "websocat");
  if (!found) throw new Error("不是 websocat 命令");
  const { flags, positional } = readFlags(found.args, WEBSOCAT_VALUE_FLAGS);
  const url = positional.map((p) => p.replace(/^(?:ws-c|ws-l|autoreconnect):/, "")).find((p) => /^wss?:\/\//i.test(p));
  if (!url) throw new Error("websocat 命令中没有 ws:// 或 wss:// 地址");
  const flag = (n: string) => flags.filter((f) => f.name === n).map((f) => f.value);
  const headers = [...flag("H"), ...flag("header")].map(header).filter((h): h is BKeyValue => !!h);
  for (const o of flag("origin")) headers.push({ name: "Origin", value: o, enabled: true });
  for (const p of flag("protocol")) headers.push({ name: "Sec-WebSocket-Protocol", value: p, enabled: true });
  for (const ua of [...flag("ua"), ...flag("user-agent")]) headers.push({ name: "User-Agent", value: ua, enabled: true });
  const basic = flag("basic-auth")[0];
  const auth = basic
    ? { mode: "basic", basic: { username: basic.split(":")[0], password: basic.split(":").slice(1).join(":") } }
    : emptyAuth("inherit");
  if (flags.some((f) => f.name === "k" || f.name === "insecure")) warnings.push("websocat 使用了 -k（忽略证书错误），需要在集合设置中单独开启。");
  const binary = flags.some((f) => f.name === "b" || f.name === "binary");
  const piped = pipedInput(found.commands, "websocat");
  const messages = piped ? piped.split(/\n/).filter((m) => m.trim()) : [];
  const ping = Number(flag("ping-interval")[0]);
  return {
    type: "ws-request",
    name: url.replace(/^wss?:\/\//i, "").split(/[?#]/)[0],
    settings: { timeout: 0, keepAliveInterval: Number.isFinite(ping) && ping > 0 ? ping * 1000 : 0 },
    request: {
      url,
      method: "",
      headers,
      auth,
      body: {
        ...emptyBody(),
        mode: "ws",
        ws: messages.map((m, i) => ({ name: "", type: binary ? "binary" : parseJson(m) !== undefined ? "json" : "text", content: m, selected: i === 0 })),
      },
    },
  };
};

export const grpcurlToRequest = (text: string, warnings: string[] = []): ImportedRequest =>
  brunoItemToImported({ ...grpcurlToBrunoItem(text, warnings), seq: 1 }) as ImportedRequest;

export const websocatToRequest = (text: string, warnings: string[] = []): ImportedRequest =>
  brunoItemToImported({ ...websocatToBrunoItem(text, warnings), seq: 1 }) as ImportedRequest;

export const looksLikeGrpcurl = (text: string): boolean => /^\s*(?:\$\s+)?(?:\S+\|\s*)?grpcurl(?:\.exe)?\s/i.test(text) || /\|\s*grpcurl\s/.test(text);
export const looksLikeWebsocat = (text: string): boolean => /^\s*(?:\$\s+)?websocat(?:\.exe)?\s/i.test(text) || /\|\s*websocat\s/.test(text);
