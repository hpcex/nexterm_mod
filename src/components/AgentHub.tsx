import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentHistoryList } from "./AgentHistoryList";
import { DockHeader } from "./sidebar/DockHeader";
import { useTranslation } from "react-i18next";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { ArrowLeft, ArrowRight, Bot, Columns2, Copy, GitFork, Terminal, X } from "lucide-react";
import { backend } from "../services/backend";
import type { TerminalLeafNode } from "../types/domain";
import { agentDisplayName, type AgentStatus } from "../utils/agentStatus";
import { findOpenPane, historyKey, orderedTasks, taskOrder, resumeCommand, type AgentApp, type Conversation, type HistoryMessage, type HistorySource } from "../utils/agentHistory";
import type {OtherTask} from "../hooks/useAgentTasks";
import { tabTitle } from "../utils/layout";
import { Usage } from "./AgentStatusBar";
import { sourceKey as paneSourceKey } from "../utils/agentHistory";
import { Link2 } from "lucide-react";

const stamp = (ms: number) => new Date(ms).toLocaleString(undefined, {month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"});
function useDelay(value: string) {
  const [v, set] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => set(value.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [value]);
  return v;
}

function Message({message:m}: {message:HistoryMessage}) {
  const {t} = useTranslation();
  const name = m.name || t("hub."+m.role);
  if (m.role === "tool" || m.role === "result" || m.role === "diff") {
    return <details className="hub-tool">
      <summary>{name} <span>{m.text.slice(0, 110).split("\n")[0]}</span></summary>
      <pre>{m.role === "diff" ? m.text.split("\n").map((s,i) =>
        <span key={i} className={s.startsWith("+") ? "is-add" : s.startsWith("-") ? "is-delete" : ""}>{s}{"\n"}</span>) : m.text}</pre>
    </details>;
  }
  return <article className={"hub-msg is-"+m.role}>
    <strong>{name}</strong>{!!m.time && <time>{stamp(m.time)}</time>}
    {/* Saved transcripts are untrusted: never load remote images or activate links. */}
    {m.role === "assistant" ? <Markdown remarkPlugins={[gfm]} skipHtml components={{
      a: ({children}) => <span className="hub-link">{children}</span>, img: ({alt}) => <span>{alt}</span>,
    }}>{m.text}</Markdown> : <div className="hub-plain">{m.text}</div>}
  </article>;
}

type Mode = "resume"|"split"|"fork";
type Props = {
  sources:HistorySource[];
  leaves:TerminalLeafNode[];
  states:Record<string,AgentStatus>;
  initial:string;
  searchFocus?:number;
  tasks:boolean;
  setTasks:(tasks:boolean)=>void;
  visible: boolean;
  activeId?: string;
  request?: {source:HistorySource;status:AgentStatus};
  consume:()=>void;
  peers:OtherTask[];
  link:(paneId:string,item:Conversation)=>void;
  jump:(paneId:string)=>void;
  openProject:(source:HistorySource,dir:string,label:string)=>void;
  launch:(item:Conversation, source:HistorySource, mode:Mode)=>void;
};

function Reader({source, item, active, running, launch, refresh}:{
  source:HistorySource; item:Conversation; active:boolean; running:boolean; launch:(mode:Mode)=>void; refresh:number;
}) {
  const {t} = useTranslation();
  const [query, setQuery] = useState("");
  const q = useDelay(query);
  const [cursors, setCursors] = useState([0]);
  const offset = cursors[cursors.length - 1];
  const [rows, setRows] = useState<HistoryMessage[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const limit = source.target === "local" ? 35 : 12;
  const {app, id} = item;
  const cmd = resumeCommand(item, false);
  useEffect(() => {
    let alive = true;
    let timer:number;
    const read = async (first:boolean) => {
      if (first) setBusy(true);
      try {
        const data = await backend.agentHistory<{messages:HistoryMessage[]; more:boolean}>(source.target,{op:"messages",app,id,q,offset,limit});
        if (!alive) return;
        const el = scroll.current;
        const bottom = !el || el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        setError("");
        setMore(data.more);
        setRows(data.messages);
        if (first || bottom) requestAnimationFrame(() => {
          if (alive && scroll.current) scroll.current.scrollTop = offset || q ? 0 : scroll.current.scrollHeight;
        });
      } catch(e) { if (alive) setError(String(e)); }
      finally { if (alive) setBusy(false); }
      if (alive && running && !offset && !q) timer = window.setTimeout(() => void read(false), source.target === "local" ? 5000 : 16000);
    };
    void read(true);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [app,id,source.target,offset,limit,q,refresh,running]);
  return <section className="hub-reader">
    <header>
      <div className="hub-line">
        <b title={item.title}>{item.title}</b>
        <button className="icon-btn" disabled={!cmd} title={copied ? t("hub.copied") : t("hub.copy")}
          onClick={() => {if (cmd) void backend.writeClipboard(cmd).then(()=>setCopied(true));}}>{copied ? "✓" : <Copy size={14}/>}</button>
      </div>
      <div className="hub-meta" title={id}>{agentDisplayName(app)} · {item.cwd || t("hub.noDir")} {item.branch && " · " + item.branch}</div>
      <Usage item={item}/>
      <div className="hub-line">
        <input type="search" className="text-input" value={query} placeholder={t("hub.filter")} onChange={e=>{setCursors([0]);setQuery(e.target.value);}}/>
        <button className="hub-btn" disabled={busy || !more || !rows.length} onClick={()=>setCursors([...cursors,offset+rows.length])}><ArrowLeft size={13}/>{t("hub.older")}</button>
        <button className="hub-btn" disabled={busy || !offset} onClick={()=>setCursors(cursors.slice(0,-1))}>{t("hub.newer")}<ArrowRight size={13}/></button>
      </div>
    </header>
    <div className="hub-transcript" ref={scroll}>
      {busy ? <p>{t("hub.loading")}</p> : error ? <p className="hub-error">{error}</p> :
        !rows.length ? <p>{t(q ? "hub.empty":"hub.unavailable")}</p> :
        rows.map((m,i)=><Message key={i+"-"+offset+"-"+q} message={m}/>)}
    </div>
    <footer className="hub-line">
      <span className="hub-meta" title={id}>{id}</span>
      {resumeCommand(item,true) && <button className="hub-btn" onClick={()=>launch("fork")}><GitFork size={14}/>{t("hub.fork")}</button>}
      {!active && <button className="hub-btn" disabled={!cmd} onClick={()=>launch("split")}><Columns2 size={14}/>{t("hub.split")}</button>}
      <button className="hub-btn primary" disabled={!active && !cmd} onClick={()=>launch("resume")}><Terminal size={14}/>{t(active?"hub.jump":"hub.resume")}</button>
    </footer>
  </section>;
}

export default function AgentHub({sources, searchFocus, leaves, states, initial, tasks, setTasks, visible, activeId, request, consume, peers, launch, openProject, jump, link}:Props) {
  const {t} = useTranslation();
  const [reset,setReset] = useState(0);
  const [detail,setDetail] = useState<{item: Conversation;source:HistorySource}>();
  const [lookupError,setLookupError] = useState("");
  const [looking,setLooking] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const selection = detail && historyKey(detail.source,detail.item);
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(Date.now);
  const list = [...orderedTasks(leaves,states).map(({leaf,status})=>({paneId:leaf.paneId,title:tabTitle(leaf),status})),...peers]
    .sort((a,b)=>taskOrder(a.status,b.status));
  useEffect(()=>{if (searchFocus) setDetail(undefined);},[searchFocus]);
  useEffect(()=>{
    if (!visible) { setDetail(undefined); setLooking(false); setLookupError(""); }
  },[visible]);
  useEffect(() => {
    if (!tasks || !visible) return;
    setNow(Date.now());
    const id = window.setInterval(()=>setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  },[tasks,visible]);
  useEffect(() => {
    if (!detail) return;
    const prior = document.activeElement;
    dialog.current?.focus();
    return () => { if (prior instanceof HTMLElement && prior.isConnected) prior.focus({preventScroll:true}); };
  }, [detail]);
  useEffect(()=>{
    if(!visible || !request) return;
    const {source:targetSource,status} = request;
    setLookupError("");
    if (!status.sessionId) { setLooking(false); setTasks(false); setReset(n=>n+1); consume(); return; }
    let alive = true;
    setLooking(true);
    void backend.agentHistory<{sessions:Conversation[]}>(targetSource.target,{op:"list",app:status.app as AgentApp,id:status.sessionId,limit:1})
      .then(data=>{
        if (!alive) return;
        const item=data.sessions.find(s=>s.app===status.app && s.id===status.sessionId);
        if (item) setDetail({item,source:targetSource});
        else setLookupError(t("hub.notFound"));
      }).catch(e=>{ if(alive) setLookupError(String(e)); })
      .finally(()=>{ if(alive) {setLooking(false);consume();} });
    return ()=>{alive=false;};
  },[request,t,visible]);
  const bound = detail && sources.find(s=>s.key===detail.source.key);
  const liveStatus = (item:Conversation,source:HistorySource) => {
    const pane=findOpenPane(leaves,states,source,item);
    return pane ? states[pane.paneId] : peers.find(p=>p.key===source.key &&
      p.status.app===item.app && p.status.sessionId===item.id)?.status;
  };
  const current = leaves.find(l=>l.paneId===activeId);
  const canLink = current && bound && detail && current.status==="connected" &&
    paneSourceKey(current.session)===bound.key && states[current.paneId]?.app===detail.item.app &&
    !states[current.paneId].sessionId && !detail.item.parentId;
  const live = detail && bound && liveStatus(detail.item,bound);
  return <aside className="side-panel agent-hub hub-dock" aria-label={t("hub.title")}>
      <DockHeader/>
      <div className="hub-tabs">
        <button aria-pressed={tasks} onClick={()=>setTasks(true)}>{t("hub.tasks")} · {list.length}</button>
        <button aria-pressed={!tasks} onClick={()=>setTasks(false)}>{t("hub.chats")}</button>
      </div>
      {looking && <div className="side-panel-empty">{t("hub.loading")}</div>}
      {lookupError && <button className="hub-error" onClick={()=>setLookupError("")}>{lookupError} ×</button>}
      {visible && tasks && <div className="hub-tasks">
        {!list.length && <p>{t("hub.emptyTasks")}</p>}
        {list.map(({paneId,title,status:s})=><button key={paneId} aria-current={paneId===activeId} onClick={()=>jump(paneId)} title={[s.title,title,s.cwd].filter(Boolean).join("\n")}>
          <span className={"hub-state is-"+s.state}>{t("agent.state."+s.state)}{s.kind && " · "+t("agent.kind."+s.kind,s.kind)}</span>
          <b>{agentDisplayName(s.app)}</b><span className="hub-task-name">{s.title || title}</span>
          <span className="hub-task-cwd">{s.cwd || t("hub.unknownDir")}</span>
          <span className="hub-task-host">{s.title ? title : t("hub.untitled")}</span>
          <small>{t("hub.ago",{seconds:Math.max(0,Math.floor((now-s.since)/1000))})}</small><ArrowRight size={15}/>
        </button>)}
      </div>}
      <AgentHistoryList key={reset} sources={sources} initial={initial} enabled={visible && !tasks} activeId={activeId}
        activeStatus={activeId ? states[activeId] : undefined} activeDir={current?.session.workingDir}
        focus={searchFocus} selection={selection} open={(item,source)=>setDetail({item,source})}
        launch={launch} openProject={openProject} isLive={(item,source)=>!!liveStatus(item,source)}
        refresh={refresh} reload={()=>setRefresh(n=>n+1)}/>
      {visible && detail && createPortal(<div className="modal-backdrop hub-backdrop"
        onMouseDown={e=>{if(e.target===e.currentTarget)setDetail(undefined);}}
        onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();setDetail(undefined);}}}>
        <div ref={dialog} className="modal-panel agent-hub hub-detail" tabIndex={-1} role="dialog" aria-modal="true" aria-label={detail.item.title}>
          <div className="hub-top"><Bot size={17}/><strong>{detail.source.label}</strong>
            {canLink && current && !live && <button className="hub-btn" onClick={()=>{link(current.paneId,detail.item);setDetail(undefined);}}><Link2 size={13}/>{t("hub.linkPane")}</button>}
            <button className="icon-btn" title={t("hub.close")} onClick={()=>setDetail(undefined)}><X size={16}/></button>
          </div>
          {bound ? <Reader key={selection} source={bound} item={detail.item} active={!!live} running={live?.state==="working"}
            launch={mode=>{ launch(detail.item,bound,mode); setDetail(undefined); }} refresh={refresh}/> :
            <div className="side-panel-empty">{t("hub.offline")}</div>}
        </div>
      </div>,document.body)}
  </aside>;
}
