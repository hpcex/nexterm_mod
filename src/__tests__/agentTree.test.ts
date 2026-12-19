import {describe,expect,it} from "vitest";
import {historyFolders} from "../utils/agentTree";
import type {Conversation} from "../utils/agentHistory";
const row=(cwd:string,id=cwd):Conversation=>({app:"codex",id,cwd,title:id,updated:1});
describe("Agent history directory list",()=>{
  it("lists each full path independently and preserves session order",()=>{
    const groups=historyFolders([row("/home/orca/work","a"),row("/home/orca/work/app","b"),row("/home/orca/work/lib","c"),row("/home/orca/work/app","d")],"unknown");
    expect(groups.map(g=>g.path)).toEqual(["/home/orca/work","/home/orca/work/app","/home/orca/work/lib"]);
    expect(groups.map(g=>g.items.map(x=>x.id))).toEqual([["a"],["b","d"],["c"]]);
  });
  it("merges Windows paths independent of separator or case",()=>{
    const [root]=historyFolders([row("C:\\Work\\App","a"),row("c:/work/app/","b")],"unknown");
    expect(root.items).toHaveLength(2);
    expect(root.path).toBe("C:/Work/App");
  });
  it("preserves POSIX case and separate drives",()=>{
    expect(historyFolders([row("/Work"),row("/work")],"unknown")).toHaveLength(2);
    expect(historyFolders([row("C:/a"),row("D:/a")],"unknown")).toHaveLength(2);
  });
  it("preserves UNC server and share roots",()=>{
    const roots=historyFolders([row("\\\\srv\\one\\a"),row("//srv/two/a")],"unknown");
    expect(roots.map(x=>x.path)).toEqual(["//srv/one/a","//srv/two/a"]);
    expect(roots[0].path).toBe("//srv/one/a");
  });
  it("groups unknown directories separately from real folder labels",()=>{
    const roots=historyFolders([row("","a"),row("","b"),row("unknown")],"unknown");
    expect(roots.map(x=>x.items.length)).toEqual([2,1]);
    expect(historyFolders([],"unknown")).toEqual([]);
  });
});
