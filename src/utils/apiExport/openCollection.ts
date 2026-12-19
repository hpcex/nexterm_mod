// Collection -> single-file OpenCollection (`bundled: true`): folders nest their items, the
// environments move into `config.environments`. Keys come in the order Bruno's bundled export
// writes them (@usebruno/converters `brunoToOpenCollection`): opencollection, info, config,
// items, request, docs, bundled, extensions.

import { stringify } from "yaml";
import type { ImportedItem, ImportedSecret } from "../apiImport/types";
import type { CollectionData } from "./types";
import { arr, isObj, type Obj } from "./walk";

export const YAML_OPTIONS = { lineWidth: 0, indent: 2, minContentWidth: 0, defaultStringType: "PLAIN" } as const;

const bundleItem = (item: ImportedItem): Obj => {
  if (item.kind === "request") return item.json;
  const folder: Obj = isObj(item.folder) ? { ...item.folder } : { info: { name: item.name, type: "folder" } };
  folder.items = item.items.map(bundleItem);
  return folder;
};

export interface BundleOptions {
  /** Write secret values into the environments (off by default: secrets stay out of files). */
  secrets?: ImportedSecret[];
}

export const toOpenCollectionBundle = (col: CollectionData, options: BundleOptions = {}): Obj => {
  const root = isObj(col.root) ? col.root : {};
  const environments = col.environments.map((env) => {
    if (!options.secrets?.length) return env.json;
    const variables = arr(env.json.variables).map((v) => {
      if (v.secret !== true) return v;
      const value = options.secrets!.find((x) => x.environment === env.name && x.name === v.name)?.value;
      return value === undefined ? v : { ...v, value };
    });
    return { ...env.json, variables };
  });
  const config: Obj = isObj(root.config) ? { ...root.config } : {};
  if (environments.length) config.environments = environments;
  const items = col.items.map(bundleItem);

  const out: Obj = { opencollection: root.opencollection ?? "1.0.0", info: root.info ?? { name: col.name } };
  if (Object.keys(config).length) out.config = config;
  if (items.length) out.items = items;
  for (const key of ["request", "docs"]) if (root[key] !== undefined) out[key] = root[key];
  out.bundled = true;
  if (root.extensions !== undefined && !(isObj(root.extensions) && !Object.keys(root.extensions).length)) out.extensions = root.extensions;
  // Anything else the root file carries stays (OpenCollection files keep unknown keys).
  for (const [key, value] of Object.entries(root)) if (!(key in out) && key !== "config" && key !== "extensions" && key !== "bundled") out[key] = value;
  return out;
};

export const stringifyOpenCollectionBundle = (col: CollectionData, options: BundleOptions = {}): string =>
  stringify(toOpenCollectionBundle(col, options), YAML_OPTIONS);
