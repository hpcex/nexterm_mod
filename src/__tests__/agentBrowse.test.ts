import {describe,expect,it} from "vitest";
import {activeProject,bucketFor,groupProjects,includeProjectMatches,mergeProjects,projectDirectory,projectEntries,projectSections,threads,type Batch} from "../utils/agentBrowse";
import {type HistoryRef, validateHistoryPage} from "../utils/agentHistory";
import {ProjectHistory} from "../utils/agentProjects";

const ref=(id:string,cwd:string,updated=1,extra:Partial<HistoryRef>={}):HistoryRef=>({app:"claude",id,cwd,updated,...extra});
const batch=(key:string,rows:HistoryRef[]):Batch=>({
  source:{key,target:key,label:key},rows,history:new ProjectHistory(async()=>({sessions:[],total:0})),
});
const grouped=[
  ref("first","/work/app/src",7,{projectRoot:"/work/app"}),
  ref("second","/tree/goblin/src",9,{projectRoot:"/work/app",worktree:"/tree/goblin"}),
  ref("third","/other/app/lib",5,{projectRoot:"/other/app"}),
  ref("fourth","/tmp/test",6),
];

describe("Agent history navigation",()=>{
  it("shows ordinary folders even when a host supplies no Git metadata",()=>{
    const now=new Date(2026,11,12);
    const rows=threads(projectEntries([batch("server",[
      ref("a","/srv/alpha",now.getTime()),
      ref("b","/srv/beta",now.getTime()),
      {app:"codex",id:"c",cwd:"/srv/legacy"},
    ])],{},"?"));
    const sections=projectSections(rows,{},"",now);
    expect([...sections.keys()]).toEqual(["activeProjects"]);
    expect(sections.get("activeProjects")?.map(p=>p.label)).toEqual(["alpha","beta","legacy"]);
  });
  it("uses pins and latest activity for Git and ordinary folders alike",()=>{
    const now=new Date(2026,11,12);
    const cutoff=new Date(2026,10,12).getTime();
    const rows=threads(projectEntries([batch("server",[
      ref("a","/alpha",cutoff-1),
      ref("b","/beta",cutoff-1),
      ref("c","/current",cutoff-1),
      ref("d","/project/src",cutoff+1,{projectRoot:"/project"}),
      ref("e","/alpha",cutoff),
      ref("f","/pinned",cutoff-1),
    ])],{},"?"));
    const key=(id:string)=>rows.find(r=>r.id===id)!.project;
    const sections=projectSections(rows,{[key("f")]:{pinned:true}},key("c"),now);
    expect(sections.get("pinned")?.map(p=>p.label)).toEqual(["pinned"]);
    expect(sections.get("activeProjects")?.map(p=>p.label)).toEqual(["project","alpha","current"]);
    expect(sections.get("inactive")?.map(p=>p.label)).toEqual(["beta"]);
  });
  it("merges worktrees without changing resume paths and disambiguates duplicate names",()=>{
    const rows=projectEntries([batch("host",grouped)],{},"?");
    const projects=groupProjects(threads(rows));
    expect(projects.map(p=>p.label)).toEqual(["app · /work","test","app · /other"]);
    expect(projects[0].entries.map(e=>e.cwd)).toEqual(["/tree/goblin/src","/work/app/src"]);
    expect(projects.map(projectDirectory)).toEqual(["/tree/goblin","/tmp/test","/other/app"]);
    expect(activeProject(rows,"host","/tree/goblin/features")).toBe(projects[0].key);
    expect(activeProject(rows,"host","/work/app2")).toBe("");
    expect(activeProject(rows,"host","/work/app",{app:"claude",sessionId:"third"})).toBe(projects[2].key);
    expect(activeProject(rows,"host","/tmp/test")).toBe(projects[1].key);
  });
  it("prefers the primary project over merged paths and never opens a placeholder",()=>{
    const batches=[batch("local",[...grouped,ref("missing","")])];
    const [tree,folder]=groupProjects(threads(projectEntries(batches,{},"?")));
    const prefs=mergeProjects({[folder.key]:{alias:"Example"}},tree.key,folder.key);
    const projects=groupProjects(threads(projectEntries(batches,prefs,"unknown")));
    expect(projects.map(projectDirectory)).toEqual(["/tmp/test","/other/app",""]);
  });
  it("keeps identities, timestamps and manual merges scoped to a source",()=>{
    const sources=[batch("a",grouped),batch("b",[ref("first","/work/app",12)])];
    const rows=projectEntries(sources,{},"?");
    expect(rows[0].source.key).toBe("b");
    expect(new Set(rows.map(r=>r.uid)).size).toBe(5);
    const [b,a]=rows;
    const invalid=mergeProjects({},b.project,a.project);
    expect(groupProjects(threads(projectEntries(sources,invalid,"?")))).toHaveLength(4);
    const prefs=mergeProjects({[a.project]:{alias:"自定义"}},rows[4].project,a.project);
    const merged=projectEntries(sources,prefs,"?");
    expect(groupProjects(threads(merged))).toHaveLength(3);
    expect(includeProjectMatches([merged[1]],merged,"自定义")).toHaveLength(3);
    expect(groupProjects(threads(projectEntries(sources,mergeProjects(prefs,a.project),"?")))).toHaveLength(4);
  });
  it("folds continuation segments, without folding forks, unrelated sources or cycles",()=>{
    const rows=[ref("1","/a",1,{continuedIn:"2"}),ref("2","/a",2,{continuedIn:"3"}),ref("3","/a",3),
      ref("4","/a",4,{continuedIn:"5"}),ref("5","/a",5,{continuedIn:"4"}),ref("6","/a",6,{continuedIn:"absent"})];
    const list=threads(projectEntries([batch("a",rows),batch("b",[ref("1","/a")])],{},"?"));
    expect(list).toHaveLength(5);
    expect(list.find(t=>t.id==="3")?.previous.map(p=>p.id)).toEqual(["2","1"]);
    expect(list.flatMap(t=>[t,...t.previous])).toHaveLength(7);
  });
  it("uses local calendar boundaries even across months and years",()=>{
    const now=new Date(2026,0,1,12);
    expect(bucketFor(new Date(2026,0,1).getTime(),now)).toBe("today");
    expect(bucketFor(new Date(2025,11,31).getTime(),now)).toBe("yesterday");
    expect(bucketFor(new Date(2025,11,29).getTime(),now)).toBe("week");
    expect(bucketFor(new Date(2025,11,28,23,59).getTime(),now)).toBe("past");
    expect(bucketFor(undefined,now)).toBe("undated");
  });
  it("rejects invalid remote index metadata before grouping",()=>{
    for (const bad of [{projectRoot:[]},{worktree:3},{updated:"no"},{continuedIn:{}}]) {
      expect(()=>validateHistoryPage({sessions:[{...grouped[0],...bad}],total:1},"list",true)).toThrow();
    }
  });
});
