import {useEffect, useRef, useState} from "react";
import {currentWindowLabel, isTauriRuntime} from "../services/backend";
import type {TerminalLeafNode} from "../types/domain";
import type {AgentStatus} from "../utils/agentStatus";
import {sourceKey} from "../utils/agentHistory";
import {tabTitle} from "../utils/layout";

export type OtherTask = {paneId:string; title:string; key:string; status:AgentStatus; owner:string};
type Update = {owner:string; tasks:OtherTask[]} | {request:true} | {owner:string; focus:string};

/** Only exchange minimal live task data between Nexterm windows. In particular
 * never serialize an entire SessionConfig or any transcript on this channel. */
export function useAgentTasks(leaves:TerminalLeafNode[], states:Record<string,AgentStatus>, locked:boolean, jump:(id:string)=>void) {
  const [others, setOthers] = useState<Record<string,OtherTask[]>>({});
  const channel = useRef<BroadcastChannel|null>(null);
  const owner = currentWindowLabel();
  const tasks = locked ? [] : leaves.flatMap(leaf=>{
    const status = states[leaf.paneId];
    return status ? [{paneId:leaf.paneId,title:tabTitle(leaf),key:sourceKey(leaf.session),status,owner}] : [];
  });
  const encoded = JSON.stringify(tasks);
  const current = useRef({tasks,jump});
  current.current = {tasks,jump};
  useEffect(()=>{
    if (!isTauriRuntime() || typeof BroadcastChannel === "undefined") return;
    const ch = channel.current = new BroadcastChannel("nexterm.tasks.v1");
    const send = () => ch.postMessage({owner,tasks:current.current.tasks});
    ch.onmessage = ({data}:MessageEvent<Update>)=>{
      if ("request" in data) return send();
      if ("focus" in data) {
        if (data.owner !== owner || !current.current.tasks.some(v=>v.paneId===data.focus)) return;
        current.current.jump(data.focus);
        void import("@tauri-apps/api/window").then(async ({getCurrentWindow})=>{
          const win = getCurrentWindow();
          await win.unminimize();
          await win.show();
          await win.setFocus();
        }).catch(()=>undefined);
      } else if (data.owner !== owner) setOthers(prev=>({...prev,[data.owner]:data.tasks}));
    };
    ch.postMessage({request:true});
    const clear = () => ch.postMessage({owner,tasks:[]});
    window.addEventListener("pagehide",clear);
    return ()=>{ window.removeEventListener("pagehide",clear); clear(); ch.close(); channel.current=null; };
  },[owner]);
  useEffect(()=>{
    channel.current?.postMessage({owner,tasks:current.current.tasks});
  },[encoded,owner]);
  const peers = Object.values(others).flat().filter(t=>!leaves.some(l=>l.paneId===t.paneId));
  const focus = (id:string) => {
    const peer = peers.find(item=>item.paneId===id);
    if (peer) channel.current?.postMessage({owner:peer.owner,focus:id});
    else jump(id);
  };
  return {peers,focus};
}
