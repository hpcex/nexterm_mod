import {describe,it,expect,vi} from "vitest";
import {liveQuery,liveStatus,readLive} from "../utils/agentLive";
import type {AgentStatus} from "../utils/agentStatus";
import type {Conversation} from "../utils/agentHistory";

const source={key:"example",target:"pane:first",label:"SSH"};
const status:AgentStatus={app:"codex",state:"idle",since:1,source:"screen",shellPid:1100,footer:{cwd:"~",title:"project"}};
const item:Conversation={app:"codex",id:"one",title:"project",cwd:"/home/demo",updated:22};
describe("live agent association",()=>{
  it("uses each SSH pane's own shell even when the history source is shared",async()=>{
    const query=liveQuery("second",status,source,"/home/demo")!;
    const read=vi.fn(async()=>({sessions:[item],total:1}));
    expect(await readLive(query,read)).toBe(item);
    expect(read).toHaveBeenCalledWith("pane:second",{op:"list",app:"codex",shellPid:1100,limit:1});
    expect(liveStatus(status,item,"/other")).toMatchObject({sessionId:"one",cwd:item.cwd,title:item.title});
  });
  it("uses a hook or user-picked session before PID discovery",async()=>{
    const query=liveQuery("second",{...status,sessionId:"one"},source)!;
    expect(query).toEqual({target:"pane:second",app:"codex",id:"one"});
    expect(await readLive(query,async()=>({sessions:[{...item,id:"other"}],total:1}))).toBeUndefined();
    expect(liveQuery("p",{...status,app:"claude",footer:undefined},source)).toBeUndefined();
  });
  it("requires a unique exact title and directory when no process is available",async()=>{
    const query=liveQuery("p",{...status,shellPid:undefined},source,item.cwd)!;
    expect(await readLive(query,async()=>({sessions:[item],total:1}))).toEqual(item);
    for (const data of [
      {sessions:[item,{...item,id:"two"}],total:2},
      {sessions:[item],total:2},
      {sessions:[{...item,parentId:"other"}],total:1},
      {sessions:[{...item,cwd:"/else"}],total:1},
      {sessions:[{...item,title:"other"}],total:1}
    ]) expect(await readLive(query,async()=>data)).toBeUndefined();
    expect(liveQuery("p",{...status,shellPid:undefined},source)).toBeUndefined();
    expect(liveQuery("p",{...status,shellPid:undefined,footer:{title:"project…"}},source,item.cwd)).toBeUndefined();
  });
  it("displays known metadata without guessing an id from a directory",()=>{
    expect(liveStatus(status,undefined,item.cwd)).toMatchObject({title:"project",cwd:item.cwd,sessionId:undefined});
    expect(liveQuery("p",{...status,footer:undefined},{...source,target:"node:123"})).toBeUndefined();
  });
});
