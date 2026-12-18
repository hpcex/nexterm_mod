// `{{variable}}` tokens of the API workbench editors: highlighting (defined / unknown / secret /
// dynamic), hover (value and scope) and completion. Variables are resolved by the backend
// (`crates/nexterm-api/src/vars`); this only mirrors its lookup for display.

import type { ApiScopeName, ApiScopeVars } from "../types/api";

/** Bruno's dynamic variables (`{{$name}}`), as `NAMES` in `crates/nexterm-api/src/vars/dynamic.rs`. */
export const DYNAMIC_NAMES = [
  "guid", "timestamp", "isoTimestamp", "randomUUID", "randomNanoId", "randomAlphaNumeric", "randomBoolean", "randomInt", "randomColor", "randomHexColor",
  "randomAbbreviation", "randomIP", "randomIPV4", "randomIPV6", "randomMACAddress", "randomPassword", "randomLocale", "randomUserAgent", "randomProtocol",
  "randomSemver", "randomFirstName", "randomLastName", "randomFullName", "randomNamePrefix", "randomNameSuffix", "randomJobArea", "randomJobDescriptor",
  "randomJobTitle", "randomJobType", "randomPhoneNumber", "randomPhoneNumberExt", "randomCity", "randomStreetName", "randomStreetAddress", "randomCountry",
  "randomCountryCode", "randomLatitude", "randomLongitude", "randomAvatarImage", "randomImageUrl", "randomAbstractImage", "randomAnimalsImage",
  "randomBusinessImage", "randomCatsImage", "randomCityImage", "randomFoodImage", "randomNightlifeImage", "randomFashionImage", "randomPeopleImage",
  "randomNatureImage", "randomSportsImage", "randomTransportImage", "randomImageDataUri", "randomBankAccount", "randomBankAccountName", "randomCreditCardMask",
  "randomBankAccountBic", "randomBankAccountIban", "randomTransactionType", "randomCurrencyCode", "randomCurrencyName", "randomCurrencySymbol", "randomBitcoin",
  "randomCompanyName", "randomCompanySuffix", "randomBs", "randomBsAdjective", "randomBsBuzz", "randomBsNoun", "randomCatchPhrase", "randomCatchPhraseAdjective",
  "randomCatchPhraseDescriptor", "randomCatchPhraseNoun", "randomDatabaseColumn", "randomDatabaseType", "randomDatabaseCollation", "randomDatabaseEngine",
  "randomDateFuture", "randomDatePast", "randomDateRecent", "randomWeekday", "randomMonth", "randomDomainName", "randomDomainSuffix", "randomDomainWord",
  "randomEmail", "randomExampleEmail", "randomUserName", "randomUrl", "randomFileName", "randomFileType", "randomFileExt", "randomCommonFileName",
  "randomCommonFileType", "randomCommonFileExt", "randomFilePath", "randomDirectoryPath", "randomMimeType", "randomPrice", "randomProduct",
  "randomProductAdjective", "randomProductMaterial", "randomProductName", "randomDepartment", "randomNoun", "randomVerb", "randomIngverb", "randomAdjective",
  "randomWord", "randomWords", "randomPhrase", "randomLoremWord", "randomLoremWords", "randomLoremSentence", "randomLoremSentences", "randomLoremParagraph",
  "randomLoremParagraphs", "randomLoremText", "randomLoremSlug", "randomLoremLines",
];

const DYNAMIC = new Set(DYNAMIC_NAMES);

/** A run of text, or a `{{...}}` placeholder (`name` is its trimmed inside). */
export interface VarSegment {
  text: string;
  start: number;
  end: number;
  name?: string;
}

/** Splits text into plain runs and placeholders (`{{` + at least one non-`}` + `}}`). */
export function tokenizeVars(text: string): VarSegment[] {
  const out: VarSegment[] = [];
  const re = /\{\{([^}]+)\}\}/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), start: last, end: m.index });
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length, name: m[1].trim() });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), start: last, end: text.length });
  return out;
}

export type VarStatus = "defined" | "secret" | "dynamic" | "process" | "unknown";

export interface VarInfo {
  status: VarStatus;
  scope?: ApiScopeName;
  value?: unknown;
}

/** Lookup order, highest priority first (Bruno: runtime wins over request, folder, ...). */
const ORDER: ApiScopeName[] = ["runtime", "request", "folder", "environment", "collection", "global"];

export interface VarIndex {
  byName: Map<string, { scope: ApiScopeName; value: unknown; secret: boolean }>;
  processEnv: Map<string, unknown>;
}

export function buildVarIndex(scopes: ApiScopeVars[] | null | undefined): VarIndex {
  const byName = new Map<string, { scope: ApiScopeName; value: unknown; secret: boolean }>();
  const processEnv = new Map<string, unknown>();
  for (const scope of [...ORDER].reverse()) {
    for (const v of scopes?.find((s) => s.scope === scope)?.vars ?? []) byName.set(v.name, { scope, value: v.value, secret: v.secret });
  }
  for (const v of scopes?.find((s) => s.scope === "processEnv")?.vars ?? []) processEnv.set(v.name, v.value);
  return { byName, processEnv };
}

export const EMPTY_VAR_INDEX: VarIndex = { byName: new Map(), processEnv: new Map() };

/** `a.b[0].c` → ["a", "b", 0, "c"]. */
function pathOf(name: string): (string | number)[] {
  const out: (string | number)[] = [];
  for (const m of name.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) out.push(m[2] !== undefined ? Number(m[2]) : m[1]);
  return out;
}

/** What a placeholder's name refers to. */
export function lookupVar(index: VarIndex, rawName: string): VarInfo {
  const name = rawName.trim();
  if (name.startsWith("$")) return DYNAMIC.has(name.slice(1)) ? { status: "dynamic" } : { status: "unknown" };
  if (name.startsWith("process.env.")) {
    const key = name.slice("process.env.".length);
    // The backend lists only what the collection's .env files add; the OS environment resolves too.
    return index.processEnv.has(key) ? { status: "defined", scope: "processEnv", value: index.processEnv.get(key) } : { status: "process", scope: "processEnv" };
  }
  const direct = index.byName.get(name);
  if (direct) return direct.secret ? { status: "secret", scope: direct.scope } : { status: "defined", scope: direct.scope, value: direct.value };
  // lodash `get`: `user.name` reads into an object variable.
  const path = pathOf(name);
  if (path.length > 1 && typeof path[0] === "string") {
    const root = index.byName.get(path[0]);
    if (root && !root.secret) {
      let cur: unknown = typeof root.value === "string" ? tryJson(root.value) : root.value;
      for (const k of path.slice(1)) {
        if (cur === null || typeof cur !== "object") return { status: "unknown" };
        cur = (cur as Record<string | number, unknown>)[k as never];
      }
      if (cur !== undefined) return { status: "defined", scope: root.scope, value: cur };
    }
  }
  return { status: "unknown" };
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** A value as shown in the hover card. */
export function varValueText(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

/** Names that complete `query` (variables first, then `$dynamic` ones). */
export function completeVars(index: VarIndex, query: string, max = 80): { name: string; scope?: ApiScopeName; dynamic?: boolean }[] {
  const q = query.trim().toLowerCase();
  const match = (n: string) => !q || n.toLowerCase().includes(q);
  const rank = (n: string) => (n.toLowerCase().startsWith(q) ? 0 : 1);
  const vars = [...index.byName.entries()].filter(([n]) => match(n)).map(([name, v]) => ({ name, scope: v.scope }));
  vars.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const showDynamic = q.startsWith("$") || vars.length < max;
  const dyn = showDynamic
    ? DYNAMIC_NAMES.map((n) => `$${n}`)
        .filter(match)
        .map((name) => ({ name, dynamic: true }))
    : [];
  if (q.startsWith("$")) return [...dyn, ...vars].slice(0, max);
  return [...vars, ...dyn].slice(0, max);
}

/**
 * The placeholder being typed at `cursor`: after a `{{` that is not closed before the cursor.
 * `from` is where the name starts (after `{{`).
 */
export function varQueryAt(text: string, cursor: number): { from: number; query: string } | null {
  const before = text.slice(0, cursor);
  const open = before.lastIndexOf("{{");
  if (open < 0) return null;
  const inside = before.slice(open + 2);
  if (inside.includes("}") || inside.includes("{") || /\s{2,}|\n/.test(inside)) return null;
  return { from: open + 2, query: inside };
}

/** Inserts a completed name: replaces the typed part and closes the braces when needed. */
export function applyVarCompletion(text: string, from: number, cursor: number, name: string): { text: string; cursor: number } {
  const after = text.slice(cursor);
  const closed = after.startsWith("}}");
  // Replace the rest of the word after the cursor too (completing in the middle of a name).
  const rest = /^[\w.$-]*/.exec(after)?.[0] ?? "";
  const tail = closed ? after : after.slice(rest.length).startsWith("}}") ? after.slice(rest.length) : `}}${after.slice(rest.length)}`;
  const next = `${text.slice(0, from)}${name}${tail}`;
  return { text: next, cursor: from + name.length + 2 };
}
