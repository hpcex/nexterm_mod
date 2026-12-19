import type { ProtocolType, SessionConfig } from "../types/domain";
import { safeForCompletion } from "./completionSafety";

/** Accept only absolute paths. Keep POSIX case, whitespace and backslashes intact. */
export function normalizeCwd(raw?: string): string | undefined {
  if (!raw || raw.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return;
  if (/^\/?[a-z]:[\\/]/i.test(raw)) {
    const win = raw.replace(/^\//, "").replace(/\\/g, "/").replace(/\/+$/, "");
    return win.length === 2 ? win + "/" : win;
  }
  if (raw.startsWith("/")) return raw.replace(/\/+$/, "") || "/";
}

export function cwdKey(cwd?: string): string {
  return cwd && /^[a-z]:\//i.test(cwd) ? cwd.toLowerCase() : cwd ?? "";
}

/** CMD has no OSC 7. Read a standard Windows prompt at the start of input only. */
export function windowsPromptCwd(prompt: string): string | undefined {
  const m = /^(?:\([^)]+\) )?(?:PS )?([A-Za-z]:[\\/][^<>|]*)>+\s*$/.exec(prompt);
  return normalizeCwd(m?.[1]);
}

const interpreters: Record<string, RegExp> = {
  bash: /\.(?:bash|sh)$/i, sh: /\.sh$/i, zsh: /\.(?:zsh|sh)$/i, fish: /\.fish$/i,
  python: /\.py$/i, python3: /\.py$/i, py: /\.py$/i,
  node: /\.(?:[mc]?js|ts)$/i, ruby: /\.rb$/i, perl: /\.pl$/i, php: /\.php$/i,
  pwsh: /\.ps1$/i, powershell: /\.ps1$/i, source: /\.(?:sh|bash|zsh|fish)$/i,
};

function scriptType(exe: string): RegExp | undefined {
  const name = exe.toLowerCase().replace(/\.exe$/, "").replace(/^python\d+(?:\.\d+)?$/, "python");
  return Object.prototype.hasOwnProperty.call(interpreters, name) ? interpreters[name] : undefined;
}

/** Current-directory history should not leak into another directory's suggestions. */
export function directoryBound(command: string): boolean {
  if (/(?:^|[\s"'=;&|])\.{1,2}[\\/]/.test(command)) return true;
  // Also recognize bare and quoted relative scripts in compound commands, e.g.
  // "env MODE=test python run.py" and 'cd src && bash "build all.sh"'.
  return command.split(/[;&|]+/).some((part) => {
    const words = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const commandIndex = words.findIndex((word) => !/^(?:sudo$|env$|nohup$|\w+=|-)/.test(word));
    if (commandIndex < 0) return false;
    const program = words[commandIndex].replace(/^["']|["']$/g, "");
    const absolute = /^(?:[a-z]:[\\/]|[\\/~$])/i;
    if (!absolute.test(program) && (/[\\/]/.test(program) || /\.(?:sh|bash|zsh|fish|py|[mc]?js|ts|rb|pl|php|ps1|bat|cmd|exe|com)$/i.test(program))) return true;
    const name = program.split(/[\\/]/).pop() ?? "";
    if (!scriptType(name) && name !== ".") return false;
    for (const word of words.slice(commandIndex + 1)) {
      if (/^(?:-m|-c|-e|-Command)$/.test(word)) return false;
      if (!word.startsWith("-")) return !absolute.test(word.replace(/^["']/, ""));
    }
    return false;
  });
}

interface Target {
  head: string;
  token: string;
  quote: string;
  slash: string;
  ext?: RegExp;
  shell: ProtocolType;
}

/** Only an executable position or a script argument can trigger a directory read.
 * Accepting a completion may append characters only, so don't turn "run" into "./run". */
export function directoryTarget(input: string, session: Pick<SessionConfig, "protocol" | "node">): Target | undefined {
  const shell = session.protocol;
  if (!["ssh", "wsl", "gitbash", "cmd", "powershell", "custom"].includes(shell)) return;
  if (session.node && shell !== "ssh") return;
  const windows = shell === "cmd" || shell === "powershell" || shell === "custom";
  const match = /^(?:(?:sudo +)?([a-z0-9][a-z0-9.]*)(?: +-File)? +|& +|\. +)/i.exec(input);
  let head = match?.[0] ?? "";
  let ext: RegExp | undefined;
  if (match?.[1]) {
    const exe = match[1].toLowerCase();
    ext = scriptType(exe);
    if (!ext && exe !== "sudo") return;
  }
  const rest = input.slice(head.length);
  const quote = /^['"]/.exec(rest)?.[0] ?? "";
  if (quote && ((shell === "cmd" && quote === "'") || (windows && shell !== "cmd" && !head))) return;
  head += quote;
  const token = input.slice(head.length);
  let slash = token.startsWith("./") ? "./" : windows && token.startsWith(".\\") ? ".\\" : "";
  if (token === ".") slash = windows ? ".\\" : "./";
  if (!slash && !ext && head !== ". " && shell !== "cmd") return;
  if (token.startsWith("-") || (shell === "cmd" && !token)) return;
  if (/[\\/]/.test(token.slice(slash.length).replace(/\\ /g, "")) || (!quote && /(^|[^\\\x60]) /.test(token))) return;
  return { head, token, quote, slash, ext, shell };
}

export function directoryMatches(target: Target, names: string[]): string[] {
  const { head, token, quote, slash, ext, shell } = target;
  const windows = shell === "cmd" || shell === "powershell" || shell === "custom";
  const out: string[] = [];
  for (const name of names) {
    // No control keys, expansions, shell operators or path separators in a filename.
    if (!/^[\p{L}\p{N}_@+.-][\p{L}\p{N}\p{M}_@+.,' ()-]*$/u.test(name) || name.startsWith(".") || !safeForCompletion(name)) continue;
    if (ext && !ext.test(name)) continue;
    if (!slash && name.startsWith("-")) continue;
    if (quote && name.includes(quote)) continue;
    if (shell === "cmd" && !quote && /[ ()]/.test(name)) continue;
    const escape = windows ? "\x60" : "\\";
    const rendered = quote || shell === "cmd" ? name : name.replace(/[ '(),]/g, (s) => escape + s);
    const word = slash + rendered + quote;
    const prefix = word.slice(0, token.length);
    if (windows ? prefix.toLowerCase() !== token.toLowerCase() : prefix !== token) continue;
    if (word.length > token.length) out.push(head + token + word.slice(token.length));
  }
  return out;
}

/** Per pane, including negative results. One pending read per directory. */
export class DirectoryCache {
  private cache = new Map<string, { until: number; names: string[] }>();

  get(key: string, read: () => Promise<string[]>, refresh: () => void): string[] {
    const cached = this.cache.get(key);
    if (cached && cached.until > Date.now()) return cached.names;
    this.cache.delete(key);
    if (this.cache.size >= 4) this.cache.delete(this.cache.keys().next().value!);
    const entry = { until: Infinity, names: [] as string[] };
    this.cache.set(key, entry);
    void read().catch(() => []).then((names) => {
      if (this.cache.get(key) !== entry) return;
      entry.names = names.slice(0, 256).sort();
      entry.until = Date.now() + (entry.names.length ? 15_000 : 5_000);
      refresh();
    });
    return [];
  }

  clear(): void {
    this.cache.clear();
  }
}
