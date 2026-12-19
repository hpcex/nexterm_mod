import type {Conversation, HistoryRef, HistoryRequest} from "./agentHistory";

export const PROJECT_PAGE = 20;
type ListRequest = Extract<HistoryRequest,{op:"list"}>;
type Page<T> = {sessions:T[]; total:number};
type Read = <T extends HistoryRef>(request:ListRequest)=>Promise<Page<T>>;

const key = (row:HistoryRef)=>row.app+":"+row.id;

// The index belongs to a single source and search. It is also the stable order
// for later pages, even when a running conversation moves to the top.
export class ProjectHistory {
  private cache = new Map<string, Conversation>();
  private running = 0;
  private queue: Array<()=>void> = [];

  constructor(private read:Read) {}

  async index(q:string, fullText:boolean, alive:()=>boolean):Promise<HistoryRef[]> {
    const rows = new Map<string,HistoryRef>();
    let offset=0;
    let legacy=false;
    while (alive()) {
      let page:Page<HistoryRef>;
      try {
        if (legacy) {
          const data=await this.read<Conversation>({op:"list",q,fullText,offset,limit:100});
          for (const row of data.sessions) this.cache.set(key(row),row);
          page=data;
        } else {
          page=await this.read<HistoryRef>({op:"list",index:true,q,fullText,offset,limit:2000});
        }
      } catch(e) {
        // Older nodes reject new request fields. Drain their bounded pages.
        if (offset===0 && !legacy && /invalid_request|invalid agent history request/i.test(String(e))) {
          legacy=true;
          continue;
        }
        throw e;
      }
      if (!alive()) return [];
      const before=rows.size;
      for (const row of page.sessions) rows.set(key(row),row);
      offset+=page.sessions.length;
      if (offset>=page.total) break;
      if (!page.sessions.length || before===rows.size) throw new Error("Agent project index did not advance");
    }
    return [...rows.values()];
  }

  cached(row:HistoryRef) {
    return this.cache.get(key(row));
  }

  /** Limit concurrent SSH exec channels when expanding all projects. */
  async load(rows:HistoryRef[],alive:()=>boolean) {
    const needed=rows.filter(row=>!this.cached(row));
    for (let i=0; i<needed.length && alive(); i+=PROJECT_PAGE) {
      if (this.running>=3) await new Promise<void>(resolve=>this.queue.push(resolve));
      else this.running++;
      try {
        if (!alive()) return;
        const batch=needed.slice(i,i+PROJECT_PAGE).filter(row=>!this.cached(row));
        if (!batch.length) continue;
        const wanted=new Map(batch.map(row=>[key(row),row.cwd]));
        const ids:ListRequest["ids"]=batch.map(row=>[row.app,row.id]);
        let offset=0;
        while (alive()) {
          const data=await this.read<Conversation>({op:"list",ids,offset,limit:PROJECT_PAGE});
          for (const row of data.sessions) {
            if (wanted.get(key(row))===row.cwd) this.cache.set(key(row),row);
          }
          offset+=data.sessions.length;
          if (offset>=data.total) break;
          if (!data.sessions.length || offset>=ids.length) throw new Error("Agent project page did not advance");
        }
      } finally {
        const next=this.queue.shift();
        if (next) next();
        else this.running--;
      }
    }
  }
}
