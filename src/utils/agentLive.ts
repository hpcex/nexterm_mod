import type {AgentApp, Conversation, HistoryRequest, HistorySource} from "./agentHistory";
import type {AgentStatus} from "./agentStatus";

export type LiveQuery = {
  target:string; app:AgentApp; id?:string; shellPid?:number; title?:string; cwd?:string;
};
export type LiveRecord = {key:string; item?:Conversation; error?:string};

export function liveQuery(paneId:string, status:AgentStatus, source?:HistorySource, cwd?:string): LiveQuery | undefined {
  if (!source || !["codex","claude","agy","opencode"].includes(status.app)) return;
  // History groups SSH panes by host. Foreground process lookup belongs to
  // the individual pane and must use that pane's own connection.
  const target = source.target.startsWith("pane:") ? "pane:"+paneId : source.target;
  const app = status.app as AgentApp;
  const id = status.sessionId || (app==="codex" ? status.footer?.thread : undefined);
  if (id) return {target,app,id};
  if (app!=="codex") return;
  const shellPid = target.startsWith("pane:") ? status.shellPid : undefined;
  const path=status.footer?.cwd;
  const dir = path?.startsWith("~") ? cwd : path || cwd;
  const title = status.footer?.title;
  const match = title && dir && !/[.…]{2,}$|…$/.test(title) && title.length<=240 && /^(?:\/|[a-z]:[\\/])/i.test(dir);
  if (!shellPid && !match) return;
  return {target,app,shellPid,...(match ? {title,cwd:dir} : {})};
}

type Page = {sessions:Conversation[]; total:number};
type Read = (target:string,req:HistoryRequest)=>Promise<Page>;

export async function readLive(q:LiveQuery, read:Read, prior?:Conversation) {
  const {app,id,shellPid,target,title,cwd}=q;
  if (id) {
    const data=await read(target,{op:"list",app,id,limit:1});
    return data.sessions.find(x=>x.app===app && x.id===id);
  }
  if (shellPid) {
    const data=await read(target,{op:"list",app,shellPid,limit:1});
    if (data.total===1 && data.sessions[0]?.app===app) return data.sessions[0];
  }
  if (!title || !cwd) return;
  // A name alone is weak evidence. Insist on a unique complete match, with
  // the same path and no hidden pages or subagent records.
  const matches=(x:Conversation)=>x.app===app && !x.parentId && x.title===title && x.cwd===cwd;
  if (prior && matches(prior)) {
    const data=await read(target,{op:"list",app,id:prior.id,limit:1});
    return data.sessions.find(x=>x.id===prior.id && matches(x));
  }
  const page=await read(target,{op:"list",app,q:title,limit:20});
  if (page.total!==page.sessions.length) return;
  const exact=page.sessions.filter(matches);
  return exact.length===1 ? exact[0] : undefined;
}

export function liveStatus(status:AgentStatus, item?:Conversation, cwd?:string):AgentStatus {
  const title = item && item.title!==item.id ? item.title : status.footer?.title;
  return {...status,sessionId:status.sessionId || item?.id, title,
    cwd:item?.cwd || (status.footer?.cwd?.startsWith("~") ? cwd : status.footer?.cwd) || cwd || status.footer?.cwd};
}
