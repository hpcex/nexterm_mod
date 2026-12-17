// Auth forms of the API workbench ↔ OpenCollection `auth` values. Field names mirror Bruno's YAML
// (`bruno-filestore/src/formats/yml/common/auth.ts`, `auth-oauth2.ts`) and the OpenCollection
// schema (`oc-types/src/common/auth*.ts`). A form edits the object it was given, so fields the
// form does not know survive.

import { getIn, isObject, setIn, str, type Json } from "./apiJson";

export const AUTH_KINDS = ["inherit", "none", "basic", "bearer", "apikey", "digest", "ntlm", "wsse", "oauth1", "oauth2", "awsv4", "akamai-edgegrid"] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];

export const OAUTH2_FLOWS = ["client_credentials", "resource_owner_password_credentials", "authorization_code", "implicit"] as const;

/** The kind of an auth value: absent / "none" is none, the string "inherit", else its `type`. */
export function authKind(auth: unknown): AuthKind {
  if (auth === "inherit") return "inherit";
  if (!isObject(auth)) return "none";
  const t = str(auth.type);
  return (AUTH_KINDS as readonly string[]).includes(t) && t !== "inherit" ? (t as AuthKind) : "none";
}

/**
 * The value for a newly chosen kind. `undefined` = none (Bruno leaves the key out). User name and
 * password carry over between the kinds that have them.
 */
export function authForKind(kind: AuthKind, prev: unknown): unknown {
  if (kind === "none") return undefined;
  if (kind === "inherit") return "inherit";
  if (authKind(prev) === kind) return prev;
  const next: Json = { type: kind };
  if (kind === "oauth2") next.flow = "client_credentials";
  if (kind === "apikey") next.placement = "header";
  if (kind === "oauth1") {
    next.signatureMethod = "HMAC-SHA1";
    next.placement = "header";
  }
  const p = isObject(prev) ? prev : {};
  if (["basic", "digest", "ntlm", "wsse"].includes(kind)) {
    if (typeof p.username === "string") next.username = p.username;
    if (typeof p.password === "string") next.password = p.password;
  }
  return next;
}

export type AuthFieldKind = "text" | "secret" | "select" | "bool" | "textarea" | "number";

export interface AuthField {
  /** i18n key under `api.auth.f.` */
  key: string;
  kind: AuthFieldKind;
  options?: { value: string; label?: string }[];
  get: (a: Json) => string | boolean;
  set: (a: Json, v: string | boolean) => Json;
  /** Shown only when this returns true. */
  when?: (a: Json) => boolean;
}

/** A plain field at `path` (empty text removes it). */
function at(key: string, path: string[], kind: AuthFieldKind = "text", options?: AuthField["options"]): AuthField {
  return {
    key,
    kind,
    options,
    get: (a) => (kind === "bool" ? getIn(a, path) === true : str(getIn(a, path))),
    set: (a, v) => {
      if (kind === "bool") return setIn(a, path, v === true ? true : undefined);
      if (kind === "number") {
        const s = String(v).trim();
        return setIn(a, path, s === "" || !Number.isFinite(Number(s)) ? undefined : Number(s));
      }
      return setIn(a, path, v === "" ? undefined : v);
    },
  };
}

const opts = (...values: string[]) => values.map((value) => ({ value }));

/** Where an OAuth 2 token goes: `tokenConfig.placement` is `{ header: prefix }` or `{ query: key }`. */
const tokenPlacement: AuthField = {
  key: "tokenPlacement",
  kind: "select",
  options: opts("header", "query"),
  get: (a) => (isObject(getIn(a, ["tokenConfig", "placement"])) && "query" in (getIn(a, ["tokenConfig", "placement"]) as Json) ? "query" : "header"),
  set: (a, v) => {
    const cur = getIn(a, ["tokenConfig", "placement"]);
    const text = isObject(cur) ? str(cur.header ?? cur.query) : "";
    return setIn(a, ["tokenConfig", "placement"], v === "query" ? { query: text || "access_token" } : { header: text === "access_token" ? "Bearer" : text || "Bearer" });
  },
};
const tokenPlacementValue: AuthField = {
  key: "tokenPlacementValue",
  kind: "text",
  get: (a) => {
    const p = getIn(a, ["tokenConfig", "placement"]);
    return isObject(p) ? str(p.header ?? p.query) : "";
  },
  set: (a, v) => {
    const p = getIn(a, ["tokenConfig", "placement"]);
    const key = isObject(p) && "query" in p ? "query" : "header";
    return setIn(a, ["tokenConfig", "placement"], { [key]: String(v) });
  },
};
/** PKCE: `{}` on, `{ disabled: true }` off, absent = off (Bruno's default for new auth). */
const pkce: AuthField = {
  key: "pkce",
  kind: "bool",
  get: (a) => isObject(a.pkce) && a.pkce.disabled !== true,
  set: (a, v) => {
    if (!v) return setIn(a, ["pkce"], { disabled: true });
    const { disabled: _off, ...rest } = isObject(a.pkce) ? a.pkce : {};
    void _off;
    return setIn(a, ["pkce"], rest);
  },
};
const pkceMethod: AuthField = {
  ...at("pkceMethod", ["pkce", "method"], "select", opts("S256", "plain")),
  get: (a) => str(getIn(a, ["pkce", "method"])) || "S256",
  when: (a) => isObject(a.pkce) && a.pkce.disabled !== true,
};
/** OAuth 1 private key: `{ type: file | text, value }`. */
const privateKeyType: AuthField = {
  key: "privateKeyType",
  kind: "select",
  options: opts("text", "file"),
  get: (a) => str(getIn(a, ["privateKey", "type"])) || "text",
  set: (a, v) => setIn(a, ["privateKey"], { type: v, value: str(getIn(a, ["privateKey", "value"])) }),
  when: (a) => str(a.signatureMethod).startsWith("RSA"),
};
const privateKeyValue: AuthField = {
  key: "privateKey",
  kind: "textarea",
  get: (a) => str(getIn(a, ["privateKey", "value"])),
  set: (a, v) => (v === "" ? setIn(a, ["privateKey"], undefined) : setIn(a, ["privateKey"], { type: str(getIn(a, ["privateKey", "type"])) || "text", value: v })),
  when: (a) => str(a.signatureMethod).startsWith("RSA"),
};

const userPass = [at("username", ["username"]), at("password", ["password"], "secret")];

function oauth2Fields(a: Json): AuthField[] {
  const flow = str(a.flow) || "client_credentials";
  const flowField: AuthField = {
    key: "flow",
    kind: "select",
    options: OAUTH2_FLOWS.map((value) => ({ value })),
    get: (x) => str(x.flow) || "client_credentials",
    set: (x, v) => setIn(x, ["flow"], v),
  };
  const f: AuthField[] = [flowField];
  if (flow === "authorization_code" || flow === "implicit") f.push(at("authorizationUrl", ["authorizationUrl"]), at("callbackUrl", ["callbackUrl"]));
  if (flow !== "implicit") f.push(at("accessTokenUrl", ["accessTokenUrl"]), at("refreshTokenUrl", ["refreshTokenUrl"]));
  f.push(at("clientId", ["credentials", "clientId"]));
  if (flow !== "implicit") {
    f.push(at("clientSecret", ["credentials", "clientSecret"], "secret"));
    f.push(at("credentialsPlacement", ["credentials", "placement"], "select", opts("basic_auth_header", "body")));
  }
  if (flow === "resource_owner_password_credentials") f.push(at("username", ["resourceOwner", "username"]), at("password", ["resourceOwner", "password"], "secret"));
  f.push(at("scope", ["scope"]));
  if (flow === "authorization_code" || flow === "implicit") f.push(at("state", ["state"]));
  if (flow === "authorization_code") f.push(pkce, pkceMethod);
  f.push(
    at("tokenId", ["tokenConfig", "id"]),
    at("tokenSource", ["tokenConfig", "source"], "select", opts("access_token", "id_token")),
    tokenPlacement,
    tokenPlacementValue,
    at("autoFetchToken", ["settings", "autoFetchToken"], "bool"),
    at("autoRefreshToken", ["settings", "autoRefreshToken"], "bool")
  );
  return f;
}

/** The form of an auth value (empty for none / inherit). */
export function authFields(auth: unknown): AuthField[] {
  const a = isObject(auth) ? auth : {};
  switch (authKind(auth)) {
    case "basic":
    case "digest":
    case "wsse":
      return userPass;
    case "ntlm":
      return [...userPass, at("domain", ["domain"])];
    case "bearer":
      return [at("token", ["token"], "secret")];
    case "apikey":
      return [at("key", ["key"]), at("value", ["value"], "secret"), at("placement", ["placement"], "select", opts("header", "query"))];
    case "awsv4":
      return [
        at("accessKeyId", ["accessKeyId"]),
        at("secretAccessKey", ["secretAccessKey"], "secret"),
        at("sessionToken", ["sessionToken"], "secret"),
        at("service", ["service"]),
        at("region", ["region"]),
        at("profileName", ["profileName"]),
      ];
    case "oauth1":
      return [
        at("consumerKey", ["consumerKey"]),
        at("consumerSecret", ["consumerSecret"], "secret"),
        at("accessToken", ["accessToken"]),
        at("accessTokenSecret", ["accessTokenSecret"], "secret"),
        at("signatureMethod", ["signatureMethod"], "select", opts("HMAC-SHA1", "HMAC-SHA256", "HMAC-SHA512", "RSA-SHA1", "RSA-SHA256", "RSA-SHA512", "PLAINTEXT")),
        privateKeyType,
        privateKeyValue,
        at("callbackUrl", ["callbackUrl"]),
        at("verifier", ["verifier"]),
        at("timestamp", ["timestamp"]),
        at("nonce", ["nonce"]),
        at("version", ["version"]),
        at("realm", ["realm"]),
        at("oauth1Placement", ["placement"], "select", opts("header", "query", "body")),
        at("includeBodyHash", ["includeBodyHash"], "bool"),
      ];
    case "oauth2":
      return oauth2Fields(a);
    case "akamai-edgegrid":
      return [
        at("accessToken", ["accessToken"]),
        at("clientToken", ["clientToken"]),
        at("clientSecret", ["clientSecret"], "secret"),
        at("baseURL", ["baseURL"]),
        at("headersToSign", ["headersToSign"]),
        at("maxBodySize", ["maxBodySize"], "number"),
        at("nonce", ["nonce"]),
        at("timestamp", ["timestamp"]),
      ];
    default:
      return [];
  }
}

/** A level of auth inheritance: the collection, or a folder (with or without folder.yml). */
export interface AuthLevel {
  kind: "collection" | "folder";
  /** Folder path ("" for the collection). */
  path: string;
  name: string;
  /** The level's `request.auth` (undefined when absent). */
  auth: unknown;
  /** Folder only: whether it has a folder.yml (folders without one are skipped). */
  hasFile?: boolean;
}

/**
 * Where an "inherit" auth comes from (the backend's `effective_auth`, Bruno's `mergeAuth`): the
 * collection's auth, replaced by each folder with a folder.yml whose auth is not "inherit"
 * (a folder.yml without auth means none). `levels`: collection first, then the folders down to
 * the request.
 */
export function inheritedAuth(levels: AuthLevel[]): { from: AuthLevel | null; auth: unknown } {
  let from: AuthLevel | null = null;
  let auth: unknown = undefined;
  for (const l of levels) {
    if (l.kind === "folder" && !l.hasFile) continue;
    if (l.auth === "inherit") continue;
    from = l;
    auth = l.auth;
  }
  return { from, auth: authKind(auth) === "none" ? undefined : auth };
}

/**
 * `text` with its `{{variables}}` replaced from `lookup` (the request's variables); null when one
 * of them has no known value (secret or undefined), so callers do not guess.
 */
export function resolveTemplate(text: string, lookup: (name: string) => { status: string; value?: unknown }): string | null {
  let ok = true;
  const out = text.replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => {
    const v = lookup(name);
    if (v.status !== "defined" || v.value === undefined || v.value === null) {
      ok = false;
      return "";
    }
    return typeof v.value === "string" ? v.value : JSON.stringify(v.value);
  });
  return ok ? out : null;
}

/** Where the backend caches an OAuth 2 auth's token: its (resolved) token URL and token id. */
export function oauth2CacheKey(auth: unknown, lookup: (name: string) => { status: string; value?: unknown }): { url: string | null; credentialsId: string } {
  const a = isObject(auth) ? auth : {};
  const raw = str(a.flow) === "implicit" ? str(a.authorizationUrl) : str(a.accessTokenUrl);
  const id = str(isObject(a.tokenConfig) ? a.tokenConfig.id : "").trim();
  const url = resolveTemplate(raw.trim(), lookup);
  return { url: url === null ? null : url.trim(), credentialsId: id || "credentials" };
}

/** Readable facts of a token response (access_token, expiry, refresh token...). */
export function tokenFacts(credentials: unknown): { accessToken: string; tokenType: string; refresh: boolean; scope: string; expiresAt?: number; idToken: boolean } {
  const c = isObject(credentials) ? credentials : {};
  const created = typeof c.created_at === "number" ? c.created_at : typeof c.createdAt === "number" ? c.createdAt : undefined;
  const expiresIn = typeof c.expires_in === "number" ? c.expires_in : Number(c.expires_in) || undefined;
  return {
    accessToken: str(c.access_token),
    tokenType: str(c.token_type),
    refresh: Boolean(str(c.refresh_token)),
    scope: str(c.scope),
    expiresAt: created !== undefined && expiresIn ? (created > 1e12 ? created : created * 1000) + expiresIn * 1000 : undefined,
    idToken: Boolean(str(c.id_token)),
  };
}
