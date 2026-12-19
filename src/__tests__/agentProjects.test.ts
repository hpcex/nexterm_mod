import {describe,expect,it} from "vitest";
import {ProjectHistory, PROJECT_PAGE} from "../utils/agentProjects";
import {historyFolders} from "../utils/agentTree";
import {validateHistoryPage,type Conversation,type HistoryRef,type HistoryRequest} from "../utils/agentHistory";

type Request=Extract<HistoryRequest,{op:"list"}>;
const alive=()=>true;
const row=(n:number):Conversation=>({app:"codex",id:String(n),title:"chat "+n,cwd:n<125?"/active":n<146?"/second":"/old",updated:2000-n});

function fixture(legacy=false) {
  const all=Array.from({length:147},(_,n)=>row(n));
  const calls:Request[]=[];
  const store=new ProjectHistory(async <T extends HistoryRef>(r:Request)=>{
    calls.push(r);
    if (legacy && r.index) throw new Error("Invalid Agent history request");
    const offset=r.offset ?? 0;
    const rows=r.ids ? all.filter(x=>r.ids?.some(([app,id])=>x.app===app && x.id===id)) : all;
    const sessions=rows.slice(offset, offset+Math.min(r.limit??100,r.index ? 63 : 12));
    const data=r.index ? sessions.map(({id,cwd,app})=>({id,cwd,app})) : sessions;
    return {sessions:data as T[],total:rows.length};
  });
  return {store,calls};
}

describe("project history paging",()=>{
  it("automatically finishes short index pages and exposes every directory before any titles are requested",async()=>{
    const {store,calls}=fixture();
    const refs=await store.index("test",true,alive);
    expect(calls.map(c=>c.offset)).toEqual([0,63,126]);
    expect(calls.every(c=>c.index && c.q==="test" && c.fullText)).toBe(true);
    expect(historyFolders(refs,"?").map(f=>[f.path,f.items.length])).toEqual([["/active",125],["/second",21],["/old",1]]);
    expect(store.cached(refs[0])).toBeUndefined();
  });
  it("loads 20 per directory and only requests missing IDs when extending a page",async()=>{
    const {store,calls}=fixture();
    const folders=historyFolders(await store.index("",false,alive),"?");
    calls.length=0;
    expect(PROJECT_PAGE).toBe(20);
    await store.load(folders[1].items.slice(0,PROJECT_PAGE),alive);
    expect(calls.map(c=>c.offset)).toEqual([0,12]);
    expect(calls.every(c=>c.ids?.length===20 && c.ids.every(([,id])=>+id>=125 && +id<145))).toBe(true);
    expect(store.cached(folders[0].items[0])).toBeUndefined();
    expect(store.cached(folders[1].items[19])?.title).toBe("chat 144");
    expect(store.cached(folders[1].items[20])).toBeUndefined();
    await store.load(folders[1].items,alive);
    expect(calls[2].ids).toEqual([["codex","145"]]);
    await store.load(folders[1].items,alive);
    expect(calls).toHaveLength(3);
    await store.load(folders[2].items,alive);
    expect(calls[3].ids).toEqual([["codex","146"]]);
  });
  it("drains existing nodes' legacy pages without a global load more button",async()=>{
    const {store,calls}=fixture(true);
    const refs=await store.index("",false,alive);
    expect(refs).toHaveLength(147);
    expect(store.cached(refs[146])?.title).toBe("chat 146");
    expect(calls.slice(1).every(r=>!r.index && r.limit===100)).toBe(true);
  });
  it("stops obsolete requests and prevents loops on stalled pages",async()=>{
    const {store,calls}=fixture();
    expect(await store.index("",false,()=>calls.length===0)).toEqual([]);
    expect(calls).toHaveLength(1);
    const broken=new ProjectHistory(async()=>({sessions:[],total:12}));
    await expect(broken.index("",false,alive)).rejects.toThrow(/advance/);
  });
  it("keeps index response validation separate from complete conversation rows",()=>{
    const page={sessions:[{app:"codex",id:"demo",cwd:"/work"}],total:1};
    expect(()=>validateHistoryPage(page,"list",true)).not.toThrow();
    expect(()=>validateHistoryPage(page,"list")).toThrow();
    expect(()=>validateHistoryPage({...page,total:-1},"list",true)).toThrow();
    expect(()=>validateHistoryPage({sessions:[{...page.sessions[0],cwd:false}],total:1},"list",true)).toThrow();
  });
});
