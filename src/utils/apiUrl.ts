// URL ↔ parameter table of HTTP requests, the way Bruno keeps them (`requestUrlChanged` /
// `updateQueryParam` in its collections slice): `http.params` of type query mirror the URL's
// query string (the URL is what gets sent), path params (`/:id`) are listed with their values.

import type { Json } from "./apiJson";

export interface ApiParam extends Json {
  name: string;
  value: string;
  type: "query" | "path";
  disabled?: boolean;
}

/** `[before ?, query, #fragment]`; the query has no `?` and the fragment no `#`. */
export function splitUrl(url: string): { base: string; query: string | null; hash: string | null } {
  const hashAt = url.indexOf("#");
  const qAt = url.indexOf("?");
  if (qAt >= 0 && (hashAt < 0 || qAt < hashAt)) {
    const rest = url.slice(qAt + 1);
    const h = rest.indexOf("#");
    return { base: url.slice(0, qAt), query: h >= 0 ? rest.slice(0, h) : rest, hash: h >= 0 ? rest.slice(h + 1) : null };
  }
  if (hashAt >= 0) return { base: url.slice(0, hashAt), query: null, hash: url.slice(hashAt + 1) };
  return { base: url, query: null, hash: null };
}

/** Query pairs as typed (not decoded, so `{{vars}}` and escapes stay as they are). */
export function parseQuery(query: string | null): { name: string; value: string }[] {
  if (!query) return [];
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      return eq < 0 ? { name: pair, value: "" } : { name: pair.slice(0, eq), value: pair.slice(eq + 1) };
    })
    .filter((p) => p.name !== "");
}

/** Bruno's `stringifyQueryParams`: a name without a value is written alone. */
export function stringifyQuery(params: { name: string; value: string }[]): string {
  return params
    .filter((p) => p.name.trim() !== "")
    .map((p) => (p.value.trim() === "" ? p.name : `${p.name}=${p.value}`))
    .join("&");
}

/** Names of the path parameters (`/users/:id` → `id`), each once. */
export function pathParamNames(url: string): string[] {
  let path = splitUrl(url).base;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path);
  if (scheme) path = path.slice(scheme[0].length);
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg.length > 1 && seg[0] === ":") {
      const name = seg.slice(1);
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * The parameter list after the URL was edited: query params from the URL (keeping the fields of
 * a matching existing row), then the disabled query params, then path params (existing values
 * kept by name).
 */
export function paramsFromUrl(url: string, params: ApiParam[]): ApiParam[] {
  const fromUrl = parseQuery(splitUrl(url).query);
  const enabled = params.filter((p) => p.type === "query" && !p.disabled);
  const used = new Set<ApiParam>();
  const query: ApiParam[] = fromUrl.map((q, i) => {
    const same = enabled[i] && enabled[i].name === q.name && !used.has(enabled[i]) ? enabled[i] : enabled.find((p) => p.name === q.name && !used.has(p));
    if (same) {
      used.add(same);
      return { ...same, value: q.value };
    }
    return { name: q.name, value: q.value, type: "query" };
  });
  const disabled = params.filter((p) => p.type === "query" && p.disabled);
  const oldPath = params.filter((p) => p.type === "path");
  const path: ApiParam[] = pathParamNames(url).map((name) => oldPath.find((p) => p.name === name) ?? { name, value: "", type: "path" });
  return [...query, ...disabled, ...path];
}

/** The URL with its query string rebuilt from the enabled query params (after a table edit). */
export function urlWithParams(url: string, params: ApiParam[]): string {
  const { base, hash } = splitUrl(url);
  const q = stringifyQuery(params.filter((p) => p.type === "query" && !p.disabled));
  return `${base}${q ? `?${q}` : ""}${hash !== null ? `#${hash}` : ""}`;
}

/** Whether the text pasted into the URL bar looks like a curl command. */
export function looksLikeCurl(text: string): boolean {
  return /^\s*curl(\.exe)?\s/i.test(text);
}
