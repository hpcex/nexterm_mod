import type { AgentStatus } from "./agentStatus";
import type { Conversation } from "./agentHistory";

export type FooterUsage = {
  model?: string; effort?: string; percent?: number; window?: number; used?: number;
  cwd?: string; title?: string; thread?: string;
};

function tokens(value:string) {
  const n = parseFloat(value.replaceAll(",", ""));
  return Math.round(n * (/m$/i.test(value) ? 1_000_000 : /k$/i.test(value) ? 1000 : 1));
}

const threadId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const pathField = /^(?:~(?:\/|$)|\/|[A-Za-z]:[\\/])/;

/** Match CLI footer rows, never arbitrary model names in scrollback. */
export function readAgentFooter(lines:string[], app:string): FooterUsage {
  const footer = lines.slice(-6).map(line=>line.trim());
  const result:FooterUsage = {};
  for (const line of footer) {
    const model = line.match(/^(?:[│┃╰─·•\s]+)?((?:gpt-\d|o[134](?:-|$)|claude-|gemini-)[\w.-]*|(?:Opus|Sonnet|Haiku)\s+\d+(?:\.\d+)?)(?:\s+\(?(minimal|low|medium|high|xhigh|max|auto)\)?)?(?=\s*(?:[·•│|]|$))/i);
    if (model && /[·•│|]|context|high|medium|low/i.test(line)) {
      result.model = model[1];
      if (model[2]) result.effort = model[2];
    }
    if (app==="codex" && model) {
      const fields = line.split(/\s+[·•│|]\s+/).slice(1);
      const id = fields.find(v=>threadId.test(v));
      if (id) result.thread=id;
      // Default Codex footer is model · path · thread name. Never treat an
      // arbitrary UUID elsewhere in the transcript as the active thread.
      if (pathField.test(fields[0] || "")) {
        result.cwd=fields[0];
        const title = fields[1];
        if (title && !threadId.test(title) && !/context|%| window$| tokens|^[0-9.]+[km]?\s/i.test(title)) result.title=title;
      }
    }
    const left = line.match(/\b(\d{1,3})%\s*(?:context\s+left|上下文剩余)/i)
      ?? line.match(/\bcontext\s+(\d{1,3})%\s+(?:left|remaining)/i);
    const used = line.match(/\b(\d{1,3})%\s*(?:context\s+used|of context used)/i)
      ?? line.match(/(?:context(?:\s+(?:usage|used))?|上下文(?:占用)?)[:：\s]+(\d{1,3})%/i);
    if (left && +left[1] <= 100) result.percent = 100 - Number(left[1]);
    else if (used && +used[1] <= 100) result.percent = Number(used[1]);
    else if (app === "claude") {
      const rate = line.match(/context window.*?(\d{1,3})% (left|remaining)/i);
      if (rate && +rate[1]<=100) result.percent = 100-Number(rate[1]);
    }
    const size = line.match(/\b([\d,.]+[km]?)\s+window\b/i);
    if (size && tokens(size[1])>0) result.window=tokens(size[1]);
  }
  // /status renders the context card above the normal footer.
  for (const line of lines.slice(-24)) {
    const pair = line.match(/^\s*[│┃]?\s*(?:Context window|上下文窗口)\s*[:：]?.*?\(([\d,.]+[km]?)\s+used\s*\/\s*([\d,.]+[km]?)\)/i)
      ?? line.match(/^\s*[│┃]?\s*(?:Context(?: window)?|上下文(?:窗口)?)\s*[:：]\s*([\d,.]+[km]?)\s*\/\s*([\d,.]+[km]?)/i);
    if (pair && tokens(pair[2])>0) {
      result.used=tokens(pair[1]);
      result.window=tokens(pair[2]);
    }
  }
  return result;
}

/** A second status-only hook can arrive after the session-aware one. Keep the
 * identity and time for that state, but never carry metadata across CLI changes. */
export function mergeAgentStatus(prev:AgentStatus | undefined, next:AgentStatus):AgentStatus {
  if (!prev || prev.app !== next.app) return next;
  if (next.sessionId && prev.sessionId !== next.sessionId) return {...next,shellPid:next.shellPid ?? prev.shellPid};
  const status = {
    ...next, sessionId:next.sessionId || prev.sessionId,
    shellPid:next.shellPid ?? prev.shellPid,
    manual:next.source==="hook" && next.sessionId && !next.manual ? undefined : prev.manual,
    footer:next.footer ?? prev.footer,
    since:prev.state===next.state && prev.kind===next.kind ? prev.since : next.since,
  };
  return status.state===prev.state && status.kind===prev.kind && status.source===prev.source &&
    status.shellPid===prev.shellPid && status.manual===prev.manual && status.footer===prev.footer ? prev : status;
}

export function withFooter(prev:AgentStatus, lines:string[]):AgentStatus {
  const read = readAgentFooter(lines,prev.app);
  if (!Object.keys(read).length) return prev;
  const changed = (read.model && read.model !== prev.footer?.model) ||
    (read.thread && read.thread !== prev.footer?.thread) || (read.title && read.title !== prev.footer?.title);
  const footer = changed ? read : {...prev.footer,...read};
  if (prev.footer && (Object.keys(footer) as (keyof FooterUsage)[]).every(k=>footer[k]===prev.footer?.[k])) return prev;
  return {...prev,footer};
}

export function hasUsage(item?:Partial<Conversation>) {
  return !!item && (item.used!=null || item.input!=null || item.output!=null || !!item.quota || item.speed!=null);
}
