import {useEffect, useMemo, useRef, useState, useSyncExternalStore} from "react";
import {useTranslation} from "react-i18next";
import {Archive, ArchiveRestore, ArrowUpRight, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, Columns2, Copy, Folder, FolderGit2, MoreHorizontal, Pin, PinOff, Play, RefreshCw, Search, SquareTerminal, Star, X} from "lucide-react";
import {useHistoryIndex} from "../hooks/useHistoryIndex";
import {backend, isTauriRuntime} from "../services/backend";
import {agentDisplayName, type AgentStatus} from "../utils/agentStatus";
import {resumeCommand, validHistoryDir, type AgentApp, type Conversation, type HistorySource} from "../utils/agentHistory";
import {PROJECT_PAGE} from "../utils/agentProjects";
import {paneCwd} from "../utils/paneCwd";
import {
  activeProject, bucketFor, groupProjects, includeProjectMatches, leafName, mergeProjects,
  projectCategories, projectDirectory, projectEntries, projectSections, splitBy, threads,
  type Marks, type Preferences, type Project, type Thread, type View,
} from "../utils/agentBrowse";

type Props = {
  sources: HistorySource[];
  initial: string;
  enabled: boolean;
  activeId?: string;
  activeStatus?: AgentStatus;
  activeDir?: string;
  focus?: number;
  open: (item:Conversation,source:HistorySource)=>void;
  launch: (item:Conversation,source:HistorySource,mode:"resume"|"split")=>void;
  openProject: (source:HistorySource,dir:string,label:string)=>void;
  isLive: (item:Conversation,source:HistorySource)=>boolean;
  selection?: string;
  refresh: number;
  reload: ()=>void;
};
const views: View[]=["recent","projects","stars","archive"];
const agents: AgentApp[]=["codex","claude","agy","opencode"];
const anyHost = "*";
const shortSource = (source:HistorySource)=>source.leaf?.session.label || source.label;
const displayTime = (ms:number)=>new Date(ms).toLocaleString(undefined,
  bucketFor(ms,new Date())==="today" ? {hour:"2-digit",minute:"2-digit"} : {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});

function useSaved<T extends object>(key:string) {
  const read=():T=>{
    try {
      const value=JSON.parse(localStorage.getItem(key) || "{}");
      if (value && typeof value==="object" && !Array.isArray(value)) return value;
    } catch { /* Fresh settings if the store is unavailable. */ }
    return {} as T;
  };
  const [value,setValue]=useState<T>(read);
  useEffect(()=>{
    const update=(event:StorageEvent)=>{if (event.key===key || event.key===null) setValue(read());};
    window.addEventListener("storage",update);
    return ()=>window.removeEventListener("storage",update);
  },[key]);
  const save=(update:(latest:T)=>T)=>{
    const next=update(read());
    localStorage.setItem(key,JSON.stringify(next));
    setValue(next);
  };
  return [value,save] as const;
}

type RowsProps = {
  rows:Thread[];
  render:(item:Conversation,row:Thread)=>React.ReactNode;
  pages?:Map<string,number>;
  id?:string;
};

function HistoryRows({rows,render,pages,id=""}:RowsProps) {
  const {t}=useTranslation();
  const [limit,setLimit]=useState(()=>pages?.get(id) ?? PROJECT_PAGE);
  const [retry,setRetry]=useState(0);
  const [state,setState]=useState<{page:Thread[]; failed:boolean}>();
  const [expanded,setExpanded]=useState("");
  const page=useMemo(()=>rows.slice(0,limit),[rows,limit]);
  useEffect(()=>{
    let alive=true;
    const groups=splitBy(page,row=>row.history);
    void Promise.allSettled([...groups].map(([history,items])=>history.load(items,()=>alive))).then(results=>{
      if (alive) setState({page,failed:results.some(r=>r.status==="rejected")});
    });
    return ()=>{alive=false;};
  },[page,retry]);
  const ready=state?.page===page;
  const loaded=page.filter(row=>row.history.cached(row));
  return <>
    {loaded.map(row=><div key={row.uid}>
      {render(row.history.cached(row)!,row)}
      {!!row.previous.length && <>
        <button className="hub-segments" aria-expanded={expanded===row.uid}
          onClick={()=>setExpanded(expanded===row.uid ? "" : row.uid)}>
          <ChevronRight size={12}/>{t("hub.segments",{count:row.previous.length})}
        </button>
        {expanded===row.uid && <div className="hub-children">
          <HistoryRows rows={row.previous.map(entry=>({...entry,previous:[]}))} render={render}/>
        </div>}
      </>}
    </div>)}
    {!ready && loaded.length<page.length && <p>{t("hub.loading")}</p>}
    {ready && (state.failed ?
      <button className="hub-btn hub-more" onClick={()=>{setState(undefined);setRetry(n=>n+1);}}>{t("hub.pageFailed")} · {t("hub.retry")}</button>
      : loaded.length<page.length && <p>{t("hub.changed")}</p>)}
    {ready && limit<rows.length && <button className="hub-btn hub-more" onClick={()=>{
      pages?.set(id,limit+PROJECT_PAGE);
      setLimit(limit+PROJECT_PAGE);
    }}>
      {t("hub.more")} · {page.length}/{rows.length}
    </button>}
  </>;
}

function ProjectEditor({project,projects,prefs,save,close}:{
  project:Project; projects:Project[]; prefs:Preferences;
  save:(fn:(current:Preferences)=>Preferences)=>void; close:()=>void;
}) {
  const {t}=useTranslation();
  const key=project.key;
  const [alias,setAlias]=useState(prefs[key]?.alias || "");
  const [target,setTarget]=useState("");
  const merged=Object.values(prefs).some(pref=>pref.into===key);
  const candidates=projects.filter(p=>p.key!==key && p.source.key===project.source.key);
  return <form className="hub-editor" onKeyDown={e=>{if (e.key==="Escape") close();}} onSubmit={e=>{
    e.preventDefault();
    save(current=>{
      const next={...current,[key]:{...current[key],alias:alias.trim() || undefined}};
      return target ? mergeProjects(next,key,target) : next;
    });
    close();
  }}>
    {[...project.paths].map(path=><small key={path} dir="auto">{path}</small>)}
    <input autoFocus maxLength={60} className="text-input" placeholder={t("hub.alias")} aria-label={t("hub.alias")}
      value={alias} onChange={e=>setAlias(e.target.value)}/>
    {!!candidates.length && <select className="text-input" value={target} aria-label={t("hub.merge")} onChange={e=>setTarget(e.target.value)}>
      <option value="">{t("hub.merge")}</option>
      {candidates.map(p=><option key={p.key} value={p.key}>{p.label}</option>)}
    </select>}
    <div className="hub-line">
      {merged && <button type="button" onClick={()=>{save(current=>mergeProjects(current,key));close();}}>{t("hub.unmerge")}</button>}
      <button type="button" onClick={close}>{t("hub.cancel")}</button>
      <button type="submit" className="hub-btn primary">{t(target?"hub.confirmMerge":"hub.save")}</button>
    </div>
  </form>;
}

export function AgentHistoryList({sources,initial,enabled,activeId,activeStatus,activeDir,focus,open,launch,openProject,isLive,selection,refresh,reload}:Props) {
  const {t}=useTranslation();
  const [sourceKey,setSource]=useState(initial);
  const allHosts=sourceKey===anyHost;
  const [view,setView]=useState<View>("recent");
  const [query,setQuery]=useState("");
  const [q,setQ]=useState("");
  const [full,setFull]=useState(false);
  const [app,setApp]=useState("");
  const [scope,setScope]=useState("");
  const [edit,setEdit]=useState("");
  const [copied,setCopied]=useState("");
  useEffect(()=>{
    if (!copied) return;
    const timer=window.setTimeout(()=>setCopied(""),1500);
    return ()=>window.clearTimeout(timer);
  },[copied]);
  const [toggles,setToggles]=useState<Record<string,boolean>>({});
  const [all,setAll]=useState<boolean>();
  const [prefs,savePrefs]=useSaved<Preferences>("nexterm.agent.projects.v1");
  const [marks,saveMarks]=useSaved<Marks>("nexterm.agent.marks.v1");
  const search=useRef<HTMLInputElement>(null);
  const cwd=useSyncExternalStore(paneCwd.subscribe,()=>activeId ? paneCwd.get(activeId) : undefined);
  const selected=enabled ? sources.filter(s=>allHosts || s.key===sourceKey) : [];
  const {batches,errors,busy,key}=useHistoryIndex(selected,q,!!q && full,refresh);
  useEffect(()=>{
    const id=window.setTimeout(()=>setQ(query.trim()),300);
    return ()=>window.clearTimeout(id);
  },[query]);
  useEffect(()=>{
    if (!focus) return;
    setView("recent"); setScope(""); setApp("");
    search.current?.focus(); search.current?.select();
  },[focus]);
  const reset=()=>{setToggles({});setAll(undefined);setEdit("");};
  useEffect(reset,[sourceKey,q,scope,view,app]);
  const entries=useMemo(()=>projectEntries(batches,prefs,t("hub.unknownDir")),[batches,prefs,t]);
  const sourceIdentity=JSON.stringify(selected.map(s=>[s.key,s.target]));
  const [catalog,setCatalog]=useState<{sourceIdentity:string;batches:typeof batches}>();
  useEffect(()=>{
    if (!q && enabled && batches.length) setCatalog({sourceIdentity,batches});
  },[sourceIdentity,q,batches,enabled]);
  const catalogRows=useMemo(()=>q && catalog?.sourceIdentity===sourceIdentity ?
    projectEntries(catalog.batches,prefs,t("hub.unknownDir")) : entries,[q,catalog,sourceIdentity,prefs,entries,t]);
  const matches=useMemo(()=>includeProjectMatches(entries,catalogRows,q),[entries,catalogRows,q]);
  const pages=useMemo(()=>new Map<string,number>(),[key,scope,view,app]);
  const projects=useMemo(()=>groupProjects(threads(catalogRows)),[catalogRows]);
  const current=useMemo(()=>activeProject(catalogRows,initial,activeStatus?.cwd || cwd || activeDir || "",activeStatus),
    [initial,activeStatus,cwd,activeDir,catalogRows]);
  const filter=scope==="current" ? current : scope;
  const filtered=useMemo(()=>{
    const pool=matches.filter(row=>(!app || row.app===app) && (!scope || filter===row.project) &&
      (!!marks[row.uid]?.archive===(view==="archive")) && (view!=="stars" || marks[row.uid]?.star));
    return threads(pool);
  },[matches,app,scope,filter,marks,view]);
  const [day,setDay]=useState(()=>new Date());
  useEffect(()=>{
    const next=new Date(day.getFullYear(),day.getMonth(),day.getDate()+1);
    const id=window.setTimeout(()=>setDay(new Date()),Math.max(0,next.getTime()-Date.now()+50));
    return ()=>window.clearTimeout(id);
  },[day]);
  const dates=useMemo(()=>splitBy(filtered,row=>bucketFor(row.updated,day)),[filtered,day]);
  const sections=useMemo(()=>view==="projects" ? projectSections(filtered,prefs,current,day) : undefined,
    [view,filtered,day,prefs,current]);
  const isOpen=(id:string,defaultOpen=false)=>toggles[id] ?? all ?? (!!q || defaultOpen);
  const projectOpen=(project:Project)=>isOpen(project.key,project.key===current || filtered.length===project.entries.length);
  const categoryOpen=(id:string,list:Project[])=>isOpen(id,id!=="inactive" || sections?.size===1 || list.some(p=>p.key===current));
  const dateOpen=(id:string)=>isOpen(id,id!=="past" || dates.size===1);
  // The toolbar acts on visible rows, including after a manual toggle.
  const anyExpanded=sections
    ? [...sections].some(([id,list])=>categoryOpen(id,list) && list.some(projectOpen))
    : [...dates.keys()].some(dateOpen);
  const toggleTitle=t(anyExpanded?"hub.collapse":"hub.expand");
  const toggle=(id:string,expanded:boolean)=>setToggles(prev=>({...prev,[id]:!expanded}));
  const setExpanded=(value:boolean)=>{
    setAll(value);
    setToggles(view==="projects" && !value ? {pinned:true,activeProjects:true} : {});
  };
  const mark=(row:Thread,field:"archive"|"star")=>saveMarks(current=>{
    const next={...current};
    const value=!current[row.uid]?.[field];
    for (const entry of [row,...(field==="archive" ? row.previous : [])]) {
      const uid=entry.uid;
      next[uid]={...next[uid],[field]:value};
      if (!next[uid].archive && !next[uid].star) delete next[uid];
    }
    return next;
  });

  function renderEntry(item:Conversation,row:Thread) {
    const m=marks[row.uid];
    const source=sources.find(s=>s.key===row.source.key);
    const live=!!source && isLive(item,source);
    const canResume=!!source && !!resumeCommand(item,false) && (!item.cwd || validHistoryDir(source,item.cwd));
    const action=t(live?"hub.jump":"hub.resume");
    const tree=row.worktree && leafName(row.worktree);
    const project=view==="projects" ? (row.base!==row.project ? leafName(row.path) : "") : row.label;
    const sub=[agentDisplayName(item.app),allHosts && shortSource(row.source),project,tree || item.branch].filter(Boolean).join(" · ");
    const stamp=displayTime(item.updated);
    return <div className={"hub-row"+(selection===row.uid?" chosen":"")}>
      <button className="hub-entry" title={[item.title,row.source.label,item.cwd,item.branch,stamp].filter(Boolean).join("\n")}
        onClick={()=>open(item,row.source)}>
        <b>{item.title || item.id}</b>
        <small><span>{sub}</span><time>{stamp}</time></small>
      </button>
      <div className="hub-row-actions">
        <button className="icon-btn hub-resume" aria-label={action} title={live || canResume ? action : t("hub.invalid")}
          disabled={!live && !canResume} onClick={()=>source && launch(item,source,"resume")}>
          {live ? <ArrowUpRight size={15}/> : <Play size={13}/>}
        </button>
        <button className={"icon-btn"+(m?.star?" starred":"")} title={t(m?.star?"hub.unstar":"hub.star")}
          onClick={()=>mark(row,"star")}><Star size={13}/></button>
        {!live && <button className="icon-btn" aria-label={t("hub.split")} title={t(canResume?"hub.split":"hub.invalid")}
          disabled={!canResume} onClick={()=>source && launch(item,source,"split")}><Columns2 size={13}/></button>}
        <button className="icon-btn" title={t(m?.archive?"hub.archived":"hub.putAway")}
          onClick={()=>mark(row,"archive")}>{m?.archive?<ArchiveRestore size={13}/>:<Archive size={13}/>}</button>
      </div>
    </div>;
  }

  function renderProject(project:Project) {
    const id=project.key;
    const expanded=projectOpen(project);
    const dir=projectDirectory(project);
    const source=sources.find(s=>s.key===project.source.key);
    const available=source && validHistoryDir(source,dir);
    const pinned=!!prefs[id]?.pinned;
    const Icon=project.isRepo ? FolderGit2 : Folder;
    return <div key={id} className="hub-branch">
      <div className="hub-project">
        <button type="button" className="hub-group" title={[project.source.label,...project.paths].join("\n")}
          aria-expanded={expanded} onClick={()=>toggle(id,expanded)}>
          <ChevronRight size={13}/><Icon size={14}/>
          <span>{project.label}{allHosts && " · "+shortSource(project.source)}</span>
          {current===id && <i className="hub-current" title={t("hub.current")}/>}
          <small>{project.entries.length}</small>
        </button>
        <button className="icon-btn hub-open-project" aria-label={t("hub.openProject")}
          title={available ? t("hub.openProject")+"\n"+dir : t("hub.invalidDir")} disabled={!available}
          onClick={()=>source && openProject(source,dir,project.label)}><SquareTerminal size={15}/></button>
        <button className="icon-btn" aria-label={t("hub.copyDir")}
          title={available ? t(copied===dir?"hub.copied":"hub.copyDir")+"\n"+dir : t("hub.invalidDir")} disabled={!available}
          onClick={()=>void backend.writeClipboard(dir).then(()=>setCopied(dir))}>
          {copied===dir ? <Check size={14}/> : <Copy size={13}/>}
        </button>
        <button className="icon-btn" title={t(pinned?"hub.unpin":"hub.pin")} aria-pressed={pinned}
          onClick={()=>savePrefs(latest=>({...latest,[id]:{...latest[id],pinned:!pinned}}))}>
          {pinned ? <PinOff size={13}/> : <Pin size={13}/>}
        </button>
        <button className="icon-btn" title={t("hub.organize")} aria-expanded={edit===id}
          onClick={()=>setEdit(edit===id?"":id)}><MoreHorizontal size={15}/></button>
      </div>
      {edit===id && <ProjectEditor project={project} projects={projects} prefs={prefs}
        save={fn=>{savePrefs(fn);setScope("");}} close={()=>setEdit("")}/>}
      {expanded && <div className="hub-children">
        <HistoryRows rows={project.entries} render={renderEntry} pages={pages} id={id}/>
      </div>}
    </div>;
  }

  function section(id:string,count:number,expanded:boolean,children:React.ReactNode) {
    return <section key={id}>
      <button className="hub-section" aria-expanded={expanded} onClick={()=>toggle(id,expanded)}>
        <ChevronRight size={13}/>{t("hub."+id)}<small>{count}</small>
      </button>
      {expanded && children}
    </section>;
  }

  if (!enabled) return null;
  return <div className="hub-body">
    <aside>
      <header>
        <div className="hub-line">
          <select className="text-input" aria-label={t("hub.source")} value={sourceKey} title={selected[0]?.leaf && !allHosts ? t("hub.remote") : undefined}
            onChange={e=>{setSource(e.target.value);setScope("");}}>
            {!selected.length && <option value={sourceKey} disabled>{t("hub.offline")}</option>}
            {sources.map(s=><option key={s.key} value={s.key}>{s.label}</option>)}
            {(sources.length>1 || allHosts) && <option value={anyHost}>{t("hub.anyHost")}</option>}
          </select>
          <button className="icon-btn" title={t("hub.refresh")} onClick={reload}><RefreshCw size={14} className={busy?"hub-spin":""}/></button>
        </div>
        <div className="hub-line hub-search">
          <Search size={14}/>
          <input ref={search} type="search" value={query} className="text-input" placeholder={t("hub.search")} aria-label={t("hub.search")}
            onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{
              if (e.key==="Escape") setQuery("");
              if (e.key==="Enter" && !e.nativeEvent.isComposing && q===query.trim()) {
                const first=filtered[0], item=first?.history.cached(first);
                if (item) open(item,first.source);
              }
            }}/>
          <button className="icon-btn" title={toggleTitle} aria-label={toggleTitle}
            disabled={!filtered.length} onClick={()=>setExpanded(!anyExpanded)}>
            {anyExpanded ? <ChevronsDownUp size={15}/> : <ChevronsUpDown size={15}/>}
          </button>
        </div>
        <div className="hub-line hub-filters">
          {views.map(k=><button key={k} className={view===k?"selected":""} aria-pressed={view===k}
            aria-label={t("hub."+k)} title={t("hub."+k)} onClick={()=>setView(k)}>
            {t("hub."+k)}
          </button>)}
        </div>
        <div className="hub-line hub-scopes">
          <select className="text-input" aria-label={t("hub.scope")} value={scope}
            onChange={e=>setScope(e.target.value)}>
            <option value="">{t("hub.allProjects")}</option>
            <option value="current" disabled={!current}>{t("hub.current")}</option>
            {scope && scope!=="current" && !projects.some(p=>p.key===scope) && <option value={scope}>{t("hub.missingProject")}</option>}
            {projects.map(p=><option key={p.key} value={p.key}>{p.label}{allHosts && " · "+shortSource(p.source)}</option>)}
          </select>
          <select className="text-input" aria-label={t("hub.agentFilter")} value={app} onChange={e=>setApp(e.target.value)}>
            <option value="">{t("hub.agentFilter")}</option>
            {agents.map(id=><option key={id} value={id}>{agentDisplayName(id)}</option>)}
          </select>
          {(scope || app) && <button className="icon-btn" title={t("hub.reset")} onClick={()=>{setScope("");setApp("");}}><X size={13}/></button>}
        </div>
        {(query || full) && <label title={t("hub.hint")}><input type="checkbox" checked={full} onChange={e=>setFull(e.target.checked)}/>{t("hub.full")}</label>}
      </header>
      <div className="hub-list" key={JSON.stringify([key,view,scope,app])}>
        {!isTauriRuntime() ? <p>{t("hub.browser")}</p> : !selected.length ? <p>{t("hub.offline")}</p> : <>
          {errors.map((error,i)=><button className="hub-error hub-load-error" key={i} onClick={reload}>{error} · {t("hub.retry")}</button>)}
          {sections ? projectCategories.map(category=>{
            const list=sections.get(category);
            if (!list) return null;
            return section(category,list.length,categoryOpen(category,list),list.map(renderProject));
          }) : [...dates].map(([date,rows])=>section(date,rows.length,dateOpen(date),
            <HistoryRows rows={rows} render={renderEntry} pages={pages} id={date}/>))}
          {busy && <p>{t("hub.loading")}</p>}
          {!busy && !errors.length && !filtered.length && <p>{t(scope==="current" && !current?"hub.missingProject":"hub.empty")}</p>}
        </>}
      </div>
    </aside>
  </div>;
}
