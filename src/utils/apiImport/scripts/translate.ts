// Rewrites member chains (`pm.environment.get(...)`, `res.getBody()`) in JavaScript source using a
// table keyed by the chain's dotted path, the way Bruno's AST translators match
// `getMemberExpressionString` (a call inside a chain is written `()`: `pm.cookies.jar().get`).
// The longest matching prefix of a chain wins; arguments are translated recursively.

import { joinTokens, matchingBracket, nextSignificant, prevSignificant, splitArgs, tokenizeJs, type JsToken } from "./jsTokens";

export type ChainRule =
  /** Replace the member path; whatever follows (a call, more members) stays. */
  | { to: string }
  /** Replace the member path and the call right after it. */
  | { call: (args: string[]) => string }
  /** Replace the member path when it is not called (`pm.response.to.be.ok;`). */
  | { prop: () => string };

type Step =
  | { kind: "name"; name: string; end: number }
  | { kind: "call"; open: number; close: number; end: number }
  | { kind: "index"; name: string; end: number };

const unquote = (s: string): string | undefined => {
  const m = /^(['"])(.*)\1$/s.exec(s);
  return m ? m[2] : undefined;
};

const readChain = (tokens: JsToken[], start: number): Step[] => {
  const steps: Step[] = [{ kind: "name", name: tokens[start].text, end: start }];
  let j = start + 1;
  for (;;) {
    const k = nextSignificant(tokens, j);
    if (k < 0) break;
    const t = tokens[k];
    if (t.type === "punct" && (t.text === "." || t.text === "?.")) {
      const n = nextSignificant(tokens, k + 1);
      if (n < 0) break;
      if (tokens[n].type === "ident") {
        steps.push({ kind: "name", name: tokens[n].text, end: n });
        j = n + 1;
        continue;
      }
      if (t.text === "?." && tokens[n].type === "punct" && tokens[n].text === "(") {
        const close = matchingBracket(tokens, n);
        if (close < 0) break;
        steps.push({ kind: "call", open: n, close, end: close });
        j = close + 1;
        continue;
      }
      break;
    }
    if (t.type === "punct" && t.text === "(") {
      const close = matchingBracket(tokens, k);
      if (close < 0) break;
      steps.push({ kind: "call", open: k, close, end: close });
      j = close + 1;
      continue;
    }
    if (t.type === "punct" && t.text === "[") {
      const close = matchingBracket(tokens, k);
      if (close < 0) break;
      const inner = joinTokens(tokens.slice(k + 1, close)).trim();
      steps.push({ kind: "index", name: unquote(inner) ?? "[computed]", end: close });
      j = close + 1;
      continue;
    }
    break;
  }
  return steps;
};

const pathOf = (steps: Step[], upto: number): string => {
  let p = "";
  for (let s = 0; s <= upto; s++) {
    const st = steps[s];
    if (st.kind === "call") p += "()";
    else p += s === 0 ? st.name : `.${st.name}`;
  }
  return p;
};

/** Rewrites the `${...}` parts of a template literal. */
const translateTemplate = (text: string, fn: (code: string) => string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === "$" && text[i + 1] === "{") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const d = text[j];
        if (d === "'" || d === '"' || d === "`") {
          const q = d;
          j++;
          while (j < text.length && text[j] !== q) j += text[j] === "\\" ? 2 : 1;
          j++;
          continue;
        }
        if (d === "{") depth++;
        else if (d === "}") depth--;
        j++;
      }
      out += "${" + fn(text.slice(i + 2, j - 1)) + "}";
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
};

export const translateChains = (code: string, rules: Record<string, ChainRule>): string => {
  const tokens = tokenizeJs(code);
  const self = (c: string) => translateChains(c, rules);
  let out = "";
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "template") {
      out += translateTemplate(t.text, self);
      i++;
      continue;
    }
    if (t.type === "ident") {
      const p = prevSignificant(tokens, i);
      const afterDot = p >= 0 && tokens[p].type === "punct" && (tokens[p].text === "." || tokens[p].text === "?.");
      if (!afterDot) {
        const steps = readChain(tokens, i);
        let done = false;
        for (let s = steps.length - 1; s >= 0 && !done; s--) {
          const step = steps[s];
          if (step.kind === "call") continue;
          const rule = rules[pathOf(steps, s)];
          if (!rule) continue;
          const nextStep = steps[s + 1];
          if ("to" in rule) {
            out += rule.to;
            i = step.end + 1;
            done = true;
          } else if ("call" in rule) {
            if (nextStep?.kind !== "call") continue;
            const args = splitArgs(tokens, nextStep.open, nextStep.close).map(self);
            out += rule.call(args);
            i = nextStep.close + 1;
            done = true;
          } else {
            if (nextStep?.kind === "call") continue;
            out += rule.prop();
            i = step.end + 1;
            done = true;
          }
        }
        if (done) continue;
      }
    }
    out += t.text;
    i++;
  }
  return out;
};

/** Identifiers starting a chain that begin with one of `roots` and are still in the code. */
export const remainingChains = (code: string, roots: string[]): string[] => {
  const tokens = tokenizeJs(code);
  const found = new Set<string>();
  tokens.forEach((t, i) => {
    if (t.type !== "ident" || !roots.includes(t.text)) return;
    const p = prevSignificant(tokens, i);
    if (p >= 0 && tokens[p].type === "punct" && (tokens[p].text === "." || tokens[p].text === "?.")) return;
    const steps = readChain(tokens, i);
    if (steps.length < 2) return;
    const names = [];
    for (const st of steps) {
      if (st.kind !== "name") break;
      names.push(st.name);
    }
    if (names.length >= 2) found.add(names.slice(0, 3).join("."));
  });
  return [...found];
};
