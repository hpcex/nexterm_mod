import {useEffect, useMemo, useState} from "react";
import {backend, isTauriRuntime} from "../services/backend";
import type {HistorySource} from "../utils/agentHistory";
import type {Batch} from "../utils/agentBrowse";
import {ProjectHistory} from "../utils/agentProjects";

type Snapshot = {key:string; batches:Batch[]; errors:string[]; busy:boolean};
const empty: Batch[] = [];

/** A slow/offline host must not block results from other selected sources.
 * Do not re-scan for pane title, working directory or status changes. */
export function useHistoryIndex(sources: HistorySource[], q: string, full: boolean, refresh: number) {
  const key=JSON.stringify([sources.map(s=>[s.key,s.target]),q,full,refresh]);
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const jobs=useMemo(()=>sources.map(source=>({
    source, history:new ProjectHistory(request=>backend.agentHistory(source.target,request)),
  })),[key]);
  useEffect(()=>{
    if (!jobs.length || !isTauriRuntime()) return;
    let alive=true, cursor=0, pending=jobs.length;
    const batches:Batch[]=[], errors:string[]=[];
    const run=async()=>{
      while (alive && cursor<jobs.length) {
        const {source,history}=jobs[cursor++];
        try {
          const rows=await history.index(q,full,()=>alive);
          if (alive) batches.push({source,history,rows});
        } catch(e) {
          if (alive) errors.push(source.label+" · "+String(e));
        }
        if (alive) setSnapshot({key,batches:[...batches],errors:[...errors],busy:--pending>0});
      }
    };
    for (let i=0;i<Math.min(3,jobs.length);i++) void run();
    return ()=>{alive=false;};
  },[jobs]);
  return snapshot?.key===key ? snapshot : {key,batches:empty,errors:[],busy:!!jobs.length && isTauriRuntime()};
}
