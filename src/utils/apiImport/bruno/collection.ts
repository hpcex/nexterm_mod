// A Bruno-model collection -> the interchange shape the backend writes as OpenCollection files,
// following what Bruno does when it imports a collection (bruno-electron
// `renderer:import-collection` with the yml format).

import type { ImportedCollection, ImportedGlobal, ImportedItem, ImportedSecret } from "../types";
import { importedBrunoConfig, type BCollection, type BItem } from "./model";
import { collectionToOc, environmentToOc, folderToOc, requestToOc } from "./toOpenCollection";

/** Numbers items without a `seq` by their position among their siblings, recursively. */
export const assignSeq = (items: BItem[]): BItem[] => {
  items.forEach((item, i) => {
    if (item.seq === undefined || item.seq === null) item.seq = i + 1;
    if (item.items) assignSeq(item.items);
  });
  return items;
};

const toImportedItem = (item: BItem): ImportedItem => {
  if (item.type === "folder") {
    const root = item.root || {};
    const folder = folderToOc({ ...root, meta: { ...root.meta, name: root.meta?.name || item.name, seq: item.seq } }, item.name);
    return { kind: "folder", name: item.name, folder, items: (item.items || []).map(toImportedItem) };
  }
  return { kind: "request", name: item.name, json: requestToOc(item) };
};

export const brunoItemToImported = (item: BItem): ImportedItem => toImportedItem(item);

export interface BrunoImportExtras {
  warnings?: string[];
  secrets?: ImportedSecret[];
  globals?: ImportedGlobal[];
}

export const brunoToImported = (col: BCollection, extras: BrunoImportExtras = {}): ImportedCollection => {
  const config = { ...importedBrunoConfig(col.name), ...col.brunoConfig, name: col.name };
  const secrets: ImportedSecret[] = [...(extras.secrets || [])];
  const environments = col.environments.map((env) => {
    for (const v of env.variables) {
      if (v.secret === true && v.value !== undefined && v.value !== null && String(v.value) !== "") {
        secrets.push({ environment: env.name, name: v.name, value: typeof v.value === "string" ? v.value : JSON.stringify(v.value) });
      }
    }
    return { name: env.name, json: environmentToOc(env) };
  });
  const out: ImportedCollection = {
    name: col.name,
    root: collectionToOc(col.root, config),
    items: assignSeq(col.items).map(toImportedItem),
    environments,
    secrets,
    warnings: [...new Set(extras.warnings || [])],
  };
  if (extras.globals?.length) out.globals = extras.globals;
  return out;
};
