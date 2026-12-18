// Walks a collection's items with the request defaults (headers, auth, variables, scripts) that
// apply to each of them.

import type { ImportedItem } from "../apiImport/types";
import type { CollectionData } from "./types";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
export const s = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));

/** A variable value: a string, or Bruno's typed `{ type, data }`. */
export const variableValue = (v: unknown): string => (isObj(v) && "data" in v ? s(v.data) : s(v));

export interface WalkedRequest {
  /** Folder names from the collection root. */
  path: string[];
  name: string;
  json: Obj;
  /** `request` blocks of opencollection.yml and the enclosing folder.yml files, outermost first. */
  defaults: Obj[];
}

const requestOf = (o: unknown): Obj | undefined => (isObj(o) && isObj(o.request) ? o.request : undefined);

export const walkRequests = (col: CollectionData): WalkedRequest[] => {
  const out: WalkedRequest[] = [];
  const rootDefaults = requestOf(col.root);
  const visit = (items: ImportedItem[], path: string[], defaults: Obj[]) => {
    for (const item of items) {
      if (item.kind === "folder") {
        const fd = requestOf(item.folder);
        visit(item.items, [...path, item.name], fd ? [...defaults, fd] : defaults);
      } else {
        out.push({ path, name: item.name, json: item.json, defaults });
      }
    }
  };
  visit(col.items, [], rootDefaults ? [rootDefaults] : []);
  return out;
};

/** The request kind of a request file. */
export const requestKind = (json: Obj): "http" | "graphql" | "grpc" | "websocket" | "other" => {
  const info = isObj(json.info) ? json.info : {};
  const t = s(info.type);
  if (t === "http" || t === "graphql" || t === "grpc" || t === "websocket") return t;
  for (const k of ["http", "graphql", "grpc", "websocket"] as const) if (isObj(json[k])) return k;
  return "other";
};

export const randomId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
};
