// Splits a pasted command line into words the way the shell it was written for would: bash
// (quotes, `$'..'`, `\` escapes and continuations), Windows cmd (`^` escapes and continuations,
// then the C runtime's quoting rules, the form Chrome's "Copy as cURL (cmd)" produces) or
// PowerShell (backtick escapes and continuations, `''` inside single quotes).

export type ShellDialect = "bash" | "cmd" | "powershell";

/** A word of a command, or a control operator (`|`, `;`, `&&`, `||`) between commands. */
export interface ShellToken {
  text: string;
  op?: boolean;
}

export const detectDialect = (text: string): ShellDialect => {
  if (/\^\r?\n/.test(text) || /\^"/.test(text)) return "cmd";
  if (/`\r?\n/.test(text) || /^\s*curl\.exe\b/i.test(text) || /^\s*(?:Invoke-WebRequest|iwr)\b/i.test(text)) return "powershell";
  return "bash";
};

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";

const ANSI_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

const tokenizeBash = (src: string): ShellToken[] => {
  const out: ShellToken[] = [];
  let word = "";
  let inWord = false;
  const flush = () => {
    if (inWord) out.push({ text: word });
    word = "";
    inWord = false;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      const next = src[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r" && src[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (next !== undefined) {
        word += next;
        inWord = true;
      }
      i += 2;
      continue;
    }
    if (isSpace(c)) {
      flush();
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "|" || c === ";" || (c === "&" && src[i + 1] === "&")) {
      flush();
      const op = c === ";" ? ";" : src[i + 1] === c ? c + c : c;
      out.push({ text: op, op: true });
      i += op.length;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      word += end < 0 ? src.slice(i + 1) : src.slice(i + 1, end);
      inWord = true;
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      i += 2;
      inWord = true;
      while (i < src.length && src[i] !== "'") {
        if (src[i] === "\\" && i + 1 < src.length) {
          const e = src[i + 1];
          if (e === "x") {
            const hex = /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 2))?.[0] || "";
            word += hex ? String.fromCharCode(parseInt(hex, 16)) : "\\x";
            i += 2 + hex.length;
          } else if (e === "u" || e === "U") {
            const hex = new RegExp(`^[0-9a-fA-F]{1,${e === "u" ? 4 : 8}}`).exec(src.slice(i + 2))?.[0] || "";
            word += hex ? String.fromCodePoint(parseInt(hex, 16)) : "\\" + e;
            i += 2 + hex.length;
          } else if (/[0-7]/.test(e)) {
            const oct = /^[0-7]{1,3}/.exec(src.slice(i + 1))?.[0] || "0";
            word += String.fromCharCode(parseInt(oct, 8));
            i += 1 + oct.length;
          } else {
            word += ANSI_ESCAPES[e] ?? "\\" + e;
            i += 2;
          }
          continue;
        }
        word += src[i++];
      }
      i++;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          const e = src[i + 1];
          if (e === "\n") {
            i += 2;
            continue;
          }
          if (e === "$" || e === "`" || e === '"' || e === "\\") {
            word += e;
            i += 2;
            continue;
          }
        }
        word += src[i++];
      }
      i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return out;
};

/** The cmd layer: `^` escapes and continuations, and `"` regions where `^` is literal. */
const unescapeCmd = (src: string): string => {
  let out = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (!quoted && c === "^") {
      const next = src[i + 1];
      if (next === "\r" && src[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next !== undefined) out += next;
      i++;
      continue;
    }
    if (c === '"') quoted = !quoted;
    out += c;
  }
  return out;
};

/** CommandLineToArgvW / the MSVC runtime's argument splitting. */
const splitMsvc = (src: string): ShellToken[] => {
  const out: ShellToken[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      let n = 0;
      while (src[i + n] === "\\") n++;
      if (src[i + n] === '"') {
        word += "\\".repeat(Math.floor(n / 2));
        if (n % 2 === 1) {
          word += '"';
          i += n + 1;
        } else {
          i += n;
        }
      } else {
        word += "\\".repeat(n);
        i += n;
      }
      inWord = true;
      continue;
    }
    if (c === '"') {
      if (quoted && src[i + 1] === '"') {
        word += '"';
        i += 2;
        continue;
      }
      quoted = !quoted;
      inWord = true;
      i++;
      continue;
    }
    if (!quoted && isSpace(c)) {
      if (inWord) out.push({ text: word });
      word = "";
      inWord = false;
      i++;
      continue;
    }
    if (!quoted && (c === "|" || (c === "&" && src[i + 1] === "&"))) {
      if (inWord) out.push({ text: word });
      word = "";
      inWord = false;
      const op = src[i + 1] === c ? c + c : c;
      out.push({ text: op, op: true });
      i += op.length;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  if (inWord) out.push({ text: word });
  return out;
};

const PS_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b" };

const tokenizePowerShell = (src: string): ShellToken[] => {
  const out: ShellToken[] = [];
  let word = "";
  let inWord = false;
  const flush = () => {
    if (inWord) out.push({ text: word });
    word = "";
    inWord = false;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "`") {
      const next = src[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r" && src[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (next !== undefined) {
        word += PS_ESCAPES[next] ?? next;
        inWord = true;
      }
      i += 2;
      continue;
    }
    if (isSpace(c)) {
      flush();
      i++;
      continue;
    }
    if (c === "|" || c === ";" || (c === "&" && src[i + 1] === "&")) {
      flush();
      const op = c === ";" ? ";" : src[i + 1] === c ? c + c : c;
      out.push({ text: op, op: true });
      i += op.length;
      continue;
    }
    if (c === "'" || c === "\u2018" || c === "\u2019") {
      i++;
      inWord = true;
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") {
          word += "'";
          i += 2;
          continue;
        }
        if (src[i] === "'") break;
        word += src[i++];
      }
      i++;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < src.length) {
        if (src[i] === "`" && i + 1 < src.length) {
          word += PS_ESCAPES[src[i + 1]] ?? src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === '"' && src[i + 1] === '"') {
          word += '"';
          i += 2;
          continue;
        }
        if (src[i] === '"') break;
        word += src[i++];
      }
      i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return out;
};

export const tokenizeShell = (text: string, dialect: ShellDialect = detectDialect(text)): ShellToken[] => {
  switch (dialect) {
    case "cmd":
      return splitMsvc(unescapeCmd(text));
    case "powershell":
      return tokenizePowerShell(text);
    default:
      return tokenizeBash(text);
  }
};

/** The commands of a pipeline / list, each as its words. */
export const splitCommands = (text: string, dialect?: ShellDialect): string[][] => {
  const commands: string[][] = [[]];
  for (const token of tokenizeShell(text, dialect)) {
    if (token.op) commands.push([]);
    else commands[commands.length - 1].push(token.text);
  }
  return commands.filter((c) => c.length > 0);
};

/** `curl`, `/usr/bin/curl`, `curl.exe`, `C:\x\curl.exe` -> `curl`. */
export const programName = (word: string): string =>
  (word.split(/[\\/]/).pop() || word).replace(/\.exe$/i, "").toLowerCase();

/** Finds the first command run with `program` and returns its arguments. */
export const findCommand = (text: string, program: string): { args: string[]; commands: string[][] } | null => {
  const commands = splitCommands(text.trim().replace(/^\$\s+/, ""));
  for (const cmd of commands) {
    const at = cmd.findIndex((w, i) => programName(w) === program && (i === 0 || /^(?:sudo|env|command|exec|time|&)$/.test(cmd[i - 1])));
    if (at >= 0) return { args: cmd.slice(at + 1), commands };
  }
  return null;
};
