// Name / value rows (headers, params, form fields, variables) of the API workbench and their
// bulk-edit text: one `name: value` per line, disabled rows prefixed with `//` (Bruno / Postman).

import type { Json } from "./apiJson";

export interface KvRow extends Json {
  name: string;
  value: string;
  disabled?: boolean;
}

export function kvToText(rows: KvRow[]): string {
  return rows.map((r) => `${r.disabled ? "//" : ""}${r.name}: ${r.value}`).join("\n");
}

/**
 * Rows from bulk-edit text. Other fields of a row (description ...) are kept when a row of the
 * same name existed.
 */
export function textToKv(text: string, old: KvRow[] = []): KvRow[] {
  const pool = [...old];
  const out: KvRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    let disabled = false;
    if (line.startsWith("//")) {
      disabled = true;
      line = line.slice(2).trim();
    }
    const colon = line.indexOf(":");
    const name = (colon < 0 ? line : line.slice(0, colon)).trim();
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (!name) continue;
    const i = pool.findIndex((r) => r.name === name);
    const prev = i >= 0 ? pool.splice(i, 1)[0] : undefined;
    const row: KvRow = { ...(prev ?? {}), name, value };
    if (disabled) row.disabled = true;
    else delete row.disabled;
    out.push(row);
  }
  return out;
}

/** Common request header names for the header table's suggestions. */
export const COMMON_HEADERS = [
  "Accept", "Accept-Charset", "Accept-Encoding", "Accept-Language", "Authorization", "Cache-Control", "Connection", "Content-Disposition",
  "Content-Encoding", "Content-Length", "Content-Type", "Cookie", "DNT", "Expect", "Forwarded", "From", "Host", "If-Match", "If-Modified-Since",
  "If-None-Match", "If-Range", "If-Unmodified-Since", "Keep-Alive", "Origin", "Pragma", "Prefer", "Range", "Referer", "TE", "Upgrade",
  "User-Agent", "Via", "X-API-Key", "X-Correlation-ID", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Request-ID", "X-Requested-With",
];

/** Bruno's assertion operators; the ones after `isEmpty` take no value. */
export const ASSERT_OPERATORS = [
  "eq", "neq", "gt", "gte", "lt", "lte", "in", "notIn", "contains", "notContains", "length", "matches", "notMatches", "startsWith", "endsWith",
  "between", "isEmpty", "isNotEmpty", "isNull", "isUndefined", "isDefined", "isTruthy", "isFalsy", "isJson", "isNumber", "isString", "isBoolean",
  "isArray",
] as const;

export function operatorTakesValue(op: string): boolean {
  const i = ASSERT_OPERATORS.indexOf(op as (typeof ASSERT_OPERATORS)[number]);
  return i < 0 || i < ASSERT_OPERATORS.indexOf("isEmpty");
}
