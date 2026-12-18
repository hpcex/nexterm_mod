// Collection (OpenCollection files) -> Postman Collection v2.1 and Postman environments.
// Postman has no collection / folder headers, request variables or assertions: headers are merged
// into each request, variables and post-response variable extraction become script lines, and
// assertions become `pm.test` blocks. gRPC and WebSocket requests have no v2.1 shape and are left
// out (with a warning).

import type { ImportedItem, ImportedSecret } from "../apiImport/types";
import type { CollectionData } from "./types";
import { translateBrunoScript } from "./bruToPostman";
import { arr, isObj, randomId, requestKind, s, variableValue, type Obj } from "./walk";

const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

const kv = (pairs: [string, unknown][]) => pairs.filter(([, v]) => v !== undefined && v !== null).map(([key, value]) => ({ key, value, type: typeof value === "boolean" ? "boolean" : "string" }));

const docsText = (docs: unknown): string => (isObj(docs) ? s(docs.content) : s(docs));

/** OpenCollection auth -> Postman auth. `undefined` means "inherit from parent". */
const postmanAuth = (auth: unknown, where: string, warnings: string[]): Obj | undefined => {
  if (auth === "inherit" || auth === undefined || auth === null) return undefined;
  if (!isObj(auth)) return undefined;
  const a = auth;
  switch (s(a.type)) {
    case "basic":
      return { type: "basic", basic: kv([["username", a.username], ["password", a.password]]) };
    case "bearer":
      return { type: "bearer", bearer: kv([["token", a.token]]) };
    case "digest":
      return { type: "digest", digest: kv([["username", a.username], ["password", a.password]]) };
    case "ntlm":
      return { type: "ntlm", ntlm: kv([["username", a.username], ["password", a.password], ["domain", a.domain]]) };
    case "apikey":
      return { type: "apikey", apikey: kv([["key", a.key], ["value", a.value], ["in", a.placement === "query" ? "query" : "header"]]) };
    case "awsv4":
      return { type: "awsv4", awsv4: kv([["accessKey", a.accessKeyId], ["secretKey", a.secretAccessKey], ["sessionToken", a.sessionToken], ["service", a.service], ["region", a.region]]) };
    case "akamai-edgegrid":
      return {
        type: "edgegrid",
        edgegrid: kv([["accessToken", a.accessToken], ["clientToken", a.clientToken], ["clientSecret", a.clientSecret], ["nonce", a.nonce], ["timestamp", a.timestamp], ["baseURL", a.baseURL], ["headersToSign", a.headersToSign], ["maxBodySize", a.maxBodySize === undefined ? undefined : String(a.maxBodySize)]]),
      };
    case "oauth1": {
      const pk = isObj(a.privateKey) ? a.privateKey.value : a.privateKey;
      return {
        type: "oauth1",
        oauth1: kv([
          ["consumerKey", a.consumerKey], ["consumerSecret", a.consumerSecret], ["token", a.accessToken], ["tokenSecret", a.accessTokenSecret],
          ["signatureMethod", a.signatureMethod], ["callback", a.callbackUrl], ["verifier", a.verifier], ["timestamp", a.timestamp], ["nonce", a.nonce],
          ["version", a.version], ["realm", a.realm], ["privateKey", pk], ["addParamsToHeader", a.placement !== "query" && a.placement !== "body"],
          ["includeBodyHash", a.includeBodyHash === true],
        ]),
      };
    }
    case "oauth2": {
      const flow = s(a.flow);
      const credentials = isObj(a.credentials) ? a.credentials : {};
      const owner = isObj(a.resourceOwner) ? a.resourceOwner : {};
      const tokenConfig = isObj(a.tokenConfig) ? a.tokenConfig : {};
      const placement = isObj(tokenConfig.placement) ? tokenConfig.placement : {};
      const pkce = isObj(a.pkce) && a.pkce.disabled !== true;
      const grant = flow === "authorization_code" ? (pkce ? "authorization_code_with_pkce" : "authorization_code") : flow === "resource_owner_password_credentials" ? "password_credentials" : flow;
      return {
        type: "oauth2",
        oauth2: kv([
          ["grant_type", grant], ["accessTokenUrl", a.accessTokenUrl], ["authUrl", a.authorizationUrl], ["redirect_uri", a.callbackUrl],
          ["refreshTokenUrl", a.refreshTokenUrl], ["clientId", credentials.clientId], ["clientSecret", credentials.clientSecret], ["scope", a.scope],
          ["state", a.state], ["username", owner.username], ["password", owner.password], ["tokenName", tokenConfig.id],
          ["client_authentication", credentials.placement === "body" ? "body" : "header"],
          ["addTokenTo", "query" in placement ? "queryParams" : "header"],
          ["headerPrefix", "header" in placement ? placement.header : undefined],
        ]),
      };
    }
    default:
      warnings.push(`${where}：Postman 不支持 ${s(a.type)} 认证，已改为继承。`);
      return undefined;
  }
};

/** `{{baseUrl}}/users/:id?x=1` -> Postman URL object. */
export const postmanUrl = (raw: string, params: Obj[]): Obj => {
  const url: Obj = { raw };
  const noQuery = raw.split(/[?#]/)[0];
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/]*)(.*)$/i.exec(noQuery)!;
  if (m[1]) url.protocol = m[1];
  let host = m[2];
  const port = /^(.*?)(?::(\d+|\{\{[^}]+\}\}))$/.exec(host);
  if (port && !host.startsWith("{{") ) {
    host = port[1];
    url.port = port[2];
  }
  if (host) url.host = host.startsWith("{{") ? [host] : host.split(".");
  const path = m[3].split("/").filter((p, i, all) => p !== "" || (i === all.length - 1 && all.length > 1));
  if (path.length) url.path = path;
  const query = params.filter((p) => p.type === "query").map((p) => ({ key: s(p.name), value: s(p.value), ...(p.disabled ? { disabled: true } : {}), ...(p.description ? { description: s(p.description) } : {}) }));
  if (query.length) url.query = query;
  const variable = params.filter((p) => p.type === "path").map((p) => ({ key: s(p.name), value: s(p.value), ...(p.description ? { description: s(p.description) } : {}) }));
  if (variable.length) url.variable = variable;
  return url;
};

const postmanBody = (body: unknown, graphql: boolean): Obj | undefined => {
  if (!isObj(body)) return undefined;
  if (graphql) return { mode: "graphql", graphql: { query: s(body.query), variables: s(body.variables) } };
  const type = s(body.type);
  switch (type) {
    case "json":
    case "xml":
    case "text":
    case "sparql":
      return { mode: "raw", raw: s(body.data), options: { raw: { language: type === "json" || type === "xml" ? type : "text" } } };
    case "form-urlencoded":
      return {
        mode: "urlencoded",
        urlencoded: arr(body.data).map((e) => ({ key: s(e.name), value: s(e.value), type: "text", ...(e.disabled ? { disabled: true } : {}), ...(e.description ? { description: s(e.description) } : {}) })),
      };
    case "multipart-form":
      return {
        mode: "formdata",
        formdata: arr(body.data).map((e) => ({
          key: s(e.name),
          ...(e.type === "file" ? { type: "file", src: Array.isArray(e.value) && e.value.length === 1 ? e.value[0] : e.value } : { type: "text", value: s(e.value) }),
          ...(e.contentType ? { contentType: s(e.contentType) } : {}),
          ...(e.disabled ? { disabled: true } : {}),
          ...(e.description ? { description: s(e.description) } : {}),
        })),
      };
    case "file": {
      const files = arr(body.data);
      const f = files.find((x) => x.selected === true) || files[0];
      return { mode: "file", file: { src: f ? s(f.filePath) : "" } };
    }
    default:
      return undefined;
  }
};

const headerList = (headers: unknown) =>
  arr(headers).map((h) => ({ key: s(h.name), value: s(h.value), ...(h.disabled ? { disabled: true } : {}), ...(h.description ? { description: s(h.description) } : {}) }));

/** A Bruno assertion value as a JavaScript literal (Bruno reads numbers, booleans and null as such). */
const assertionLiteral = (v: string): string => {
  const t = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(t) || ["true", "false", "null", "undefined"].includes(t) || /^(['"`]).*\1$/s.test(t)) return t;
  return JSON.stringify(t);
};

const ASSERT_CHAINS: Record<string, (v: string) => string> = {
  eq: (v) => `.to.eql(${assertionLiteral(v)})`,
  neq: (v) => `.to.not.eql(${assertionLiteral(v)})`,
  gt: (v) => `.to.be.above(${assertionLiteral(v)})`,
  gte: (v) => `.to.be.at.least(${assertionLiteral(v)})`,
  lt: (v) => `.to.be.below(${assertionLiteral(v)})`,
  lte: (v) => `.to.be.at.most(${assertionLiteral(v)})`,
  in: (v) => `.to.be.oneOf([${v}])`,
  notIn: (v) => `.to.not.be.oneOf([${v}])`,
  contains: (v) => `.to.include(${assertionLiteral(v)})`,
  notContains: (v) => `.to.not.include(${assertionLiteral(v)})`,
  length: (v) => `.to.have.lengthOf(${assertionLiteral(v)})`,
  matches: (v) => `.to.match(new RegExp(${assertionLiteral(v)}))`,
  notMatches: (v) => `.to.not.match(new RegExp(${assertionLiteral(v)}))`,
  startsWith: (v) => `.to.satisfy((x) => String(x).startsWith(${assertionLiteral(v)}))`,
  endsWith: (v) => `.to.satisfy((x) => String(x).endsWith(${assertionLiteral(v)}))`,
  between: (v) => `.to.be.within(${v})`,
  isEmpty: () => ".to.be.empty",
  isNotEmpty: () => ".to.not.be.empty",
  isNull: () => ".to.be.null",
  isUndefined: () => ".to.be.undefined",
  isDefined: () => ".to.not.be.undefined",
  isTruthy: () => ".to.be.ok",
  isFalsy: () => ".to.not.be.ok",
  isJson: () => ".to.be.an('object')",
  isNumber: () => ".to.be.a('number')",
  isString: () => ".to.be.a('string')",
  isBoolean: () => ".to.be.a('boolean')",
  isArray: () => ".to.be.an('array')",
};

interface Scripts {
  pre: string[];
  test: string[];
}

const translate = (code: string, where: string, warnings: string[]) => {
  const { code: out, untranslated } = translateBrunoScript(code);
  if (untranslated.length) warnings.push(`${where}：脚本中的 ${untranslated.join("、")} 在 Postman 中没有对应的 API，请手动修改。`);
  return out;
};

/** Scripts, variables, assertions and variable extraction of a request / folder / collection. */
const scriptsOf = (block: Obj | undefined, where: string, warnings: string[]): Scripts => {
  const out: Scripts = { pre: [], test: [] };
  if (!block) return out;
  for (const v of arr(block.variables)) {
    if (v.disabled) continue;
    out.pre.push(`pm.variables.set(${JSON.stringify(s(v.name))}, ${JSON.stringify(variableValue(v.value))});`);
  }
  for (const sc of arr(block.scripts)) {
    const code = translate(s(sc.code), where, warnings);
    if (sc.type === "before-request") out.pre.push(code);
    else if (sc.type === "after-response" || sc.type === "tests") out.test.push(code);
    else warnings.push(`${where}：${s(sc.type)} 脚本在 Postman 中没有对应位置，未导出。`);
  }
  for (const a of arr(block.actions)) {
    if (a.disabled || a.type !== "set-variable") continue;
    const selector = isObj(a.selector) ? s(a.selector.expression) : "";
    const variable = isObj(a.variable) ? s(a.variable.name) : "";
    out.test.push(`pm.variables.set(${JSON.stringify(variable)}, ${translate(selector, where, warnings)});`);
  }
  for (const a of arr(block.assertions)) {
    if (a.disabled) continue;
    const chain = ASSERT_CHAINS[s(a.operator)];
    if (!chain) continue;
    const expr = translate(s(a.expression), where, warnings);
    const title = `${s(a.expression)} ${s(a.operator)}${a.value !== undefined ? ` ${s(a.value)}` : ""}`;
    out.test.push(`pm.test(${JSON.stringify(title)}, function () {\n  pm.expect(${expr})${chain(s(a.value))};\n});`);
  }
  return out;
};

const events = (scripts: Scripts): Obj[] | undefined => {
  const list: Obj[] = [];
  if (scripts.pre.length) list.push({ listen: "prerequest", script: { type: "text/javascript", exec: scripts.pre.join("\n").split("\n") } });
  if (scripts.test.length) list.push({ listen: "test", script: { type: "text/javascript", exec: scripts.test.join("\n").split("\n") } });
  return list.length ? list : undefined;
};

const behaviorOf = (settings: unknown): Obj | undefined => {
  if (!isObj(settings)) return undefined;
  const b: Obj = {};
  if (settings.encodeUrl === false) b.disableUrlEncoding = true;
  if (settings.followRedirects === false) b.followRedirects = false;
  if (typeof settings.maxRedirects === "number" && settings.maxRedirects !== 5) b.maxRedirects = settings.maxRedirects;
  if (settings.forwardAuthorizationHeader === true) b.followAuthorizationHeader = true;
  if (Array.isArray(settings.omitHeaders) && settings.omitHeaders.length) b.disabledSystemHeaders = Object.fromEntries(settings.omitHeaders.map((h) => [s(h).toLowerCase(), true]));
  return Object.keys(b).length ? b : undefined;
};

const exampleOf = (ex: Obj, fallback: { method: string; url: string }): Obj => {
  const req = isObj(ex.request) ? ex.request : {};
  const res = isObj(ex.response) ? ex.response : {};
  const body = isObj(res.body) ? res.body : {};
  const params = arr(req.params);
  return {
    name: s(ex.name),
    originalRequest: {
      method: s(req.method) || fallback.method,
      header: headerList(req.headers),
      url: postmanUrl(s(req.url) || fallback.url, params),
      ...(postmanBody(req.body, false) ? { body: postmanBody(req.body, false) } : {}),
    },
    status: s(res.statusText),
    code: typeof res.status === "number" ? res.status : Number(res.status) || 0,
    _postman_previewlanguage: ["json", "xml", "html"].includes(s(body.type)) ? s(body.type) : "text",
    header: arr(res.headers).map((h) => ({ key: s(h.name), value: s(h.value) })),
    cookie: [],
    body: s(body.data),
  };
};

/** Merges inherited headers under the request's own (the request wins on the same name). */
const withInheritedHeaders = (own: Obj[], inherited: Obj[]): Obj[] => {
  const names = new Set(own.map((h) => s(h.key).toLowerCase()));
  return [...inherited.filter((h) => !names.has(s(h.key).toLowerCase())), ...own];
};

export interface PostmanExport {
  collection: Obj;
  environments: Obj[];
  warnings: string[];
}

export const toPostmanCollection = (col: CollectionData, options: { secrets?: ImportedSecret[] } = {}): PostmanExport => {
  const warnings: string[] = [];
  const root = isObj(col.root) ? col.root : {};
  const rootRequest = isObj(root.request) ? root.request : undefined;

  const convert = (items: ImportedItem[], inheritedHeaders: Obj[], parent: string): Obj[] => {
    const out: Obj[] = [];
    for (const item of items) {
      const where = parent ? `${parent} / ${item.name}` : item.name;
      if (item.kind === "folder") {
        const folder = isObj(item.folder) ? item.folder : {};
        const fr = isObj(folder.request) ? folder.request : undefined;
        const headers = withInheritedHeaders(headerList(fr?.headers), inheritedHeaders);
        const auth = postmanAuth(fr?.auth, where, warnings);
        const ev = events(scriptsOf(fr, where, warnings));
        const docs = docsText(folder.docs);
        out.push({
          name: item.name,
          ...(docs ? { description: docs } : {}),
          item: convert(item.items, headers, where),
          ...(auth ? { auth } : {}),
          ...(ev ? { event: ev } : {}),
        });
        continue;
      }
      const json = item.json;
      const kind = requestKind(json);
      if (kind !== "http" && kind !== "graphql") {
        warnings.push(`${where}：Postman v2.1 不支持 ${kind === "other" ? "该类型的" : kind} 请求，未导出。`);
        continue;
      }
      const block = (isObj(json[kind]) ? json[kind] : {}) as Obj;
      const method = s(block.method) || (kind === "graphql" ? "POST" : "GET");
      const url = s(block.url);
      const params = arr(block.params);
      const auth = block.auth === undefined ? { type: "noauth" } : postmanAuth(block.auth, where, warnings);
      const body = postmanBody(block.body, kind === "graphql");
      const ev = events(scriptsOf(isObj(json.runtime) ? json.runtime : undefined, where, warnings));
      const behavior = behaviorOf(json.settings);
      const docs = docsText(json.docs);
      const examples = arr(json.examples);
      out.push({
        name: item.name,
        ...(ev ? { event: ev } : {}),
        ...(behavior ? { protocolProfileBehavior: behavior } : {}),
        request: {
          method,
          header: withInheritedHeaders(headerList(block.headers), inheritedHeaders),
          ...(body ? { body } : {}),
          url: postmanUrl(url, params),
          ...(auth ? { auth } : {}),
          ...(docs ? { description: docs } : {}),
        },
        response: examples.map((ex) => exampleOf(ex, { method, url })),
      });
    }
    return out;
  };

  const info = isObj(root.info) ? root.info : {};
  const rootDocs = docsText(root.docs);
  const variable = arr(rootRequest?.variables).map((v) => ({ key: s(v.name), value: variableValue(v.value), type: "string", ...(v.disabled ? { disabled: true } : {}) }));
  const rootAuth = postmanAuth(rootRequest?.auth, "集合", warnings);
  const rootScripts = scriptsOf(rootRequest ? { ...rootRequest, variables: [] } : undefined, "集合", warnings);
  const ev = events(rootScripts);
  const collection: Obj = {
    info: {
      _postman_id: randomId(),
      name: s(info.name) || col.name,
      ...(rootDocs ? { description: rootDocs } : {}),
      schema: SCHEMA,
    },
    item: convert(col.items, headerList(rootRequest?.headers), ""),
    ...(rootAuth ? { auth: rootAuth } : {}),
    ...(ev ? { event: ev } : {}),
    ...(variable.length ? { variable } : {}),
  };

  const secretOf = (env: string, name: string) => options.secrets?.find((x) => x.environment === env && x.name === name)?.value;
  const environments = col.environments.map((env) => ({
    id: randomId(),
    name: env.name,
    values: arr(env.json.variables).map((v) => {
      const secret = v.secret === true;
      return {
        key: s(v.name),
        value: secret ? secretOf(env.name, s(v.name)) ?? "" : variableValue(v.value),
        type: secret ? "secret" : "default",
        enabled: v.disabled !== true,
      };
    }),
    _postman_variable_scope: "environment",
  }));
  return { collection, environments, warnings: [...new Set(warnings)] };
};
