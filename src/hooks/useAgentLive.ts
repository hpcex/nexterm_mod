import {useEffect, useRef, useState} from "react";
import {backend, isTauriRuntime} from "../services/backend";
import {sourceKey, type HistorySource, type Conversation} from "../utils/agentHistory";
import type {AgentStatus} from "../utils/agentStatus";
import type {TerminalLeafNode} from "../types/domain";
import {paneCwd} from "../utils/paneCwd";
import {liveQuery, liveStatus, readLive, type LiveRecord, type LiveQuery} from "../utils/agentLive";

type Job = {key:string; cancel:()=>void; refresh:()=>void};

/** One metadata read per pane shared by the task list, current footer and
 * cross-window task summary. Never fetch transcript bodies here. */
export function useAgentLive(leaves:TerminalLeafNode[], sources:HistorySource[], states:Record<string,AgentStatus>,
  activeId:string|undefined, locked:boolean) {
  const jobs = useRef(new Map<string,Job>());
  const [records, setRecords] = useState<Record<string,LiveRecord>>({});
  const [,setCwdRevision] = useState(0);
  useEffect(()=>paneCwd.subscribe(id=>{if(states[id]) setCwdRevision(n=>n+1);}),[states]);
  const tasks:Record<string,AgentStatus> = {};
  const queries=new Map<string,{key:string;query:LiveQuery;interval:number}>();
  let active:LiveRecord|undefined;
  for (const leaf of leaves) {
    const id=leaf.paneId;
    const status=states[id];
    if (!status || locked) continue;
    const source=sources.find(s=>s.key===sourceKey(leaf.session));
    const cwd=paneCwd.get(id) || leaf.session.workingDir;
    const query=liveQuery(id,status,source,cwd);
    const key=JSON.stringify(query);
    if (query && leaf.status==="connected") {
      const interval=id!==activeId ? 60000 : (query.target==="local" ? 6000 : 15000)*(status.state==="working"?1:2);
      queries.set(id,{key,query,interval});
    }
    const record = records[id]?.key===key ? records[id] : undefined;
    tasks[id]=liveStatus(status,record?.item,cwd);
    if (id===activeId) active=record;
  }
  useEffect(()=>{
    if (!isTauriRuntime()) return;
    const map=jobs.current;
    for (const [id,job] of map) {
      const next=queries.get(id);
      if (next && job.key===next.key+":"+next.interval) continue;
      job.cancel();
      map.delete(id);
    }
    if (Object.keys(records).some(id=>!queries.has(id))) {
      setRecords(old=>Object.fromEntries(Object.entries(old).filter(([id])=>queries.has(id))));
    }
    for (const [id,{key,query,interval}] of queries) {
      if (map.has(id)) continue;
      let timer:number;
      let cancelled=false, busy=false;
      let prior=records[id]?.key===key ? records[id].item : undefined;
      const update=async()=>{
        if (busy || cancelled) return;
        window.clearTimeout(timer);
        busy=true;
        try {
          const item=await readLive(query,(target,r)=>backend.agentHistory<{sessions:Conversation[]; total:number}>(target,r),prior);
          if (cancelled) return;
          prior=item;
          setRecords(old=>({...old,[id]:{key,item}}));
        } catch(e) {
          if (!cancelled) setRecords(old=>({...old,[id]:{key,item:prior,error:String(e)}}));
        } finally {
          busy=false;
          if (!cancelled) timer=window.setTimeout(update,prior ? interval : Math.min(interval,10000));
        }
      };
      map.set(id,{key:key+":"+interval,refresh:update,cancel:()=>{cancelled=true;window.clearTimeout(timer);}});
      timer=window.setTimeout(update,id===activeId?300:900);
    }
  });
  useEffect(()=>()=>{for(const job of jobs.current.values()) job.cancel();jobs.current.clear();},[]);
  return {tasks,active,retry:()=>{if(activeId) jobs.current.get(activeId)?.refresh();},canRetry:!!activeId && queries.has(activeId)};
}
