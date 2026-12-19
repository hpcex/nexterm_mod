export type SyncDirection = "upload" | "download";
export type SyncMode = "both" | SyncDirection;
export type SyncAction = SyncDirection | "skip";

export interface SyncEntry {
  kind: "dir" | "file" | "other";
  size: number;
  mtime: number | null;
}

export interface SyncRow {
  path: string;
  local: SyncEntry | null;
  remote: SyncEntry | null;
  blocked: "collision" | "type" | "special" | "name" | "staged" | null;
}

export interface SyncPreview {
  rows: SyncRow[];
  unchanged: number;
  ignored: number;
}

export interface SyncChoice {
  index: number;
  direction: SyncDirection;
}

export function allowedActions(row: SyncRow, mode: SyncMode): SyncAction[] {
  const options: SyncAction[] = ["skip"];
  if (!row.blocked) {
    if (row.local && mode !== "download") options.push("upload");
    if (row.remote && mode !== "upload") options.push("download");
  }
  return options;
}

/** Never infer permission to replace an existing file from timestamps or global options. */
export function defaultAction(row: SyncRow, mode: SyncMode): SyncAction {
  return row.local && row.remote ? "skip" : allowedActions(row, mode)[1] ?? "skip";
}

/** Only used when the user explicitly chooses to resolve conflicts by time. */
export function newerAction(row: SyncRow, mode: SyncMode): SyncAction {
  const a = row.local?.mtime;
  const b = row.remote?.mtime;
  if (a == null || b == null || a === b) return "skip";
  const direction = a > b ? "upload" : "download";
  return allowedActions(row, mode).includes(direction) ? direction : "skip";
}

export function selection(rows: SyncRow[], actions: SyncAction[], mode: SyncMode) {
  const choices: SyncChoice[] = [];
  let upload = 0;
  let download = 0;
  let overwrite = 0;
  let bytes = 0;
  rows.forEach((row, index) => {
    const direction = actions[index];
    if (!direction || direction === "skip" || !allowedActions(row, mode).includes(direction)) return;
    choices.push({ index, direction });
    if (row.local && row.remote) overwrite++;
    if (direction === "upload") upload++;
    else download++;
    const entry = direction === "upload" ? row.local : row.remote;
    if (entry?.kind === "file") bytes += entry.size;
  });
  return { choices, upload, download, overwrite, bytes };
}

export function syncError(error: unknown, translate: (key: string) => string) {
  return String(error).replace(/^sync\.(\w+)\b/, (_, code) => translate("sftpSync.errors." + code));
}
