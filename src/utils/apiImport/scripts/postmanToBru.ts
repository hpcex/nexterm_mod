// Postman scripts (`pm.*`, legacy `postman.*` / `tests[...]` / `responseBody`) -> Bruno's script
// API (`bru.*`, `req`, `res`, `test`, `expect`). The translation tables are Bruno's
// (packages/bruno-converters/src/utils/postman-to-bruno-translator.js and
// postman-status-assertions.js, https://github.com/usebruno/bruno, MIT License, Copyright (c)
// Anoop M D, Anusree P S and Contributors); Bruno applies them to a jscodeshift AST, this port to
// member chains found by a tokenizer, which keeps the rest of the script byte for byte.

import { joinTokens, matchingBracket, nextSignificant, prevSignificant, splitArgs, tokenizeJs, type JsToken } from "./jsTokens";
import { remainingChains, translateChains, type ChainRule } from "./translate";

const SIMPLE: Record<string, string> = {
  // Global variables
  "pm.globals.get": "bru.getGlobalEnvVar",
  "pm.globals.set": "bru.setGlobalEnvVar",
  "pm.globals.has": "bru.hasGlobalEnvVar",
  "pm.globals.replaceIn": "bru.interpolate",
  "pm.globals.unset": "bru.deleteGlobalEnvVar",
  "pm.globals.toObject": "bru.getAllGlobalEnvVars",
  "pm.globals.clear": "bru.deleteAllGlobalEnvVars",
  // Environment variables
  "pm.environment.get": "bru.getEnvVar",
  "pm.environment.set": "bru.setEnvVar",
  "pm.environment.name": "bru.getEnvName()",
  "pm.environment.unset": "bru.deleteEnvVar",
  "pm.environment.replaceIn": "bru.interpolate",
  "pm.environment.toObject": "bru.getAllEnvVars",
  "pm.environment.clear": "bru.deleteAllEnvVars",
  // Variables
  "pm.variables.get": "bru.getVar",
  "pm.variables.set": "bru.setVar",
  "pm.variables.has": "bru.hasVar",
  "pm.variables.toObject": "bru.getAllVars",
  "pm.variables.replaceIn": "bru.interpolate",
  // Collection variables
  "pm.collectionVariables.get": "bru.getCollectionVar",
  "pm.collectionVariables.set": "bru.setCollectionVar",
  "pm.collectionVariables.has": "bru.hasCollectionVar",
  "pm.collectionVariables.unset": "bru.deleteCollectionVar",
  "pm.collectionVariables.replaceIn": "bru.interpolate",
  "pm.collectionVariables.clear": "bru.deleteAllCollectionVars",
  "pm.collectionVariables.toObject": "bru.getAllCollectionVars",
  // Testing
  "pm.test": "test",
  "pm.expect": "expect",
  "pm.expect.fail": "expect.fail",
  // Info
  "pm.info.requestName": "req.getName()",
  // Request headers
  "pm.request.headers.remove": "req.deleteHeader",
  "pm.request.headers.get": "req.headerList.get",
  "pm.request.headers.has": "req.headerList.has",
  "pm.request.headers.one": "req.headerList.one",
  "pm.request.headers.all": "req.headerList.all",
  "pm.request.headers.idx": "req.headerList.idx",
  "pm.request.headers.count": "req.headerList.count",
  "pm.request.headers.indexOf": "req.headerList.indexOf",
  "pm.request.headers.find": "req.headerList.find",
  "pm.request.headers.filter": "req.headerList.filter",
  "pm.request.headers.each": "req.headerList.each",
  "pm.request.headers.map": "req.headerList.map",
  "pm.request.headers.reduce": "req.headerList.reduce",
  "pm.request.headers.toObject": "req.headerList.toObject",
  "pm.request.headers.toString": "req.headerList.toString",
  "pm.request.headers.toJSON": "req.headerList.toJSON",
  "pm.request.headers.clear": "req.headerList.clear",
  // Response headers (read-only PropertyList)
  "pm.response.headers.has": "res.headerList.has",
  "pm.response.headers.one": "res.headerList.one",
  "pm.response.headers.all": "res.headerList.all",
  "pm.response.headers.idx": "res.headerList.idx",
  "pm.response.headers.count": "res.headerList.count",
  "pm.response.headers.indexOf": "res.headerList.indexOf",
  "pm.response.headers.find": "res.headerList.find",
  "pm.response.headers.filter": "res.headerList.filter",
  "pm.response.headers.each": "res.headerList.each",
  "pm.response.headers.map": "res.headerList.map",
  "pm.response.headers.reduce": "res.headerList.reduce",
  "pm.response.headers.toObject": "res.headerList.toObject",
  "pm.response.headers.toString": "res.headerList.toString",
  "pm.response.headers.toJSON": "res.headerList.toJSON",
  // Request properties
  "pm.request.url.getHost": "req.getHost",
  "pm.request.url.getPath": "req.getPath",
  "pm.request.url.getQueryString": "req.getQueryString",
  "pm.request.url.variables": "req.getPathParams()",
  "pm.request.url": "req.getUrl()",
  "pm.request.method": "req.getMethod()",
  "pm.request.headers": "req.getHeaders()",
  "pm.request.body": "req.getBody()",
  // Legacy global request object
  "request.url": "req.getUrl()",
  "request.method": "req.getMethod()",
  "request.headers": "req.getHeaders()",
  "request.body": "req.getBody()",
  "request.name": "req.getName()",
  // Response properties
  "pm.response.json": "res.getBody",
  "pm.response.code": "res.getStatus()",
  "pm.response.status": "res.statusText",
  "pm.response.responseTime": "res.getResponseTime()",
  "pm.response.statusText": "res.statusText",
  "pm.response.headers": "res.getHeaders()",
  "pm.response.size": "res.getSize",
  "pm.response.responseSize": "res.getSize().body",
  "pm.response.size().body": "res.getSize().body",
  "pm.response.size().header": "res.getSize().header",
  "pm.response.size().total": "res.getSize().total",
  // Cookies
  "pm.cookies.jar": "bru.cookies.jar",
  "pm.cookies.jar().get": "bru.cookies.jar().getCookie",
  "pm.cookies.jar().getAll": "bru.cookies.jar().getCookies",
  "pm.cookies.jar().set": "bru.cookies.jar().setCookie",
  "pm.cookies.jar().unset": "bru.cookies.jar().deleteCookie",
  "pm.cookies.jar().clear": "bru.cookies.jar().deleteCookies",
  "pm.cookies.get": "bru.cookies.get",
  "pm.cookies.has": "bru.cookies.has",
  "pm.cookies.toObject": "bru.cookies.toObject",
  "pm.cookies.toString": "bru.cookies.toString",
  "pm.cookies.clear": "bru.cookies.clear",
  "pm.cookies.remove": "bru.cookies.delete",
  "pm.cookies.one": "bru.cookies.one",
  "pm.cookies.all": "bru.cookies.all",
  "pm.cookies.idx": "bru.cookies.idx",
  "pm.cookies.count": "bru.cookies.count",
  "pm.cookies.indexOf": "bru.cookies.indexOf",
  "pm.cookies.find": "bru.cookies.find",
  "pm.cookies.filter": "bru.cookies.filter",
  "pm.cookies.each": "bru.cookies.each",
  "pm.cookies.map": "bru.cookies.map",
  "pm.cookies.reduce": "bru.cookies.reduce",
  "pm.cookies.add": "bru.cookies.add",
  "pm.cookies.append": "bru.cookies.append",
  "pm.cookies.upsert": "bru.cookies.upsert",
  "pm.cookies.prepend": "bru.cookies.add",
  "pm.cookies.insert": "bru.cookies.add",
  "pm.cookies.insertAfter": "bru.cookies.add",
  // Execution control
  "pm.execution.skipRequest": "bru.runner.skipRequest",
  // Iteration data
  "pm.iterationData.get": "bru.runner.iterationData.get",
  "pm.iterationData.has": "bru.runner.iterationData.has",
  "pm.iterationData.unset": "bru.runner.iterationData.unset",
  "pm.iterationData.toObject": "bru.runner.iterationData.get",
  "pm.iterationData.toJSON": "bru.runner.iterationData.stringify",
  "pm.info.iteration": "bru.runner.iterationIndex",
  "pm.info.iterationCount": "bru.runner.totalIterations",
  // Visualizer
  "pm.visualizer.clear": "bru.clearVisualizations",
  // Legacy Postman API (postman.* is read as pm.*)
  "pm.setEnvironmentVariable": "bru.setEnvVar",
  "pm.getEnvironmentVariable": "bru.getEnvVar",
  "pm.clearEnvironmentVariable": "bru.deleteEnvVar",
  "pm.clearEnvironmentVariables": "bru.deleteAllEnvVars",
  "pm.setGlobalVariable": "bru.setGlobalEnvVar",
  "pm.getGlobalVariable": "bru.getGlobalEnvVar",
  "pm.clearGlobalVariable": "bru.deleteGlobalEnvVar",
  "pm.clearGlobalVariables": "bru.deleteAllGlobalEnvVars",
  // Legacy response properties
  "responseCode.code": "res.getStatus()",
  "responseCode.name": "res.statusText",
};

const isSimpleOperand = (s: string) => /^(?:[\w$.]+|'[^']*'|"[^"]*"|`[^`$]*`)$/.test(s.trim());
const paren = (s: string) => (isSimpleOperand(s) ? s : `(${s})`);

const expectBody = (chain: string) => (args: string[]) => `expect(res.getBody()).${chain}(${args.join(", ")})`;

/** The top-level properties of an object literal (`null` when the text is not one). */
const objectProperties = (text: string): { key: string; value: string }[] | null => {
  const tokens = tokenizeJs(text.trim());
  if (tokens[0]?.text !== "{") return null;
  const close = matchingBracket(tokens, 0);
  if (close !== tokens.length - 1) return null;
  const props: { key: string; value: string }[] = [];
  let depth = 0;
  let key: string | null = null;
  let cur = "";
  const flush = () => {
    if (key !== null) props.push({ key, value: cur.trim() });
    key = null;
    cur = "";
  };
  for (let j = 1; j < close; j++) {
    const t = tokens[j];
    if (t.type === "punct" && "([{".includes(t.text)) depth++;
    if (t.type === "punct" && ")]}".includes(t.text)) depth--;
    if (depth === 0 && key === null && (t.type === "ident" || t.type === "string")) {
      const n = nextSignificant(tokens, j + 1);
      if (n >= 0 && tokens[n].text === ":") {
        key = t.type === "string" ? t.text.slice(1, -1) : t.text;
        j = n;
        continue;
      }
    }
    if (depth === 0 && t.text === ",") {
      flush();
      continue;
    }
    if (key !== null) cur += t.text;
  }
  flush();
  return props;
};

/** `{ key: k, value: v }` -> [k, v] (either order, quoted or bare property names). */
const keyValueObject = (text: string): [string, string] | null => {
  const props = objectProperties(text);
  const key = props?.find((p) => p.key === "key")?.value;
  const value = props?.find((p) => p.key === "value")?.value;
  return key !== undefined && value !== undefined ? [key, value] : null;
};

const unquoteJs = (s: string) => (/^(['"]).*\1$/s.test(s.trim()) ? s.trim().slice(1, -1) : null);

/** `[{ key: 'a', value: x }, ...]` -> `{ "a": x }` (Postman header / form lists in pm.sendRequest). */
const keyValueArrayToObject = (text: string): string | null => {
  const tokens = tokenizeJs(text.trim());
  if (tokens[0]?.text !== "[" || matchingBracket(tokens, 0) !== tokens.length - 1) return null;
  const entries = splitArgs(tokens, 0, tokens.length - 1).filter(Boolean);
  const pairs: string[] = [];
  for (const e of entries) {
    const kv = keyValueObject(e);
    if (!kv) return null;
    const name = unquoteJs(kv[0]);
    pairs.push(`${name !== null ? JSON.stringify(name) : `[${kv[0]}]`}: ${kv[1]}`);
  }
  return `{ ${pairs.join(", ")} }`;
};

/** Postman's request options for pm.sendRequest -> the axios-style options of bru.sendRequest. */
const sendRequestOptions = (text: string): string => {
  const props = objectProperties(text);
  if (!props) return text;
  const out: { key: string; value: string }[] = [];
  let contentType: string | undefined;
  for (const p of props) {
    if (p.key === "header" || p.key === "headers") {
      out.push({ key: "headers", value: keyValueArrayToObject(p.value) ?? p.value });
    } else if (p.key === "body") {
      const body = objectProperties(p.value);
      const mode = unquoteJs(body?.find((b) => b.key === "mode")?.value ?? "");
      const content = mode ? body?.find((b) => b.key === mode)?.value : undefined;
      if (mode === "raw" && content !== undefined) out.push({ key: "data", value: content });
      else if ((mode === "urlencoded" || mode === "formdata") && content !== undefined) {
        out.push({ key: "data", value: keyValueArrayToObject(content) ?? content });
        contentType = mode === "urlencoded" ? "application/x-www-form-urlencoded" : "multipart/form-data";
      } else out.push(p);
    } else out.push(p);
  }
  if (contentType) {
    const headers = out.find((p) => p.key === "headers");
    const ct = `"Content-Type": ${JSON.stringify(contentType)}`;
    if (!headers) out.push({ key: "headers", value: `{ ${ct} }` });
    else if (/^\{\s*\}$/.test(headers.value)) headers.value = `{ ${ct} }`;
    else if (headers.value.startsWith("{")) headers.value = headers.value.replace(/\s*\}$/, `, ${ct} }`);
  }
  return `{\n${out.map((p) => `  ${/^[A-Za-z_$][\w$]*$/.test(p.key) ? p.key : JSON.stringify(p.key)}: ${p.value}`).join(",\n")}\n}`;
};

/** The response callback of pm.sendRequest: async, and `res.json()` -> `res.data` and so on. */
const sendRequestCallback = (text: string): string => {
  const tokens = tokenizeJs(text.trim());
  let i = nextSignificant(tokens, 0);
  if (i < 0) return text;
  let isFunction = false;
  if (tokens[i].text === "async") return text.trim();
  if (tokens[i].text === "function") {
    isFunction = true;
    i = nextSignificant(tokens, i + 1);
    if (i >= 0 && tokens[i].type === "ident") i = nextSignificant(tokens, i + 1);
  }
  const params: string[] = [];
  if (i >= 0 && tokens[i].text === "(") {
    const close = matchingBracket(tokens, i);
    params.push(...splitArgs(tokens, i, close));
  } else if (i >= 0 && tokens[i].type === "ident") params.push(tokens[i].text);
  const resName = params[1] && /^[A-Za-z_$][\w$]*$/.test(params[1]) ? params[1] : "response";
  const map: Record<string, string> = { json: "data", text: "data", code: "status", status: "statusText" };
  let out = "";
  for (let j = 0; j < tokens.length; j++) {
    const t = tokens[j];
    const dot = nextSignificant(tokens, j + 1);
    const prop = dot >= 0 && tokens[dot].text === "." ? nextSignificant(tokens, dot + 1) : -1;
    const prev = prevSignificant(tokens, j);
    if (t.type === "ident" && t.text === resName && prop >= 0 && map[tokens[prop].text] && !(prev >= 0 && tokens[prev].text === ".")) {
      const name = tokens[prop].text;
      out += `${resName}.${map[name]}`;
      j = prop;
      if (name === "json" || name === "text") {
        const open = nextSignificant(tokens, prop + 1);
        if (open >= 0 && tokens[open].text === "(" && nextSignificant(tokens, open + 1) === open + 1 && tokens[open + 1]?.text === ")") j = open + 1;
      }
      continue;
    }
    out += t.text;
  }
  out = out.trim();
  return isFunction ? `async ${out.replace(/^function\s+\(/, "function(")}` : `async ${out}`;
};

/** Whether `await` is allowed at token `i`: top level, or inside an async function. */
const awaitAllowed = (tokens: JsToken[], i: number): boolean => {
  const stack: boolean[] = []; // per open `{`: is it a non-async function body?
  for (let j = 0; j < i; j++) {
    const t = tokens[j];
    if (t.type !== "punct") continue;
    if (t.text === "{") {
      const p = prevSignificant(tokens, j);
      let fn = false;
      let isAsync = false;
      if (p >= 0 && tokens[p].text === "=>") {
        fn = true;
        // `async (a) => {` / `async a => {`
        let q = prevSignificant(tokens, p);
        if (q >= 0 && tokens[q].text === ")") {
          let depth = 0;
          for (; q >= 0; q--) {
            if (tokens[q].text === ")") depth++;
            else if (tokens[q].text === "(" && --depth === 0) break;
          }
        }
        const before = prevSignificant(tokens, q);
        isAsync = before >= 0 && tokens[before].text === "async";
      } else if (p >= 0 && tokens[p].text === ")") {
        let depth = 0;
        let q = p;
        for (; q >= 0; q--) {
          if (tokens[q].text === ")") depth++;
          else if (tokens[q].text === "(" && --depth === 0) break;
        }
        const before = prevSignificant(tokens, q);
        const word = before >= 0 ? tokens[before].text : "";
        if (!["if", "for", "while", "switch", "catch", "with"].includes(word)) {
          fn = true;
          let w = before;
          if (tokens[w]?.type === "ident" && word !== "function") w = prevSignificant(tokens, w);
          if (tokens[w]?.text === "function") w = prevSignificant(tokens, w);
          isAsync = w >= 0 && tokens[w].text === "async";
        }
      }
      stack.push(fn && !isAsync);
    } else if (t.text === "}") stack.pop();
  }
  return !stack.includes(true);
};

/** pm.sendRequest(options, callback) -> await bru.sendRequest(options, async callback). */
const translateSendRequest = (code: string): string => {
  if (!/\bpm\s*\.\s*sendRequest\b/.test(code)) return code;
  const tokens = tokenizeJs(code);
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isIdentAt(tokens, i, "pm") && !afterDot(tokens, i)) {
      const dot = nextSignificant(tokens, i + 1);
      const name = dot >= 0 ? nextSignificant(tokens, dot + 1) : -1;
      const open = name >= 0 ? nextSignificant(tokens, name + 1) : -1;
      if (tokens[dot]?.text === "." && isIdentAt(tokens, name, "sendRequest") && tokens[open]?.text === "(") {
        const close = matchingBracket(tokens, open);
        if (close > 0) {
          const args = splitArgs(tokens, open, close);
          const converted = [args[0] !== undefined ? sendRequestOptions(args[0]) : "", ...(args[1] !== undefined ? [sendRequestCallback(args[1])] : []), ...args.slice(2)].filter((a) => a !== "");
          const p = prevSignificant(tokens, i);
          const prefix = awaitAllowed(tokens, i) && !(p >= 0 && tokens[p].text === "await") ? "await " : "";
          out += `${prefix}bru.sendRequest(${converted.join(", ")})`;
          i = close;
          continue;
        }
      }
    }
    out += t.text;
  }
  return out;
};

const setHeader = (args: string[]) => {
  const kv = args.length === 1 ? keyValueObject(args[0]) : null;
  return kv ? `req.setHeader(${kv[0]}, ${kv[1]})` : `req.setHeader(${args.join(", ")})`;
};

const nextRequest = (args: string[]) =>
  args[0]?.trim() === "null" ? "bru.runner.stopExecution()" : `bru.runner.setNextRequest(${args.join(", ")})`;

const STATUS_ASSERTIONS: [string, string, number[]][] = [
  ["ok", "to.be.within", [200, 299]],
  ["success", "to.be.within", [200, 299]],
  ["info", "to.be.within", [100, 199]],
  ["redirection", "to.be.within", [300, 399]],
  ["clientError", "to.be.within", [400, 499]],
  ["serverError", "to.be.within", [500, 599]],
  ["error", "to.be.at.least", [400]],
  ["accepted", "to.equal", [202]],
  ["badRequest", "to.equal", [400]],
  ["unauthorized", "to.equal", [401]],
  ["forbidden", "to.equal", [403]],
  ["notFound", "to.equal", [404]],
  ["rateLimited", "to.equal", [429]],
];

const buildRules = (): Record<string, ChainRule> => {
  const rules: Record<string, ChainRule> = {};
  for (const [from, to] of Object.entries(SIMPLE)) rules[from] = { to };

  rules["pm.environment.has"] = { call: (a) => `bru.getEnvVar(${a.join(", ")}) !== undefined && bru.getEnvVar(${a.join(", ")}) !== null` };
  rules["pm.response.text"] = { call: () => "JSON.stringify(res.getBody())" };
  rules["pm.response.headers.get"] = { call: (a) => `res.getHeader(${a.join(", ")})` };
  for (const p of ["to.have.status", "to.not.have.status", "to.have.not.status"]) {
    const chain = p.includes(".not.") ? "to.not.equal" : "to.equal";
    rules[`pm.response.${p}`] = { call: (a) => `expect(res.getStatus()).${chain}(${a.join(", ")})` };
  }
  for (const p of ["to.have.header", "to.not.have.header", "to.have.not.header"]) {
    const chain = p.includes(".not.") ? "to.not.have.property" : "to.have.property";
    rules[`pm.response.${p}`] = {
      call: (a) => {
        const args = a.length ? [`${paren(a[0])}.toLowerCase()`, ...a.slice(1)] : a;
        return `expect(res.getHeaders()).${chain}(${args.join(", ")})`;
      },
    };
  }
  for (const p of ["to.have.body", "to.not.have.body", "to.have.not.body"]) {
    rules[`pm.response.${p}`] = { call: expectBody(p.includes(".not.") ? "to.not.equal" : "to.equal") };
  }
  rules["pm.setNextRequest"] = { call: nextRequest };
  rules["pm.execution.setNextRequest"] = { call: nextRequest };
  rules["pm.visualizer.set"] = {
    call: (a) => {
      if (!a.length) return "bru.visualize()";
      if (a.length === 1) return `bru.visualize("html", {\n  content: ${a[0]}\n})`;
      const props = [`template: ${a[0]}`, `data: ${a[1]}`, ...(a.length >= 3 ? [`options: ${a[2]}`] : [])];
      return `bru.visualize("html", {\n  ${props.join(",\n  ")}\n})`;
    },
  };
  rules["pm.request.headers.add"] = { call: setHeader };
  rules["pm.request.headers.upsert"] = { call: setHeader };
  for (const p of ["prepend", "insert", "insertAfter"]) {
    rules[`pm.request.headers.${p}`] = { call: (a) => `req.headerList.add(${a.slice(0, 1).join("")})` };
  }
  for (const p of ["to.have.jsonBody", "to.not.have.jsonBody", "not.to.have.jsonBody", "to.have.not.jsonBody"]) {
    rules[`pm.response.${p}`] = { call: expectBody(p) };
  }
  for (const p of ["to.have.jsonSchema", "to.not.have.jsonSchema", "not.to.have.jsonSchema", "to.have.not.jsonSchema"]) {
    rules[`pm.response.${p}`] = { call: expectBody(p) };
  }
  rules["pm.getResponseHeader"] = { call: (a) => `res.getHeader(${a.join(", ")})` };
  rules["pm.response.to.be.withBody"] = { prop: () => "expect(res.getBody()).to.not.equal(undefined)" };
  rules["pm.response.to.not.be.withBody"] = { prop: () => "expect(res.getBody()).to.equal(undefined)" };
  rules["pm.response.to.be.not.withBody"] = { prop: () => "expect(res.getBody()).to.equal(undefined)" };
  for (const [name, chain, args] of STATUS_ASSERTIONS) {
    const negated = chain.replace("to.", "to.not.");
    const build = (c: string) => () => `expect(res.getStatus()).${c}(${args.join(", ")})`;
    rules[`pm.response.to.be.${name}`] = { prop: build(chain) };
    rules[`pm.response.to.not.be.${name}`] = { prop: build(negated) };
    rules[`pm.response.to.be.not.${name}`] = { prop: build(negated) };
  }
  // pm.require('npm:pkg@1.2.3') -> require('pkg') (Bruno's package detector).
  rules["pm.require"] = {
    call: (a) => {
      const m = /^(['"`])(?:npm:)?((?:@[^/'"`]+\/)?[^@'"`]+)(?:@[^'"`]*)?\1$/.exec(a[0]?.trim() || "");
      return m ? `require(${m[1]}${m[2]}${m[1]})` : `require(${a.join(", ")})`;
    },
  };
  return rules;
};

const RULES = buildRules();

// Variables that only alias a part of the Postman API (`const env = pm.environment;`).
const ALIASABLE = new Set([
  "pm", "postman", "pm.request", "pm.response", "pm.test", "pm.expect", "pm.environment", "pm.variables",
  "pm.collectionVariables", "pm.execution", "pm.globals", "pm.cookies", "pm.visualizer",
]);

const isIdentAt = (tokens: JsToken[], i: number, name?: string) => tokens[i]?.type === "ident" && (!name || tokens[i].text === name);
const afterDot = (tokens: JsToken[], i: number) => {
  const p = prevSignificant(tokens, i);
  return p >= 0 && tokens[p].type === "punct" && (tokens[p].text === "." || tokens[p].text === "?.");
};

/** `postman.x` -> `pm.x`, then inline aliases of the Postman API. */
const preprocess = (code: string): string => {
  let tokens = tokenizeJs(code);
  tokens = tokens.map((t, i) => (isIdentAt(tokens, i, "postman") && !afterDot(tokens, i) ? { ...t, text: "pm" } : t));

  // Find `const|let|var NAME = pm.a.b;`
  const aliases = new Map<string, string>();
  const removed = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    if (!(isIdentAt(tokens, i) && ["const", "let", "var"].includes(tokens[i].text))) continue;
    const n = nextSignificant(tokens, i + 1);
    const eq = nextSignificant(tokens, n + 1);
    if (n < 0 || eq < 0 || !isIdentAt(tokens, n) || tokens[eq].text !== "=") continue;
    let j = nextSignificant(tokens, eq + 1);
    const parts: string[] = [];
    let last = -1;
    while (j >= 0 && isIdentAt(tokens, j)) {
      parts.push(tokens[j].text);
      last = j;
      const dot = nextSignificant(tokens, j + 1);
      if (dot < 0 || tokens[dot].text !== ".") break;
      j = nextSignificant(tokens, dot + 1);
    }
    const end = nextSignificant(tokens, last + 1);
    const path = parts.join(".");
    if (!ALIASABLE.has(path) || (end >= 0 && tokens[end].text !== ";" && !/\n/.test(joinTokens(tokens.slice(last + 1, end))))) continue;
    aliases.set(tokens[n].text, path);
    let stop = end >= 0 && tokens[end].text === ";" ? end : last;
    if (tokens[stop + 1]?.type === "ws" && /\n/.test(tokens[stop + 1].text)) {
      tokens[stop + 1] = { ...tokens[stop + 1], text: tokens[stop + 1].text.replace(/^[^\n]*\n/, "") };
    }
    for (let k = i; k <= stop; k++) removed.add(k);
    i = stop;
  }
  if (!aliases.size) return joinTokens(tokens);
  return tokens
    .map((t, i) => {
      if (removed.has(i)) return "";
      if (t.type === "ident" && aliases.has(t.text) && !afterDot(tokens, i)) {
        const n = nextSignificant(tokens, i + 1);
        if (n >= 0 && tokens[n].text === ":" ) return t.text; // object key
        return aliases.get(t.text)!;
      }
      return t.text;
    })
    .join("");
};

/** `tests["name"] = expr;` -> `test("name", function() { ... });` */
const translateTestsAssignments = (code: string): string => {
  const tokens = tokenizeJs(code);
  let out = "";
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isIdentAt(tokens, i, "tests") && !afterDot(tokens, i)) {
      const open = nextSignificant(tokens, i + 1);
      if (open >= 0 && tokens[open].text === "[") {
        const close = matchingBracket(tokens, open);
        const nameAt = nextSignificant(tokens, open + 1);
        const eq = close >= 0 ? nextSignificant(tokens, close + 1) : -1;
        if (close >= 0 && eq >= 0 && tokens[eq].text === "=" && nextSignificant(tokens, nameAt + 1) === close && (tokens[nameAt].type === "string" || tokens[nameAt].type === "template")) {
          // The expression runs to `;` (or the end of the line) at depth 0.
          let depth = 0;
          let j = eq + 1;
          for (; j < tokens.length; j++) {
            const x = tokens[j];
            if (x.type === "punct" && "([{".includes(x.text)) depth++;
            else if (x.type === "punct" && ")]}".includes(x.text)) {
              if (depth === 0) break;
              depth--;
            } else if (depth === 0 && (x.text === ";" || (x.type === "ws" && x.text.includes("\n")))) break;
          }
          const expr = joinTokens(tokens.slice(eq + 1, j)).trim();
          const indent = /(?:^|\n)([ \t]*)$/.exec(out)?.[1] ?? "";
          out += `test(${tokens[nameAt].text}, function() {\n${indent}  expect(Boolean(${expr})).to.be.true;\n${indent}});`;
          i = tokens[j]?.text === ";" ? j + 1 : j;
          continue;
        }
      }
    }
    out += t.text;
    i++;
  }
  return out;
};

/** responseBody / responseHeaders / responseTime, unless the script declares them itself. */
const translateLegacyGlobals = (code: string): string => {
  if (!/responseBody|responseHeaders|responseTime/.test(code)) return code;
  const tokens = tokenizeJs(code);
  const declared = new Set<string>();
  tokens.forEach((t, i) => {
    if (isIdentAt(tokens, i) && ["const", "let", "var"].includes(t.text)) {
      const n = nextSignificant(tokens, i + 1);
      if (n >= 0 && isIdentAt(tokens, n)) declared.add(tokens[n].text);
    }
  });
  const replacements: Record<string, string> = {
    responseBody: "res.getBody()",
    responseHeaders: "res.getHeaders()",
    responseTime: "res.getResponseTime()",
  };
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // JSON.parse(responseBody) -> res.getBody()
    if (isIdentAt(tokens, i, "JSON") && !declared.has("responseBody") && !afterDot(tokens, i)) {
      const dot = nextSignificant(tokens, i + 1);
      const parse = dot >= 0 ? nextSignificant(tokens, dot + 1) : -1;
      const open = parse >= 0 ? nextSignificant(tokens, parse + 1) : -1;
      const arg = open >= 0 ? nextSignificant(tokens, open + 1) : -1;
      const close = arg >= 0 ? nextSignificant(tokens, arg + 1) : -1;
      if (tokens[dot]?.text === "." && isIdentAt(tokens, parse, "parse") && tokens[open]?.text === "(" && isIdentAt(tokens, arg, "responseBody") && tokens[close]?.text === ")") {
        out += "res.getBody()";
        i = close;
        continue;
      }
    }
    if (t.type === "ident" && replacements[t.text] && !declared.has(t.text) && !afterDot(tokens, i)) {
      const n = nextSignificant(tokens, i + 1);
      const isKey = n >= 0 && tokens[n].text === ":";
      const isAssigned = n >= 0 && tokens[n].text === "=";
      const p = prevSignificant(tokens, i);
      const isParam = p >= 0 && (tokens[p].text === "function" || (tokens[p].text === "(" && isIdentAt(tokens, prevSignificant(tokens, p), "function")));
      if (!isKey && !isAssigned && !isParam) {
        out += replacements[t.text];
        continue;
      }
    }
    out += t.text;
  }
  return out;
};

export interface ScriptTranslation {
  code: string;
  /** Postman APIs still present after the translation (`pm.iterationData.replaceIn`, ...). */
  untranslated: string[];
  /** The script calls pm.sendRequest, whose request object Bruno reads differently. */
  sendRequest: boolean;
}

/** Translates one Postman script (an `exec` array or text) to Bruno's script API. */
export const translatePostmanScript = (script: string | string[]): ScriptTranslation => {
  const source = Array.isArray(script) ? script.join("\n") : script;
  let code = preprocess(source);
  code = translateTestsAssignments(code);
  code = translateSendRequest(code);
  code = translateChains(code, RULES);
  code = translateLegacyGlobals(code);
  const untranslated = remainingChains(code, ["pm"]);
  return { code, untranslated, sendRequest: /\b(?:pm|postman)\.sendRequest\b/.test(source) };
};

/** Script text plus a warning (in `warnings`) when something could not be translated. */
export const postmanScriptToBru = (script: string | string[], where: string, warnings: string[]): string => {
  const { code, untranslated, sendRequest } = translatePostmanScript(script);
  if (untranslated.length) {
    warnings.push(`${where}：脚本中的 ${untranslated.join("、")} 未能自动转换，请手动修改。`);
  }
  if (sendRequest) warnings.push(`${where}：pm.sendRequest 已改为 bru.sendRequest，请检查请求参数的格式。`);
  return code;
};
