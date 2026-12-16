// Bruno model -> OpenCollection objects, ported from Bruno's file store
// (packages/bruno-filestore/src/formats/yml, https://github.com/usebruno/bruno, MIT License,
// Copyright (c) Anoop M D, Anusree P S and Contributors). The functions return the objects Bruno
// passes to its YAML writer, so the keys, their order and the defaults match the files Bruno
// writes when it imports a collection.

import type {
  BAuth,
  BBody,
  BConfig,
  BEnvironment,
  BEnvironmentVariable,
  BFolderRoot,
  BItem,
  BKeyValue,
  BOAuth2,
  BOAuth2AdditionalParam,
  BParam,
  BRequest,
  BRequestDefaults,
  BScript,
  BVariable,
} from "./model";

type Obj = Record<string, unknown>;

const isString = (v: unknown): v is string => typeof v === "string";
const isNonEmptyString = (v: unknown): v is string => isString(v) && v.trim().length > 0;
const hasText = (v: unknown): v is string => isString(v) && v.trim().length > 0;

const HTTP_SCRIPT_KEYS: (keyof BScript)[] = ["req", "res"];
const GRPC_SCRIPT_KEYS: (keyof BScript)[] = ["beforeCallStart", "beforeMessageSend", "afterMessageReceive", "afterCallEnd"];

/** `@usebruno/common` valueToString */
const valueToString = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "function" || typeof value === "symbol") return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? "";
    } catch {
      return "";
    }
  }
  return String(value);
};

const serializeVariableValue = (value: unknown): string =>
  value !== null && typeof value === "object" ? JSON.stringify(value, null, 2) : valueToString(value);

const hasTypedMetadata = (v: { dataType?: string }): boolean => !!v.dataType && v.dataType !== "string";

/** `@usebruno/common` normalizeTags */
export const normalizeTags = (tags: unknown): string[] => {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const t = tag.trim();
    if (t.length && !out.includes(t)) out.push(t);
  }
  return out;
};

/** `@usebruno/common` resolveTimeoutSetting */
const resolveTimeoutSetting = (value: unknown): number | "inherit" => {
  if (value === "inherit") return value;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return 0;
};

/** `@usebruno/common` toMaxRedirects */
const toMaxRedirects = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 5;

const normalizeOmitHeaders = (omitHeaders: unknown): string[] | undefined => {
  if (!Array.isArray(omitHeaders) || !omitHeaders.length) return undefined;
  const names = omitHeaders.map((n) => (typeof n === "string" ? n.trim() : "")).filter((n) => n.length > 0);
  return names.length ? names : undefined;
};

// --- common/headers.ts ---------------------------------------------------------------------------

export const toOcHeaders = (headers: BKeyValue[] | undefined | null): Obj[] | undefined => {
  if (!headers?.length) return undefined;
  return headers.map((h) => {
    const header: Obj = { name: h.name || "", value: h.value || "" };
    if (hasText(h.description)) header.description = h.description;
    if (h.enabled === false) header.disabled = true;
    return header;
  });
};

const toOcResponseHeaders = (headers: BKeyValue[] | undefined | null): Obj[] | undefined => {
  if (!headers?.length) return undefined;
  return headers.map((h) => ({ name: h.name || "", value: h.value || "" }));
};

// --- common/params.ts ----------------------------------------------------------------------------

export const toOcParams = (params: BParam[] | undefined | null): Obj[] | undefined => {
  if (!params?.length) return undefined;
  return params.map((p) => {
    const param: Obj = { name: p.name || "", value: p.value || "", type: p.type };
    if (hasText(p.description)) param.description = p.description;
    if (p.enabled === false) param.disabled = true;
    return param;
  });
};

// --- common/body.ts ------------------------------------------------------------------------------

export const toOcBody = (body: BBody | undefined | null): Obj | undefined => {
  if (!body) return undefined;
  switch (body.mode) {
    case "json":
      return { type: "json", data: body.json || "" };
    case "text":
      return { type: "text", data: body.text || "" };
    case "xml":
      return { type: "xml", data: body.xml || "" };
    case "sparql":
      return { type: "sparql", data: body.sparql || "" };
    case "formUrlEncoded": {
      const entries = (body.formUrlEncoded || []).map((e) => {
        const entry: Obj = { name: e.name || "", value: e.value || "" };
        if (hasText(e.description)) entry.description = e.description;
        if (e.enabled === false) entry.disabled = true;
        return entry;
      });
      return { type: "form-urlencoded", ...(entries.length > 0 && { data: entries }) };
    }
    case "multipartForm": {
      const entries = (body.multipartForm || []).map((e) => {
        const entry: Obj = {
          name: e.name || "",
          type: e.type,
          value: e.value || (e.type === "file" ? [] : ""),
        };
        if (hasText(e.contentType)) entry.contentType = e.contentType;
        if (hasText(e.description)) entry.description = e.description;
        if (e.enabled === false) entry.disabled = true;
        return entry;
      });
      return { type: "multipart-form", ...(entries.length > 0 && { data: entries }) };
    }
    case "file": {
      const entries = (body.file || []).map((f) => {
        const entry: Obj = { filePath: f.filePath || "", contentType: f.contentType || "", selected: f.selected ?? false };
        if (hasText(f.description)) entry.description = f.description;
        return entry;
      });
      return { type: "file", ...(entries.length > 0 && { data: entries }) };
    }
    default:
      return undefined;
  }
};

// --- common/variables.ts, common/actions.ts ------------------------------------------------------

export const toOcVariables = (vars: BVariable[] | undefined | null): Obj[] | undefined => {
  if (!vars?.length) return undefined;
  return vars.map((v) => {
    const valueStr = serializeVariableValue(v.value);
    const variable: Obj = {
      name: v.name || "",
      value: hasTypedMetadata(v) ? { type: v.dataType, data: valueStr } : valueStr,
    };
    if (hasText(v.description)) variable.description = v.description;
    if (v.enabled === false) variable.disabled = true;
    return variable;
  });
};

export const toOcActions = (resVars: BVariable[] | undefined | null): Obj[] | undefined => {
  if (!resVars?.length) return undefined;
  return resVars.map((v) => {
    const action: Obj = {
      type: "set-variable",
      phase: "after-response",
      selector: { expression: v.value == null ? "" : String(v.value), method: "jsonq" },
      variable: { name: v.name || "", scope: v.local ? "request" : "runtime" },
    };
    if (hasText(v.description)) action.description = v.description;
    if (v.enabled === false) action.disabled = true;
    return action;
  });
};

// --- common/scripts.ts ---------------------------------------------------------------------------

export const toOcScripts = (request: BRequestDefaults | undefined | null, allowed: (keyof BScript)[]): Obj[] | undefined => {
  const out: Obj[] = [];
  const script = request?.script;
  const push = (key: keyof BScript, type: string, code: string | null | undefined) => {
    if (!allowed.includes(key) || !code?.trim().length) return;
    out.push({ type, code: code.trim() });
  };
  push("req", "before-request", script?.req);
  push("res", "after-response", script?.res);
  push("beforeCallStart", "grpc:before-call-start", script?.beforeCallStart);
  push("beforeMessageSend", "grpc:before-message-send", script?.beforeMessageSend);
  push("afterMessageReceive", "grpc:after-message-receive", script?.afterMessageReceive);
  push("afterCallEnd", "grpc:after-call-end", script?.afterCallEnd);
  if (request?.tests?.trim().length) out.push({ type: "tests", code: request.tests.trim() });
  return out.length ? out : undefined;
};

// --- common/assertions.ts ------------------------------------------------------------------------

const OPERATORS = [
  "eq", "neq", "gt", "gte", "lt", "lte", "in", "notIn", "contains", "notContains", "length", "matches",
  "notMatches", "startsWith", "endsWith", "between", "isEmpty", "isNotEmpty", "isNull", "isUndefined",
  "isDefined", "isTruthy", "isFalsy", "isJson", "isNumber", "isString", "isBoolean", "isArray",
];
const UNARY_OPERATORS = [
  "isEmpty", "isNotEmpty", "isNull", "isUndefined", "isDefined", "isTruthy", "isFalsy", "isJson",
  "isNumber", "isString", "isBoolean", "isArray",
];

/** "eq 200" -> { operator: "eq", value: "200" }, as Bruno stores an assertion's right side. */
export const parseAssertionOperator = (str = ""): { operator: string; value: string | undefined } => {
  if (!str || typeof str !== "string") return { operator: "eq", value: str };
  const [first, ...rest] = str.trim().split(" ");
  if (UNARY_OPERATORS.includes(first)) return { operator: first, value: undefined };
  if (OPERATORS.includes(first)) return { operator: first, value: rest.join(" ") };
  return { operator: "eq", value: str };
};

export const toOcAssertions = (assertions: BKeyValue[] | undefined | null): Obj[] | undefined => {
  if (!assertions?.length) return undefined;
  return assertions.map((a) => {
    const { operator, value } = parseAssertionOperator(a.value || "");
    const assertion: Obj = { expression: a.name || "", operator, ...(value !== undefined && { value }) };
    if (hasText(a.description)) assertion.description = a.description;
    if (a.enabled === false) assertion.disabled = true;
    return assertion;
  });
};

// --- common/auth.ts, common/auth-oauth2.ts -------------------------------------------------------

const pickStrings = (target: Obj, source: Record<string, unknown> | null | undefined, keys: string[]) => {
  if (!source) return;
  for (const k of keys) if (isString(source[k])) target[k] = source[k];
};

const mapSendIn = (sendIn?: string | null): string | undefined => {
  switch ((sendIn || "").trim().toLowerCase()) {
    case "headers":
      return "header";
    case "queryparams":
      return "query";
    case "body":
      return "body";
    default:
      return undefined;
  }
};

const mapAdditionalParameters = (params?: BOAuth2AdditionalParam[] | null): Obj[] | undefined => {
  if (!Array.isArray(params) || !params.length) return undefined;
  const mapped: Obj[] = [];
  for (const p of params) {
    if (!p || !isNonEmptyString(p.name)) continue;
    const placement = mapSendIn(p.sendIn);
    if (!placement) continue;
    const param: Obj = { name: p.name.trim(), placement };
    if (isNonEmptyString(p.value)) param.value = p.value;
    mapped.push(param);
  }
  return mapped.length ? mapped : undefined;
};

const oauth2Credentials = (o: BOAuth2): Obj | undefined => {
  const c: Obj = {};
  if (isNonEmptyString(o.clientId)) c.clientId = o.clientId;
  if (isNonEmptyString(o.clientSecret)) c.clientSecret = o.clientSecret;
  if (isNonEmptyString(o.credentialsPlacement)) c.placement = o.credentialsPlacement;
  return Object.keys(c).length ? c : undefined;
};

const oauth2TokenConfig = (o: BOAuth2): Obj => {
  const t: Obj = {};
  if (isNonEmptyString(o.credentialsId)) t.id = o.credentialsId;
  if (!isNonEmptyString(o.tokenPlacement)) t.placement = { header: "" };
  if (o.tokenPlacement === "header") t.placement = { header: o.tokenHeaderPrefix };
  if (o.tokenPlacement === "url") t.placement = { query: o.tokenQueryKey };
  t.source = o.tokenSource || "access_token";
  return t;
};

const oauth2Settings = (o: BOAuth2): Obj | undefined => {
  const s: Obj = {};
  if (typeof o.autoFetchToken === "boolean") s.autoFetchToken = o.autoFetchToken;
  if (typeof o.autoRefreshToken === "boolean") s.autoRefreshToken = o.autoRefreshToken;
  return Object.keys(s).length ? s : undefined;
};

const toOcOAuth2 = (o: BOAuth2 | null | undefined): Obj | undefined => {
  if (!o) return undefined;
  const ap = o.additionalParameters || {};
  const authorizationRequest = mapAdditionalParameters(ap.authorization);
  const accessTokenRequest = mapAdditionalParameters(ap.token);
  const refreshTokenRequest = mapAdditionalParameters(ap.refresh);
  const tokenAndRefresh = (flow: Obj) => {
    if (accessTokenRequest || refreshTokenRequest) {
      const params: Obj = {};
      if (accessTokenRequest) params.accessTokenRequest = accessTokenRequest;
      if (refreshTokenRequest) params.refreshTokenRequest = refreshTokenRequest;
      flow.additionalParameters = params;
    }
  };
  const finish = (flow: Obj) => {
    flow.tokenConfig = oauth2TokenConfig(o);
    const settings = oauth2Settings(o);
    if (settings) flow.settings = settings;
    return flow;
  };
  switch (o.grantType) {
    case "client_credentials": {
      const flow: Obj = { type: "oauth2", flow: "client_credentials" };
      if (isNonEmptyString(o.accessTokenUrl)) flow.accessTokenUrl = o.accessTokenUrl;
      if (isNonEmptyString(o.refreshTokenUrl)) flow.refreshTokenUrl = o.refreshTokenUrl;
      const credentials = oauth2Credentials(o);
      if (credentials) flow.credentials = credentials;
      if (isNonEmptyString(o.scope)) flow.scope = o.scope;
      tokenAndRefresh(flow);
      return finish(flow);
    }
    case "password": {
      const flow: Obj = { type: "oauth2", flow: "resource_owner_password_credentials" };
      if (isNonEmptyString(o.accessTokenUrl)) flow.accessTokenUrl = o.accessTokenUrl;
      if (isNonEmptyString(o.refreshTokenUrl)) flow.refreshTokenUrl = o.refreshTokenUrl;
      const credentials = oauth2Credentials(o);
      if (credentials) flow.credentials = credentials;
      const owner: Obj = {};
      if (isNonEmptyString(o.username)) owner.username = o.username;
      if (isNonEmptyString(o.password)) owner.password = o.password;
      if (Object.keys(owner).length) flow.resourceOwner = owner;
      if (isNonEmptyString(o.scope)) flow.scope = o.scope;
      tokenAndRefresh(flow);
      return finish(flow);
    }
    case "authorization_code": {
      const flow: Obj = { type: "oauth2", flow: "authorization_code" };
      if (isNonEmptyString(o.authorizationUrl)) flow.authorizationUrl = o.authorizationUrl;
      if (isNonEmptyString(o.accessTokenUrl)) flow.accessTokenUrl = o.accessTokenUrl;
      if (isNonEmptyString(o.refreshTokenUrl)) flow.refreshTokenUrl = o.refreshTokenUrl;
      if (isNonEmptyString(o.callbackUrl)) flow.callbackUrl = o.callbackUrl;
      const credentials = oauth2Credentials(o);
      if (credentials) flow.credentials = credentials;
      if (authorizationRequest || accessTokenRequest || refreshTokenRequest) {
        const params: Obj = {};
        if (authorizationRequest) params.authorizationRequest = authorizationRequest;
        if (accessTokenRequest) params.accessTokenRequest = accessTokenRequest;
        if (refreshTokenRequest) params.refreshTokenRequest = refreshTokenRequest;
        flow.additionalParameters = params;
      }
      if (isNonEmptyString(o.scope)) flow.scope = o.scope;
      if (isNonEmptyString(o.state)) flow.state = o.state;
      if (o.pkce !== null && o.pkce !== undefined) flow.pkce = o.pkce ? {} : { disabled: true };
      return finish(flow);
    }
    case "implicit": {
      const flow: Obj = { type: "oauth2", flow: "implicit" };
      if (isNonEmptyString(o.authorizationUrl)) flow.authorizationUrl = o.authorizationUrl;
      if (isNonEmptyString(o.callbackUrl)) flow.callbackUrl = o.callbackUrl;
      if (isNonEmptyString(o.clientId)) flow.credentials = { clientId: o.clientId };
      if (isNonEmptyString(o.scope)) flow.scope = o.scope;
      if (isNonEmptyString(o.state)) flow.state = o.state;
      if (authorizationRequest) flow.additionalParameters = { authorizationRequest };
      return finish(flow);
    }
    default:
      return undefined;
  }
};

export const toOcAuth = (auth: BAuth | null | undefined): Obj | "inherit" | undefined => {
  if (!auth || auth.mode === "none") return undefined;
  if (auth.mode === "inherit") return "inherit";
  const out: Obj = {};
  switch (auth.mode) {
    case "awsv4":
      out.type = "awsv4";
      pickStrings(out, auth.awsv4, ["accessKeyId", "secretAccessKey", "sessionToken", "service", "region", "profileName"]);
      return out;
    case "basic":
    case "digest":
    case "wsse":
      out.type = auth.mode;
      pickStrings(out, auth[auth.mode], ["username", "password"]);
      return out;
    case "ntlm":
      out.type = "ntlm";
      pickStrings(out, auth.ntlm, ["username", "password", "domain"]);
      return out;
    case "bearer":
      out.type = "bearer";
      pickStrings(out, auth.bearer, ["token"]);
      return out;
    case "apikey": {
      out.type = "apikey";
      pickStrings(out, auth.apikey, ["key", "value"]);
      const placement = auth.apikey?.placement;
      if (placement === "header") out.placement = "header";
      else if (placement === "queryparams") out.placement = "query";
      return out;
    }
    case "akamai-edgegrid": {
      out.type = "akamai-edgegrid";
      const e = auth.akamaiEdgegrid;
      pickStrings(out, e, ["accessToken", "clientToken", "clientSecret", "nonce", "timestamp", "baseURL", "headersToSign"]);
      if (typeof e?.maxBodySize === "number") out.maxBodySize = e.maxBodySize;
      return out;
    }
    case "oauth1": {
      out.type = "oauth1";
      const o = auth.oauth1;
      if (!o) return out;
      pickStrings(out, o as Record<string, unknown>, ["consumerKey", "consumerSecret", "accessToken", "accessTokenSecret", "callbackUrl", "verifier", "signatureMethod"]);
      if (isString(o.privateKey)) out.privateKey = { type: o.privateKeyType === "file" ? "file" : "text", value: o.privateKey };
      pickStrings(out, o as Record<string, unknown>, ["timestamp", "nonce", "version", "realm", "placement"]);
      if (typeof o.includeBodyHash === "boolean") out.includeBodyHash = o.includeBodyHash;
      return out;
    }
    case "oauth2":
      return toOcOAuth2(auth.oauth2);
    default:
      return undefined;
  }
};

// --- items ---------------------------------------------------------------------------------------

const itemInfo = (item: BItem, type: string): Obj => {
  const info: Obj = { name: isNonEmptyString(item.name) ? item.name : "Untitled Request", type };
  if (item.seq) info.seq = item.seq;
  if (item.tags?.length) info.tags = item.tags;
  if (isNonEmptyString(item.description)) info.description = item.description;
  return info;
};

const httpRuntime = (r: BRequest, scriptKeys: (keyof BScript)[], withActions: boolean): Obj | undefined => {
  const runtime: Obj = {};
  const variables = toOcVariables(r.vars?.req);
  if (variables) runtime.variables = variables;
  const scripts = toOcScripts(r, scriptKeys);
  if (scripts) runtime.scripts = scripts;
  const assertions = toOcAssertions(r.assertions);
  if (assertions) runtime.assertions = assertions;
  if (withActions) {
    const actions = toOcActions(r.vars?.res);
    if (actions) runtime.actions = actions;
  }
  return Object.keys(runtime).length ? runtime : undefined;
};

const httpSettings = (s: Record<string, unknown> | undefined, withOmitHeaders: boolean): Obj => {
  const settings: Obj = {};
  settings.encodeUrl = s?.encodeUrl === false ? false : true;
  settings.timeout = resolveTimeoutSetting(s?.timeout);
  settings.followRedirects = s?.followRedirects === false ? false : true;
  settings.maxRedirects = toMaxRedirects(s?.maxRedirects);
  settings.forwardAuthorizationHeader = (s?.forwardAuthorizationHeader as boolean | undefined) ?? true;
  if (withOmitHeaders) {
    const omit = normalizeOmitHeaders(s?.omitHeaders);
    if (omit) settings.omitHeaders = omit;
  }
  if (s?.httpVersion !== undefined) settings.httpVersion = s.httpVersion;
  return settings;
};

const toOcExample = (example: NonNullable<BItem["examples"]>[number]): Obj => {
  const oc: Obj = { name: example?.name || "Untitled Example" };
  if (isNonEmptyString(example.description)) oc.description = example.description;
  if (example.request) {
    const req: Obj = { url: example.request.url || "", method: example.request.method || "GET" };
    const headers = toOcHeaders(example.request.headers);
    if (headers) req.headers = headers;
    const params = toOcParams(example.request.params);
    if (params) req.params = params;
    const body = toOcBody(example.request.body);
    if (body !== undefined) req.body = body;
    oc.request = req;
  }
  if (example.response) {
    const res: Obj = {};
    const status = Number(example.response.status);
    if (Number.isInteger(status) && status > 0) res.status = status;
    if (isNonEmptyString(example.response.statusText)) res.statusText = example.response.statusText;
    const headers = toOcResponseHeaders(example.response.headers);
    if (headers) res.headers = headers;
    const body = example.response.body;
    if (body && body.type && body.content !== undefined) {
      res.body = { type: body.type, data: typeof body.content === "string" ? body.content : JSON.stringify(body.content, null, 2) };
    }
    oc.response = res;
  }
  return oc;
};

const httpRequestToOc = (item: BItem): Obj => {
  const r = item.request as BRequest;
  const oc: Obj = { info: itemInfo(item, "http") };
  const http: Obj = { method: isNonEmptyString(r.method) ? r.method : "GET", url: isNonEmptyString(r.url) ? r.url : "" };
  const headers = toOcHeaders(r.headers);
  if (headers) http.headers = headers;
  const params = toOcParams(r.params);
  if (params) http.params = params;
  const body = toOcBody(r.body);
  if (body) http.body = body;
  const auth = toOcAuth(r.auth);
  if (auth) http.auth = auth;
  oc.http = http;
  const runtime = httpRuntime(r, HTTP_SCRIPT_KEYS, true);
  if (runtime) oc.runtime = runtime;
  oc.settings = httpSettings(item.settings, true);
  if (item.examples?.length) oc.examples = item.examples.map(toOcExample);
  if (isNonEmptyString(r.docs)) oc.docs = r.docs;
  return oc;
};

const graphqlRequestToOc = (item: BItem): Obj => {
  const r = item.request as BRequest;
  const oc: Obj = { info: itemInfo(item, "graphql") };
  const graphql: Obj = { method: isNonEmptyString(r.method) ? r.method : "POST", url: isNonEmptyString(r.url) ? r.url : "" };
  const headers = toOcHeaders(r.headers);
  if (headers) graphql.headers = headers;
  const params = toOcParams(r.params);
  if (params) graphql.params = params;
  if (r.body?.mode === "graphql" && r.body.graphql) {
    const body: Obj = {};
    if (isNonEmptyString(r.body.graphql.query)) body.query = r.body.graphql.query;
    if (isNonEmptyString(r.body.graphql.variables)) body.variables = r.body.graphql.variables;
    if (Object.keys(body).length) graphql.body = body;
  }
  const auth = toOcAuth(r.auth);
  if (auth) graphql.auth = auth;
  oc.graphql = graphql;
  const runtime = httpRuntime(r, HTTP_SCRIPT_KEYS, true);
  if (runtime) oc.runtime = runtime;
  oc.settings = httpSettings(item.settings, false);
  if (isNonEmptyString(r.docs)) oc.docs = r.docs;
  return oc;
};

const grpcRequestToOc = (item: BItem): Obj => {
  const r = item.request as BRequest;
  const oc: Obj = { info: itemInfo(item, "grpc") };
  const grpc: Obj = { url: isNonEmptyString(r.url) ? r.url : "", method: isNonEmptyString(r.method) ? r.method : "" };
  if (r.methodType) grpc.methodType = r.methodType;
  if (isNonEmptyString(r.protoPath)) grpc.protoFilePath = r.protoPath;
  const metadata = toOcHeaders(r.headers);
  if (metadata) grpc.metadata = metadata;
  if (r.body?.mode === "grpc" && r.body.grpc?.length) {
    grpc.message = r.body.grpc.map(({ name, content }, i) => ({ title: name || `message ${i + 1}`, message: content || "" }));
  }
  const auth = toOcAuth(r.auth);
  if (auth) grpc.auth = auth;
  oc.grpc = grpc;
  const runtime = httpRuntime(r, GRPC_SCRIPT_KEYS, false);
  if (runtime) oc.runtime = runtime;
  if (isNonEmptyString(r.docs)) oc.docs = r.docs;
  return oc;
};

const wsRequestToOc = (item: BItem): Obj => {
  const r = item.request as BRequest;
  const oc: Obj = { info: itemInfo(item, "websocket") };
  const websocket: Obj = { url: isNonEmptyString(r.url) ? r.url : "" };
  const headers = toOcHeaders(r.headers);
  if (headers) websocket.headers = headers;
  const messages = r.body?.mode === "ws" ? r.body.ws || [] : [];
  if (messages.length) {
    const single = messages.length === 1;
    const hasCustomName = single && !!messages[0].name && messages[0].name.trim().length > 0;
    const hasContent = single && (messages[0].content || "").trim().length > 0;
    if (single && !hasCustomName && hasContent) {
      websocket.message = { type: messages[0].type || "text", data: messages[0].content || "" };
    } else {
      websocket.message = messages.map((m, i) => ({
        title: m.name || `message ${i + 1}`,
        selected: m.selected || false,
        message: { type: m.type || "text", data: m.content || "" },
      }));
    }
  }
  const auth = toOcAuth(r.auth);
  if (auth) websocket.auth = auth;
  oc.websocket = websocket;
  const runtime: Obj = {};
  const variables = toOcVariables(r.vars?.req);
  if (variables) runtime.variables = variables;
  const scripts = toOcScripts(r, HTTP_SCRIPT_KEYS);
  if (scripts) runtime.scripts = scripts;
  if (Object.keys(runtime).length) oc.runtime = runtime;
  const s = item.settings;
  if (s) {
    const timeout = Number(s.timeout);
    const keepAlive = Number(s.keepAliveInterval);
    oc.settings = { timeout: Number.isNaN(timeout) ? 0 : timeout, keepAliveInterval: Number.isNaN(keepAlive) ? 0 : keepAlive };
  }
  if (isNonEmptyString(r.docs)) oc.docs = r.docs;
  return oc;
};

/** The request file of a Bruno request item (`stringifyItem`). */
export const requestToOc = (item: BItem): Obj => {
  switch (item.type) {
    case "graphql-request":
      return graphqlRequestToOc(item);
    case "grpc-request":
      return grpcRequestToOc(item);
    case "ws-request":
      return wsRequestToOc(item);
    default:
      return httpRequestToOc(item);
  }
};

// --- folder.yml, opencollection.yml --------------------------------------------------------------

const requestDefaultsToOc = (defaults: BRequestDefaults | undefined): Obj | undefined => {
  if (!defaults) return undefined;
  const hasAuth = !!defaults.auth?.mode && defaults.auth.mode !== "none";
  const hasScripts = !!(defaults.script?.req || defaults.script?.res || defaults.tests);
  if (!(defaults.headers?.length || defaults.vars?.req?.length || defaults.vars?.res?.length || hasScripts || hasAuth)) {
    return undefined;
  }
  const request: Obj = {};
  const headers = toOcHeaders(defaults.headers);
  if (headers) request.headers = headers;
  if (hasAuth) {
    const auth = toOcAuth(defaults.auth);
    if (auth) request.auth = auth;
  }
  const variables = toOcVariables(defaults.vars?.req);
  if (variables) request.variables = variables;
  const actions = toOcActions(defaults.vars?.res);
  if (actions) request.actions = actions;
  if (hasScripts) {
    const scripts = toOcScripts(defaults, HTTP_SCRIPT_KEYS);
    if (scripts) request.scripts = scripts;
  }
  return request;
};

/** folder.yml (`stringifyFolder`). */
export const folderToOc = (root: BFolderRoot, fallbackName = "Untitled Folder"): Obj => {
  const info: Obj = { name: root.meta?.name || fallbackName, type: "folder" };
  const seq = root.meta?.seq;
  if (typeof seq === "number" && Number.isFinite(seq)) info.seq = seq;
  const tags = normalizeTags(root.meta?.tags);
  if (tags.length) info.tags = tags;
  const folder: Obj = { info };
  const request = requestDefaultsToOc(root.request);
  if (request) folder.request = request;
  if (root.docs?.trim().length) folder.docs = { content: root.docs, type: "text/markdown" };
  return folder;
};

/** opencollection.yml (`stringifyCollection`). */
export const collectionToOc = (root: BFolderRoot | undefined, config: BConfig): Obj => {
  const oc: Obj = { opencollection: "1.0.0" };
  const info: Obj = { name: config.name || "Untitled Collection" };
  if (config.version != null && config.version !== "") info.version = String(config.version);
  oc.info = info;

  const protoFiles = config.protobuf?.protoFiles || [];
  const importPaths = config.protobuf?.importPaths || [];
  const proxy = config.proxy as Record<string, unknown> | undefined;
  const proxyConfig = proxy && typeof proxy.config === "object" && proxy.config ? (proxy.config as Record<string, unknown>) : undefined;
  const validProxy = !!proxy && "inherit" in proxy && !!proxyConfig;
  const certs = config.clientCertificates?.certs || [];
  if (protoFiles.length || importPaths.length || validProxy || certs.length) {
    const cfg: Obj = {};
    if (protoFiles.length || importPaths.length) {
      const protobuf: Obj = {};
      if (protoFiles.length) protobuf.protoFiles = protoFiles.map((f) => ({ type: "file", path: f.path }));
      if (importPaths.length) {
        protobuf.importPaths = importPaths.map((p) => (p.enabled === false ? { path: p.path, disabled: true } : { path: p.path }));
      }
      cfg.protobuf = protobuf;
    }
    if (validProxy && proxyConfig) {
      const auth = (proxyConfig.auth || {}) as Record<string, unknown>;
      const out: Obj = {
        inherit: proxy.inherit,
        config: {
          protocol: proxyConfig.protocol || "http",
          hostname: proxyConfig.hostname || "",
          port: proxyConfig.port || "",
          auth: { username: auth.username || "", password: auth.password || "", ...(auth.disabled === true && { disabled: true }) },
          bypassProxy: proxyConfig.bypassProxy || "",
        },
      };
      if (proxy.disabled === true) out.disabled = true;
      cfg.proxy = out;
    }
    if (certs.length) {
      cfg.clientCertificates = certs
        .map((c) => {
          if (c.type === "cert") {
            return {
              domain: c.domain,
              type: "pem",
              certificateFilePath: c.certFilePath,
              privateKeyFilePath: c.keyFilePath,
              ...(c.passphrase ? { passphrase: c.passphrase } : {}),
              ...(c.disabled === true && { disabled: true }),
            };
          }
          if (c.type === "pfx") {
            return {
              domain: c.domain,
              type: "pkcs12",
              pkcs12FilePath: c.pfxFilePath,
              ...(c.passphrase ? { passphrase: c.passphrase } : {}),
              ...(c.disabled === true && { disabled: true }),
            };
          }
          return null;
        })
        .filter((c) => c !== null);
    }
    oc.config = cfg;
  }

  const request = requestDefaultsToOc(root?.request);
  if (request) oc.request = request;
  if (root?.docs?.trim().length) oc.docs = { content: root.docs, type: "text/markdown" };
  oc.bundled = false;

  const extensions: Obj = {};
  const bruno: Obj = {};
  if (config.ignore?.length) bruno.ignore = [...config.ignore];
  const presets = config.presets;
  if (presets?.requestType?.length || presets?.requestUrl?.length || presets?.defaultEnvironment?.length) {
    const p: Obj = {};
    const req: Obj = {};
    if (presets.requestType?.length) req.type = presets.requestType;
    if (presets.requestUrl?.length) req.url = presets.requestUrl;
    if (Object.keys(req).length) p.request = req;
    if (presets.defaultEnvironment?.length) p.defaultEnvironment = presets.defaultEnvironment;
    bruno.presets = p;
  }
  const scripts: Obj = {};
  if (config.scripts?.additionalContextRoots?.length) scripts.additionalContextRoots = config.scripts.additionalContextRoots;
  if (config.scripts?.flow === "sandwich" || config.scripts?.flow === "sequential") scripts.flow = config.scripts.flow;
  if (Object.keys(scripts).length) bruno.scripts = scripts;
  if (Object.keys(bruno).length) extensions.bruno = bruno;
  oc.extensions = extensions;
  return oc;
};

// --- environments --------------------------------------------------------------------------------

const ENV_NAME = /^[^\\/:*?"<>|]+$/;
const validatedExtends = (ref: unknown): string | string[] | undefined => {
  const one = (r: unknown) => (typeof r === "string" && ENV_NAME.test(r.trim()) ? r.trim() : undefined);
  if (typeof ref === "string") return one(ref);
  if (!Array.isArray(ref) || !ref.length) return undefined;
  const names = ref.map(one);
  return names.every((n): n is string => n !== undefined) ? names : undefined;
};

const toOcEnvironmentVariable = (v: BEnvironmentVariable): Obj => {
  if (v.secret === true) {
    const secret: Obj = { secret: true, name: v.name || "" };
    if (hasTypedMetadata(v)) secret.type = v.dataType;
    if (v.enabled === false) secret.disabled = true;
    if (v.description !== undefined) secret.description = v.description;
    return secret;
  }
  const valueStr = serializeVariableValue(v.value);
  const variable: Obj = { name: v.name || "", value: hasTypedMetadata(v) ? { type: v.dataType, data: valueStr } : valueStr };
  if (v.enabled === false) variable.disabled = true;
  if (v.description !== undefined) variable.description = v.description;
  return variable;
};

/** environments/<name>.yml (`stringifyEnvironment`). Secret variables carry no value. */
export const environmentToOc = (env: BEnvironment): Obj => {
  const oc: Obj = { name: env.name };
  const ext = validatedExtends(env.extends);
  if (ext) oc.extends = ext;
  if (env.color) oc.color = env.color;
  if (env.variables?.length) oc.variables = env.variables.map(toOcEnvironmentVariable);
  return oc;
};
