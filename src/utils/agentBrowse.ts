import { historyKey, type HistoryRef, type HistorySource } from "./agentHistory";
import { type ProjectHistory } from "./agentProjects";
import { folderPath, historyFolders } from "./agentTree";

export type Preferences = Record<string, {alias?: string; pinned?: boolean; into?: string}>;
export type Mark = {star?: boolean; archive?: boolean};
export type Marks = Record<string, Mark>;
export type View = "recent" | "projects" | "stars" | "archive";
export type Batch = {source: HistorySource; history: ProjectHistory; rows: HistoryRef[]};
export type Entry = HistoryRef & {
  uid: string;
  source: HistorySource;
  history: ProjectHistory;
  base: string;
  project: string;
  path: string;
  label: string;
};
export type Thread = Entry & {previous: Entry[]};
export type Project = {
  key: string;
  label: string;
  source: HistorySource;
  paths: Set<string>;
  isRepo: boolean;
  entries: Thread[];
};

export const leafName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
const prefix = (source:string) => JSON.stringify(source)+"/";
export const projectId = (source: string, folder: string) => prefix(source)+folder;

export function projectEntries(batches: Batch[], prefs: Preferences, unknown: string) {
  const entries: Entry[] = [];
  for (const {source, history, rows} of batches) {
    const folders = historyFolders(rows,unknown);
    const names = new Map(folders.map(f=>[projectId(source.key,f.key),leafName(f.path)]));
    for (const folder of folders) {
      const base = projectId(source.key,folder.key);
      const dest = prefs[base]?.into;
      // Never use a display name as identity or combine projects on different hosts.
      const project = typeof dest==="string" && dest.startsWith(prefix(source.key)) ? dest : base;
      const original=project.slice(prefix(source.key).length).replace(/^(win|posix):/,"");
      const label = prefs[project]?.alias || names.get(project) || leafName(original) || unknown;
      for (const row of folder.items) {
        entries.push({...row,source,history,uid:historyKey(source,row),base,project,label,path:folder.path});
      }
    }
  }
  return entries.sort((a,b)=>(b.updated ?? 0)-(a.updated ?? 0));
}

/** Hosts know file paths but not local aliases or manual project groupings. */
export function includeProjectMatches(hits:Entry[], catalog:Entry[], query:string) {
  if (!query || hits===catalog) return hits;
  const lower=query.toLowerCase();
  const seen=new Set(hits.map(e=>e.uid));
  const extra=catalog.filter(e=>!seen.has(e.uid) && e.label.toLowerCase().includes(lower));
  return extra.length ? [...hits,...extra].sort((a,b)=>(b.updated ?? 0)-(a.updated ?? 0)) : hits;
}

// Follow only explicit continuation edges. A fork or subagent is its own
// conversation. Missing targets, ambiguous parents and cycles stay accessible.
export function threads(entries: Entry[]): Thread[] {
  const byId = new Map(entries.map(e=>[e.uid,e]));
  const previous = new Map<string,Entry|null>();
  for (const e of entries) {
    if (!e.continuedIn) continue;
    const target = historyKey(e.source,{...e,id:e.continuedIn});
    if (target!==e.uid && byId.has(target)) previous.set(target,previous.has(target)?null:e);
  }
  const hidden = new Set([...previous.values()].map(e=>e?.uid));
  const seen = new Set<string>();
  const result: Thread[] = [];
  for (const e of entries) {
    if (hidden.has(e.uid)) continue;
    const older: Entry[] = [];
    seen.add(e.uid);
    let parent = previous.get(e.uid);
    while (parent && !seen.has(parent.uid)) {
      older.push(parent);
      seen.add(parent.uid);
      parent=previous.get(parent.uid);
    }
    result.push({...e,previous:older});
  }
  for (const e of entries) if (!seen.has(e.uid)) result.push({...e,previous:[]});
  return result;
}

export function groupProjects(rows: Thread[]) {
  const groups = new Map<string,Project>();
  for (const row of rows) {
    let group = groups.get(row.project);
    if (!group) {
      group = {key:row.project, label:row.label, source:row.source, paths:new Set(), isRepo:false, entries:[]};
      groups.set(row.project,group);
    }
    group.isRepo ||= !!row.projectRoot;
    group.paths.add(row.path);
    group.entries.push(row);
  }
  const labels = new Map<string,number>();
  const labelKey = (p:Project)=>projectId(p.source.key,p.label);
  for (const p of groups.values()) labels.set(labelKey(p),(labels.get(labelKey(p)) ?? 0)+1);
  for (const p of groups.values()) {
    if ((labels.get(labelKey(p)) ?? 0)>1) {
      const path = p.entries[0].path;
      p.label += " · "+(path.slice(0,path.lastIndexOf("/")) || "/");
    }
  }
  return [...groups.values()];
}

export const projectCategories = ["pinned","activeProjects","inactive"] as const;
type ProjectCategory = typeof projectCategories[number];

/** Use the latest checkout of the primary project, even when a manually
 * merged folder had more recent activity. Never use a localized label as cwd. */
export function projectDirectory(project:Project) {
  const row=project.entries.find(e=>e.base===project.key) ?? project.entries[0];
  return row.worktree || row.projectRoot || row.cwd;
}

/** Git determines project identity and the folder icon, not visibility. */
export function projectSections(rows:Thread[], prefs:Preferences, current:string, day:Date) {
  const cutoff=new Date(day.getFullYear(),day.getMonth(),day.getDate()-30).getTime();
  return splitBy<Project,ProjectCategory>(groupProjects(rows),project=>{
    if (prefs[project.key]?.pinned) return "pinned";
    const updated=project.entries[0].updated;
    return updated && updated<cutoff && project.key!==current ? "inactive" : "activeProjects";
  });
}

export function activeProject(entries: Entry[], source: string, cwd: string, session?: {app:string;sessionId?:string}) {
  const path = folderPath(cwd,"").key;
  let best = 0, key = "";
  for (const e of entries) {
    if (e.source.key!==source) continue;
    if (session?.sessionId===e.id && session.app===e.app) return e.project;
    if (!cwd) continue;
    for (const candidate of [e.worktree,e.projectRoot,e.cwd]) {
      if (!candidate) continue;
      const root = folderPath(candidate,"").key;
      if (root.length>best && (path===root || (candidate!==e.cwd || e.projectRoot) &&
        path.startsWith(root.endsWith("/") ? root : root+"/"))) {
        best=root.length;
        key=e.project;
      }
    }
  }
  return key;
}

export function mergeProjects(prefs: Preferences, from: string, into?: string) {
  const next = {...prefs};
  for (const [key,pref] of Object.entries(next)) {
    if (pref.into===from) next[key]={...pref,into};
  }
  if (into && from!==into) next[from]={...next[from],into};
  return next;
}

export type Bucket = "today"|"yesterday"|"week"|"past"|"undated";
export function bucketFor(ms: number | undefined, now: Date): Bucket {
  if (!ms) return "undated";
  const start = new Date(now.getFullYear(),now.getMonth(),now.getDate());
  if (ms>=start.getTime()) return "today";
  start.setDate(start.getDate()-1);
  if (ms>=start.getTime()) return "yesterday";
  const monday = new Date(now.getFullYear(),now.getMonth(),now.getDate()-(now.getDay()+6)%7);
  return ms>=monday.getTime() ? "week" : "past";
}

export function splitBy<T,K>(rows:T[], group:(row:T)=>K) {
  const map = new Map<K,T[]>();
  for (const row of rows) {
    const key = group(row);
    if (!map.has(key)) map.set(key,[]);
    map.get(key)!.push(row);
  }
  return map;
}
