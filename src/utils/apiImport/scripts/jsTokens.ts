// A small JavaScript tokenizer: enough to find identifiers and member chains outside strings,
// comments, template literals and regular expressions, and to put the text back together
// unchanged (tokens cover the whole source).

export type JsTokenType = "ws" | "comment" | "string" | "template" | "regex" | "number" | "ident" | "punct";

export interface JsToken {
  type: JsTokenType;
  text: string;
}

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);

const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
];

const isIdentStart = (c: string) => /[A-Za-z_$ -￿]/.test(c);
const isIdentPart = (c: string) => /[A-Za-z0-9_$ -￿]/.test(c);

const scanString = (src: string, i: number): number => {
  const q = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== q) {
    if (src[j] === "\\") j++;
    else if (src[j] === "\n") return j; // unterminated
    j++;
  }
  return Math.min(j + 1, src.length);
};

const scanTemplate = (src: string, i: number): number => {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && src[j + 1] === "{") {
      // Skip the embedded expression, honouring nested braces, strings and templates.
      let depth = 1;
      j += 2;
      while (j < src.length && depth > 0) {
        const d = src[j];
        if (d === "'" || d === '"') j = scanString(src, j);
        else if (d === "`") j = scanTemplate(src, j);
        else {
          if (d === "{") depth++;
          else if (d === "}") depth--;
          j++;
        }
      }
      continue;
    }
    j++;
  }
  return src.length;
};

const scanRegex = (src: string, i: number): number => {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") return -1;
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
};

export const tokenizeJs = (src: string): JsToken[] => {
  const out: JsToken[] = [];
  let i = 0;
  let prev: JsToken | undefined; // last significant token
  const push = (type: JsTokenType, end: number) => {
    const t = { type, text: src.slice(i, end) };
    out.push(t);
    if (type !== "ws" && type !== "comment") prev = t;
    i = end;
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j++;
      push("ws", j);
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      push("comment", nl < 0 ? src.length : nl);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      push("comment", end < 0 ? src.length : end + 2);
      continue;
    }
    if (c === "'" || c === '"') {
      push("string", scanString(src, i));
      continue;
    }
    if (c === "`") {
      push("template", scanTemplate(src, i));
      continue;
    }
    if (c === "/") {
      const regexAllowed =
        !prev ||
        (prev.type === "punct" && prev.text !== ")" && prev.text !== "]" && prev.text !== "}") ||
        (prev.type === "ident" && KEYWORDS_BEFORE_EXPRESSION.has(prev.text));
      if (regexAllowed) {
        const end = scanRegex(src, i);
        if (end > 0) {
          push("regex", end);
          continue;
        }
      }
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] || ""))) {
      let j = i + 1;
      while (j < src.length && /[0-9A-Za-z_.]/.test(src[j])) j++;
      push("number", j);
      continue;
    }
    if (isIdentStart(c) || c === "\\") {
      let j = i + 1;
      while (j < src.length && isIdentPart(src[j])) j++;
      push("ident", j);
      continue;
    }
    const p = PUNCTUATORS.find((x) => src.startsWith(x, i));
    push("punct", i + (p ? p.length : 1));
  }
  return out;
};

export const joinTokens = (tokens: JsToken[]): string => tokens.map((t) => t.text).join("");

/** Index of the next significant token at or after `i` (or -1). */
export const nextSignificant = (tokens: JsToken[], i: number): number => {
  for (let j = i; j < tokens.length; j++) if (tokens[j].type !== "ws" && tokens[j].type !== "comment") return j;
  return -1;
};

/** Index of the previous significant token before `i` (or -1). */
export const prevSignificant = (tokens: JsToken[], i: number): number => {
  for (let j = i - 1; j >= 0; j--) if (tokens[j].type !== "ws" && tokens[j].type !== "comment") return j;
  return -1;
};

/** Index of the bracket matching the opening one at `open` (or -1). */
export const matchingBracket = (tokens: JsToken[], open: number): number => {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const close = pairs[tokens[open].text];
  let depth = 0;
  for (let j = open; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type !== "punct") continue;
    if (t.text === tokens[open].text) depth++;
    else if (t.text === close && --depth === 0) return j;
  }
  return -1;
};

/** Splits the tokens between two brackets into top-level comma-separated argument texts. */
export const splitArgs = (tokens: JsToken[], open: number, close: number): string[] => {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  for (let j = open + 1; j < close; j++) {
    const t = tokens[j];
    if (t.type === "punct") {
      if ("([{".includes(t.text)) depth++;
      else if (")]}".includes(t.text)) depth--;
      else if (t.text === "," && depth === 0) {
        args.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += t.text;
  }
  if (cur.trim() || args.length) args.push(cur.trim());
  return args;
};
