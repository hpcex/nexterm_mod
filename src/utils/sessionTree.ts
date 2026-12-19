import type { SessionConfig, SessionFolderMeta, SessionSections } from "../types/domain";

export interface SessionGroupFolder {
  kind: "folder";
  name: string;
  fullPath: string;
  children: SessionTreeNode[];
  sessionCount: number;
}

export interface SessionLeafItem {
  kind: "session";
  session: SessionConfig;
}

export type SessionTreeNode = SessionGroupFolder | SessionLeafItem;

/** How the sidebar orders folders and sessions. */
export type SessionSortMode = "default" | "name" | "recent" | "frequent";

/** Per session id: times opened and last open time (ms). */
export type SessionUsage = Record<string, { count: number; lastUsed: number }>;

const byName = (a: string, b: string) => a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });

/**
 * Sort a tree in place. default: folders in their dragged order (`folders[path].order`, the
 * rest after them by name), sessions in saved order. name: everything by name. recent /
 * frequent: sessions by last use / use count, folders by their best session, never-used
 * ones after the used ones by name.
 */
export function sortSessionTree(
  nodes: SessionTreeNode[],
  mode: SessionSortMode,
  usage: SessionUsage = {},
  folders: Record<string, SessionFolderMeta> = {}
): SessionTreeNode[] {
  const metric = (id: string) => {
    const u = usage[id];
    if (!u) return 0;
    return mode === "recent" ? u.lastUsed || 0 : u.count || 0;
  };
  const score = new Map<SessionTreeNode, number>();
  const scoreOf = (n: SessionTreeNode): number => {
    const cached = score.get(n);
    if (cached !== undefined) return cached;
    const v = n.kind === "session" ? metric(n.session.id) : Math.max(0, ...n.children.map(scoreOf));
    score.set(n, v);
    return v;
  };
  const nameOf = (n: SessionTreeNode) => (n.kind === "folder" ? n.name : n.session.label);
  const orderOf = (n: SessionTreeNode) => {
    const order = n.kind === "folder" ? folders[n.fullPath]?.order : undefined;
    return typeof order === "number" ? order : Infinity;
  };
  const sortLevel = (list: SessionTreeNode[]) => {
    for (const n of list) if (n.kind === "folder") sortLevel(n.children);
    if (mode === "default") {
      // Folders first in their saved order, sessions keep theirs.
      const folderNodes = list
        .filter((n) => n.kind === "folder")
        .sort((a, b) => {
          const oa = orderOf(a);
          const ob = orderOf(b);
          if (oa !== ob) return oa < ob ? -1 : 1;
          return byName(nameOf(a), nameOf(b));
        });
      const leaves = list.filter((n) => n.kind === "session");
      list.splice(0, list.length, ...folderNodes, ...leaves);
      return;
    }
    list.sort((a, b) => {
      if (mode !== "name") {
        // Recent / frequent: one ranking for folders and sessions alike.
        const d = scoreOf(b) - scoreOf(a);
        if (d !== 0) return d;
      } else if (a.kind !== b.kind) {
        return a.kind === "folder" ? -1 : 1;
      }
      return byName(nameOf(a), nameOf(b));
    });
  };
  sortLevel(nodes);
  return nodes;
}

/**
 * Saved session ids ranked by use, for the sidebar's "Recent" (last use) and "Frequent" (use
 * count) sections. Ids missing from `sessions` (deleted ones) are dropped, as are entries whose
 * ranking metric is 0. Ties fall back to the other metric, then to the session's place in
 * `sessions`. `min` is the lowest use count kept (ignored for "recent", which only needs one).
 */
export function rankSessionsByUse(
  sessions: Pick<SessionConfig, "id">[],
  usage: SessionUsage = {},
  mode: "recent" | "frequent" = "frequent",
  limit = 5,
  min = 1
): string[] {
  const index = new Map(sessions.map((s, i) => [s.id, i]));
  const primary = (u: { count: number; lastUsed: number }) => (mode === "recent" ? u.lastUsed : u.count);
  const secondary = (u: { count: number; lastUsed: number }) => (mode === "recent" ? u.count : u.lastUsed);
  return Object.entries(usage)
    .filter(([id, u]) => index.has(id) && primary(u) > 0 && (mode === "recent" || u.count >= min))
    .sort((a, b) => {
      const d = primary(b[1]) - primary(a[1]);
      if (d !== 0) return d;
      const d2 = secondary(b[1]) - secondary(a[1]);
      if (d2 !== 0) return d2;
      return (index.get(a[0]) ?? 0) - (index.get(b[0]) ?? 0);
    })
    .slice(0, limit)
    .map(([id]) => id);
}

/** Manual choices take precedence. Fill remaining places with sessions opened at least twice. */
export function frequentSessions<T extends Pick<SessionConfig, "id">>(
  sessions: T[],
  usage: SessionUsage,
  sections: SessionSections
) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const pinned = new Set(Array.isArray(sections.pinned) ? sections.pinned : []);
  const excluded = new Set(Array.isArray(sections.excluded) ? sections.excluded : []);
  const rows: T[] = [];
  for (const id of pinned) {
    const session = byId.get(id);
    if (session) rows.push(session);
  }
  if (rows.length < 5) {
    const candidates = sessions.filter((s) => !pinned.has(s.id) && !excluded.has(s.id));
    for (const id of rankSessionsByUse(candidates, usage, "frequent", 5 - rows.length, 2)) {
      rows.push(byId.get(id)!);
    }
  }
  return { rows, pinned };
}

export function setSessionFrequent(sections: SessionSections, id: string, add: boolean): SessionSections {
  const pinned = (Array.isArray(sections.pinned) ? sections.pinned : []).filter((key) => key !== id);
  const excluded = (Array.isArray(sections.excluded) ? sections.excluded : []).filter((key) => key !== id);
  if (add) pinned.unshift(id);
  else excluded.push(id);
  return { ...sections, pinned, excluded };
}

/**
 * Build WindTerm-compatible hierarchical folder tree where `session.group` uses `>` as path separator
 * (e.g. `"Production>CN-East>Gateways"`). Folders the user created (`folders[path].keep`) show
 * even when empty, unless filtering.
 */
export function buildSessionTree(
  sessions: SessionConfig[],
  filterQuery: string,
  sort: SessionSortMode = "default",
  usage: SessionUsage = {},
  folders: Record<string, SessionFolderMeta> = {}
): SessionTreeNode[] {
  const q = filterQuery.trim().toLowerCase();
  const filtered = q
    ? sessions.filter((s) => {
        const hay = `${s.label} ${s.group} ${s.host} ${s.username} ${s.protocol} ${s.notes ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
    : sessions;

  const root: SessionTreeNode[] = [];
  /** The folder at `segments`, created with its parents when missing. */
  const folderAt = (segments: string[], count: boolean): SessionGroupFolder => {
    let children = root;
    let folder: SessionGroupFolder | undefined;
    let builtPath = "";
    for (const seg of segments) {
      builtPath = builtPath ? `${builtPath}>${seg}` : seg;
      let next = children.find((n): n is SessionGroupFolder => n.kind === "folder" && n.name === seg);
      if (!next) {
        next = { kind: "folder", name: seg, fullPath: builtPath, children: [], sessionCount: 0 };
        children.push(next);
      }
      if (count) next.sessionCount += 1;
      folder = next;
      children = next.children;
    }
    return folder!;
  };
  const segmentsOf = (group: string | undefined) =>
    (group || "")
      .split(">")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

  const rootLeaves: SessionLeafItem[] = [];
  for (const sess of filtered) {
    const segments = segmentsOf(sess.group);
    if (segments.length === 0) rootLeaves.push({ kind: "session", session: sess });
    else folderAt(segments, true).children.push({ kind: "session", session: sess });
  }
  if (!q) {
    for (const [path, meta] of Object.entries(folders)) {
      const segments = segmentsOf(path);
      if (meta.keep && segments.length) folderAt(segments, false);
    }
  }

  return sortSessionTree([...root, ...rootLeaves], sort, usage, folders);
}

/**
 * Groups to pick from in the session form: every group in use and each of its parent
 * folders ("A>B" also offers "A"), normalized to "A>B" and sorted.
 */
export function groupOptions(groups: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const group of groups) {
    const segments = (group || "").split(">").map((part) => part.trim()).filter(Boolean);
    for (let i = 1; i <= segments.length; i++) out.add(segments.slice(0, i).join(">"));
  }
  return [...out].sort((a, b) => a.localeCompare(b, "zh"));
}

/**
 * The options matching what is typed into the group field. Empty input, or input equal to
 * an option (the field's current value), shows everything so the list works as a dropdown.
 */
export function filterGroupOptions(options: string[], typed: string): string[] {
  const q = typed.trim().toLowerCase();
  if (!q || options.some((option) => option.toLowerCase() === q)) return options;
  const starts = options.filter((option) => option.toLowerCase().startsWith(q));
  const contains = options.filter((option) => !option.toLowerCase().startsWith(q) && option.toLowerCase().includes(q));
  return [...starts, ...contains];
}

/** A group path as "A>B" (blanks around the separators dropped). */
export function normalizeGroupPath(group: string | undefined): string {
  return (group || "").split(">").map((part) => part.trim()).filter(Boolean).join(">");
}

/** The parent of "A>B>C" is "A>B"; of a top-level group "". */
export function parentGroup(path: string): string {
  return normalizeGroupPath(path).split(">").slice(0, -1).join(">");
}

/** Last segment of a group path ("A>B" → "B"). */
export function groupName(path: string): string {
  const parts = normalizeGroupPath(path).split(">");
  return parts[parts.length - 1] ?? "";
}

/** `group` is `path` or inside it. */
export function isInGroupPath(group: string | undefined, path: string): boolean {
  const g = normalizeGroupPath(group);
  const p = normalizeGroupPath(path);
  return Boolean(p) && (g === p || g.startsWith(`${p}>`));
}

/** `group` moved from under `from` to under `to` ("" = top level); groups outside `from` stay as they are. */
export function remapGroupPath(group: string | undefined, from: string, to: string): string {
  const g = normalizeGroupPath(group);
  const f = normalizeGroupPath(from);
  if (!isInGroupPath(g, f)) return group ?? "";
  const rest = g.slice(f.length + 1);
  return [normalizeGroupPath(to), rest].filter(Boolean).join(">");
}

/** Keep collapsed descendants with a moved folder. Dissolving it leaves its parent unchanged. */
export function remapCollapsedPaths(paths: string[], from: string, to: string): string[] {
  const retained = to === parentGroup(from) ? paths.filter((path) => path !== from) : paths;
  return [...new Set(retained.map((path) => remapGroupPath(path, from, to)))];
}

/** Why a new group name can't be used, or null. */
export function groupNameError(name: string): "empty" | "separator" | null {
  if (!name.trim()) return "empty";
  if (name.includes(">")) return "separator";
  return null;
}

/** The path of `path` renamed to `name` (same parent). */
export function renamedGroupPath(path: string, name: string): string {
  return [parentGroup(path), name.trim()].filter(Boolean).join(">");
}

/** The path of `path` moved under `parent` ("" = top level), or null when `parent` is the group itself or inside it. */
export function movedGroupPath(path: string, parent: string): string | null {
  const p = normalizeGroupPath(parent);
  if (isInGroupPath(p, path)) return null;
  return [p, groupName(path)].filter(Boolean).join(">");
}

/** Whether a session outside the group `except` already uses `path` or a subgroup of it. */
export function groupExists(sessions: Pick<SessionConfig, "group">[], path: string, except = ""): boolean {
  return sessions.some((s) => isInGroupPath(s.group, path) && !(except && isInGroupPath(s.group, except)));
}

/** Sessions with the group `from` (and its subgroups) moved to `to`; the same array when nothing changes. */
export function moveGroupSessions<T extends Pick<SessionConfig, "group">>(sessions: T[], from: string, to: string): T[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (!isInGroupPath(s.group, from)) return s;
    const group = remapGroupPath(s.group, from, to);
    if (group === s.group) return s;
    changed = true;
    return { ...s, group };
  });
  return changed ? next : sessions;
}

/** Dissolve a group: its sessions and subgroups move up to its parent. */
export function dissolveGroupSessions<T extends Pick<SessionConfig, "group">>(sessions: T[], path: string): T[] {
  return moveGroupSessions(sessions, path, parentGroup(path));
}

/** The sessions left after removing a group with everything in it. */
export function removeGroupSessions<T extends Pick<SessionConfig, "group">>(sessions: T[], path: string): T[] {
  return sessions.filter((s) => !isInGroupPath(s.group, path));
}

export interface GroupTargets {
  sessions: string[];
  groups: string[];
}

/** OneKey targets after a group moved (or was renamed) from `from` to `to`; null when unchanged. */
export function remapTargets(targets: GroupTargets, from: string, to: string): GroupTargets | null {
  if (!targets.groups.some((g) => isInGroupPath(g, from))) return null;
  return { sessions: targets.sessions, groups: [...new Set(targets.groups.map((g) => remapGroupPath(g, from, to)))] };
}

/**
 * OneKey targets after a group was dissolved: the group itself is replaced by the sessions
 * it covered (they now sit in its parent, which the target must not take in whole), its
 * subgroups follow them up. `sessions` is the list before dissolving. null when unchanged.
 */
export function dissolveTargets(targets: GroupTargets, sessions: Pick<SessionConfig, "id" | "group">[], path: string): GroupTargets | null {
  const p = normalizeGroupPath(path);
  if (!targets.groups.some((g) => isInGroupPath(g, p))) return null;
  const covered = targets.groups.some((g) => normalizeGroupPath(g) === p)
    ? sessions.filter((s) => isInGroupPath(s.group, p)).map((s) => s.id)
    : [];
  const parent = parentGroup(p);
  const groups = targets.groups.filter((g) => normalizeGroupPath(g) !== p).map((g) => remapGroupPath(g, p, parent));
  return { sessions: [...new Set([...targets.sessions, ...covered])], groups: [...new Set(groups)] };
}

/** OneKey targets after a group was removed with its sessions; null when unchanged. */
export function removeTargets(targets: GroupTargets, removedIds: Set<string>, path: string): GroupTargets | null {
  const groups = targets.groups.filter((g) => !isInGroupPath(g, path));
  const ids = targets.sessions.filter((id) => !removedIds.has(id));
  if (groups.length === targets.groups.length && ids.length === targets.sessions.length) return null;
  return { sessions: ids, groups };
}
