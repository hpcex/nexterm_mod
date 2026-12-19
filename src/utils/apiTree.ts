// The collection tree of the API workbench: search, lookups, path changes after rename / move,
// and where a drag and drop puts an item (`api_move` counts the index among siblings of the same
// kind: folders among folders, requests among requests).

import type { ApiItemKind, ApiTreeNode } from "../types/api";

export const REQUEST_KINDS: ApiItemKind[] = ["http", "graphql", "grpc", "websocket"];

export function isRequestKind(kind: ApiItemKind): boolean {
  return REQUEST_KINDS.includes(kind);
}

/** The folder holding a path ("" for the collection root). */
export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** The folders above a path, outermost first ("a/b/r.yml" → ["a", "a/b"]). */
export function folderChain(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

export function findNode(tree: ApiTreeNode, path: string): ApiTreeNode | null {
  if (tree.path === path) return tree;
  for (const c of tree.children ?? []) {
    if (c.path === path) return c;
    if (c.kind === "folder" && path.startsWith(`${c.path}/`)) return findNode(c, path);
  }
  return null;
}

/** Every request in the tree, depth first. */
export function allRequests(tree: ApiTreeNode): ApiTreeNode[] {
  const out: ApiTreeNode[] = [];
  const walk = (n: ApiTreeNode) => {
    for (const c of n.children ?? []) {
      if (c.kind === "folder") walk(c);
      else out.push(c);
    }
  };
  walk(tree);
  return out;
}

/**
 * The tree with only what matches `query` (name, method, tag or path; every word must match)
 * and the folders leading to it. A matching folder keeps all of its content.
 */
export function filterTree(tree: ApiTreeNode, query: string): ApiTreeNode | null {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return tree;
  const matches = (n: ApiTreeNode) => {
    const text = [n.name, n.method ?? "", n.path, ...(n.tags ?? []).map((t) => `#${t} ${t}`)].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const walk = (n: ApiTreeNode, root: boolean): ApiTreeNode | null => {
    if (!root && matches(n)) return n;
    if (n.kind !== "folder") return null;
    const children = (n.children ?? []).map((c) => walk(c, false)).filter((c): c is ApiTreeNode => Boolean(c));
    return children.length || root ? { ...n, children } : null;
  };
  return walk(tree, true);
}

/** A path after `from` became `to` (itself, or something inside a renamed / moved folder). */
export function remapPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  if (from && path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  return path;
}

/** Whether `path` is `folder` or inside it. */
export function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

export type DropPosition = "before" | "after" | "inside";

/**
 * Where dropping `dragged` on `target` puts it: the folder and the index among the siblings of
 * its own kind there (without itself). Null when the drop is not allowed (onto itself or into
 * its own subfolder).
 */
export function dropTarget(tree: ApiTreeNode, dragged: ApiTreeNode, target: ApiTreeNode, position: DropPosition): { parent: string; index: number } | null {
  const draggedFolder = dragged.kind === "folder";
  if (target.path === dragged.path) return null;
  const parent = position === "inside" ? target.path : parentPath(target.path);
  if (draggedFolder && isInside(parent, dragged.path)) return null;
  const parentNode = parent === tree.path ? tree : findNode(tree, parent);
  if (!parentNode || parentNode.kind !== "folder") return null;
  const siblings = (parentNode.children ?? []).filter((c) => (c.kind === "folder") === draggedFolder && c.path !== dragged.path);
  if (position === "inside") return { parent, index: siblings.length };
  const targetFolder = target.kind === "folder";
  if (targetFolder !== draggedFolder) {
    // Folders are listed before requests: a request dropped by a folder goes first among the
    // requests, a folder dropped by a request goes last among the folders.
    return { parent, index: draggedFolder ? siblings.length : 0 };
  }
  const at = siblings.findIndex((c) => c.path === target.path);
  return { parent, index: at < 0 ? siblings.length : position === "after" ? at + 1 : at };
}

/** The drop position from the pointer's place in a row (folders take drops in their middle). */
export function dropPositionAt(offsetY: number, height: number, folder: boolean): DropPosition {
  const f = height > 0 ? offsetY / height : 0.5;
  if (folder) return f < 0.25 ? "before" : f > 0.75 ? "after" : "inside";
  return f < 0.5 ? "before" : "after";
}
