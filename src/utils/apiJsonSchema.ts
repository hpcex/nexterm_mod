// Completion of a JSON message from the JSON Schema of its type (gRPC input messages,
// `grpc::message_schema` on the backend): property names inside objects, enum / boolean values,
// `{}` / `[]` for nested messages and lists. The text may be incomplete and may contain
// `{{variables}}` in place of values.

export type JsonSchema = { [key: string]: unknown };

export interface JsonCursor {
  /** Keys / indexes from the root to the object (`key`) or the value (`value`) at the cursor. */
  path: (string | number)[];
  at: "key" | "value";
  /** Start of the token being typed (its opening quote when quoted). */
  from: number;
  /** End of the token: past an already-closed quote right after the cursor. */
  to: number;
  /** What has been typed of the token, without the quote. */
  prefix: string;
  quoted: boolean;
  /** Property names already in the object (`key`). */
  present: string[];
}

type Frame =
  | { kind: "object"; via: string | number | undefined; key: string | undefined; keys: string[]; expect: "key" | "colon" | "value" | "comma" }
  | { kind: "array"; via: string | number | undefined; index: number; expect: "value" | "comma" };

const WORD = /[A-Za-z0-9_.+-]/;

/** Where the cursor is in the (possibly incomplete) JSON text; null where nothing completes. */
export function jsonCursor(text: string, pos: number): JsonCursor | null {
  const stack: Frame[] = [];
  let rootDone = false;
  const top = () => stack[stack.length - 1];
  const atKey = () => {
    const f = top();
    return f?.kind === "object" && f.expect === "key";
  };
  const atValue = () => {
    const f = top();
    if (!f) return !rootDone;
    return f.expect === "value";
  };
  const valueDone = () => {
    const f = top();
    if (!f) rootDone = true;
    else f.expect = "comma";
  };
  const childVia = (): string | number | undefined => {
    const f = top();
    if (!f) return undefined;
    return f.kind === "object" ? f.key : f.index;
  };
  const pathTo = (): (string | number)[] => stack.slice(1).map((f) => f.via as string | number);
  const cursor = (from: number, prefix: string, quoted: boolean): JsonCursor | null => {
    const f = top();
    const to = quoted && text[pos] === '"' ? pos + 1 : pos;
    if (f?.kind === "object" && f.expect === "key") return { path: pathTo(), at: "key", from, to, prefix, quoted, present: f.keys };
    if (!atValue()) return null;
    const path = f ? [...pathTo(), childVia() as string | number] : [];
    return { path, at: "value", from, to, prefix, quoted, present: [] };
  };

  let i = 0;
  while (i < pos) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= pos) return atKey() || atValue() ? cursor(i, text.slice(i + 1, pos), true) : null;
      const s = text.slice(i + 1, j);
      const f = top();
      if (f?.kind === "object" && f.expect === "key") {
        f.key = s;
        f.keys.push(s);
        f.expect = "colon";
      } else {
        valueDone();
      }
      i = j + 1;
      continue;
    }
    if (c === "{" && text[i + 1] === "{" && atValue()) {
      // A `{{variable}}` in place of a value.
      const end = text.indexOf("}}", i + 2);
      if (end < 0 || end + 2 > pos) return null;
      valueDone();
      i = end + 2;
      continue;
    }
    if (c === "{" || c === "[") {
      const via = childVia();
      stack.push(c === "{" ? { kind: "object", via, key: undefined, keys: [], expect: "key" } : { kind: "array", via, index: 0, expect: "value" });
      i++;
      continue;
    }
    if (c === "}" || c === "]") {
      stack.pop();
      valueDone();
      i++;
      continue;
    }
    if (c === ":") {
      const f = top();
      if (f?.kind === "object") f.expect = "value";
      i++;
      continue;
    }
    if (c === ",") {
      const f = top();
      if (f?.kind === "object") {
        f.expect = "key";
        f.key = undefined;
      } else if (f) {
        f.index++;
        f.expect = "value";
      }
      i++;
      continue;
    }
    if (WORD.test(c)) {
      let j = i;
      while (j < text.length && WORD.test(text[j])) j++;
      if (j >= pos) return cursor(i, text.slice(i, pos), false);
      if (atKey()) {
        // An unquoted key (invalid JSON, but complete it as one).
        const f = top() as Extract<Frame, { kind: "object" }>;
        f.key = text.slice(i, j);
        f.keys.push(f.key);
        f.expect = "colon";
      } else {
        valueDone();
      }
      i = j;
      continue;
    }
    i++;
  }
  return cursor(pos, "", false);
}

function deref(root: JsonSchema, s: unknown, depth = 0): JsonSchema | undefined {
  if (!s || typeof s !== "object" || depth > 32) return undefined;
  const o = s as JsonSchema;
  const ref = o.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
    const defs = root.$defs as JsonSchema | undefined;
    return deref(root, defs?.[ref.slice("#/$defs/".length)], depth + 1);
  }
  return o;
}

/** The schema of the value at `path` (following `$ref`s, list items and map values). */
export function schemaAt(root: JsonSchema, path: (string | number)[]): JsonSchema | undefined {
  let s = deref(root, root);
  for (const seg of path) {
    if (!s) return undefined;
    if (typeof seg === "number") {
      s = deref(root, s.items);
    } else {
      const props = s.properties as JsonSchema | undefined;
      const extra = s.additionalProperties;
      s = deref(root, props && Object.prototype.hasOwnProperty.call(props, seg) ? props[seg] : extra && typeof extra === "object" ? extra : undefined);
    }
  }
  return s;
}

function types(s: JsonSchema): string[] {
  const t = s.type;
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : typeof t === "string" ? [t] : [];
}

export interface SchemaOption {
  label: string;
  /** Text that replaces the token. */
  apply: string;
  detail?: string;
  info?: string;
  type: "property" | "enum" | "keyword" | "constant";
}

export interface SchemaCompletion {
  from: number;
  to: number;
  options: SchemaOption[];
}

function skeleton(s: JsonSchema | undefined): string {
  if (!s) return "";
  const t = types(s);
  if (t.includes("object")) return "{}";
  if (t.includes("array")) return "[]";
  return "";
}

function matches(label: string, prefix: string): boolean {
  return !prefix || label.toLowerCase().includes(prefix.toLowerCase());
}

/**
 * Completions at `pos` of `text` from `schema`. Without anything typed (`explicit` false) only
 * the value of a property just written gets suggestions, not every key.
 */
export function jsonSchemaCompletions(schema: JsonSchema, text: string, pos: number, explicit: boolean): SchemaCompletion | null {
  const c = jsonCursor(text, pos);
  if (!c) return null;
  if (c.at === "key") {
    if (!explicit && !c.quoted && !c.prefix) return null;
    const obj = schemaAt(schema, c.path);
    const props = obj?.properties as JsonSchema | undefined;
    if (!props) return null;
    const after = text.slice(c.to).match(/^\s*:/) !== null;
    const options = Object.entries(props)
      .filter(([name]) => !c.present.includes(name) && matches(name, c.prefix))
      .map(([name, raw]): SchemaOption => {
        const p = deref(schema, raw);
        const desc = typeof (raw as JsonSchema)?.description === "string" ? ((raw as JsonSchema).description as string) : undefined;
        const proto = typeof (raw as JsonSchema)?.["x-proto-type"] === "string" ? ((raw as JsonSchema)["x-proto-type"] as string) : undefined;
        return { label: name, apply: after ? `"${name}"` : `"${name}": ${skeleton(p)}`, detail: proto, info: desc, type: "property" };
      });
    return options.length ? { from: c.from, to: c.to, options } : null;
  }
  const s = schemaAt(schema, c.path);
  if (!s) return null;
  const options: SchemaOption[] = [];
  const en = s.enum;
  if (Array.isArray(en)) {
    for (const v of en) {
      const label = typeof v === "string" ? v : JSON.stringify(v);
      options.push({ label, apply: typeof v === "string" ? JSON.stringify(v) : String(v), type: "enum" });
    }
  }
  const t = types(s);
  if (t.includes("boolean")) options.push({ label: "true", apply: "true", type: "keyword" }, { label: "false", apply: "false", type: "keyword" });
  if (t.includes("null")) options.push({ label: "null", apply: "null", type: "keyword" });
  if (!c.quoted) {
    if (t.includes("object")) options.push({ label: "{}", apply: "{}", type: "constant" });
    if (t.includes("array")) options.push({ label: "[]", apply: "[]", type: "constant" });
  }
  const examples = s.examples;
  if (Array.isArray(examples)) {
    for (const v of examples) if (typeof v === "string") options.push({ label: v, apply: JSON.stringify(v), type: "constant" });
  }
  const filtered = options.filter((o) => matches(o.label, c.prefix));
  if (!filtered.length) return null;
  if (!explicit && !c.prefix && !c.quoted && filtered.every((o) => o.type === "constant")) return null;
  return { from: c.from, to: c.to, options: filtered };
}
