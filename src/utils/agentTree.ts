import type { HistoryRef } from "./agentHistory";

export interface HistoryFolder {
  key: string;
  path: string;
  items: HistoryRef[];
}

export function folderPath(raw: string, unknown: string) {
  const win = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(raw);
  const cleaned = win ? raw.replace(/^\\\\\?\\UNC\\/i, "//").replace(/^\\\\\?\\/, "").replaceAll("\\", "/") : raw;
  const path = cleaned.replace(/\/+$/, "") || (raw ? "/" : unknown);
  const label = win && /^[a-z]:$/i.test(path) ? path + "/" : path;
  const key = !raw ? "?" : win ? "win:" + label.toLowerCase() : "posix:" + label;
  return {key, path:label};
}

/** Older nodes provide only the working directory. */
export function historyFolders(rows: HistoryRef[], unknown: string): HistoryFolder[] {
  const folders = new Map<string, HistoryFolder>();
  for (const row of rows) {
    const {key,path}=folderPath(row.projectRoot || row.cwd || "",unknown);
    if (!folders.has(key)) folders.set(key, {key,path,items:[]});
    folders.get(key)!.items.push(row);
  }
  return Array.from(folders.values());
}
