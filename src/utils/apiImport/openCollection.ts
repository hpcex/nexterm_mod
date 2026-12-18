// A single-file (bundled) OpenCollection -> the interchange shape: nested `items` become folders
// and request files, `config.environments` become environment files.

import { parse as parseYaml } from "yaml";
import type { ImportedCollection, ImportedItem, ImportedSecret } from "./types";
import { asArray, isObj, parseJson, str, type Obj } from "./util";

const REQUEST_TYPES = ["http", "graphql", "grpc", "websocket"];

const itemOf = (raw: Obj, warnings: string[]): ImportedItem | null => {
  const info = isObj(raw.info) ? raw.info : {};
  const name = str(info.name) || "Untitled";
  if (info.type === "folder" || Array.isArray(raw.items)) {
    const { items, ...folder } = raw;
    return { kind: "folder", name, folder, items: asArray<Obj>(items).filter(isObj).map((i) => itemOf(i, warnings)).filter((i): i is ImportedItem => !!i) };
  }
  const type = str(info.type) || REQUEST_TYPES.find((t) => isObj(raw[t])) || "";
  if (!REQUEST_TYPES.includes(type) && type !== "app") {
    warnings.push(`条目“${name}”的类型 ${type || "未知"} 不支持，已跳过。`);
    return null;
  }
  return { kind: "request", name, json: raw };
};

export const isOpenCollectionBundle = (doc: unknown): boolean => isObj(doc) && typeof doc.opencollection === "string" && (doc.bundled === true || Array.isArray(doc.items));

export const openCollectionBundleToCollection = (input: string | unknown): ImportedCollection => {
  const doc = typeof input === "string" ? (/^\s*\{/.test(input) ? parseJson(input) : parseYaml(input.replace(/^﻿/, ""))) : input;
  if (!isObj(doc) || typeof doc.opencollection !== "string") throw new Error("不是 OpenCollection 文件");
  if (!/^1\./.test(doc.opencollection)) throw new Error(`不支持 OpenCollection ${doc.opencollection}`);
  const warnings: string[] = [];
  const { items, ...rest } = doc;
  const root: Obj = { ...rest, bundled: false };
  const environments: ImportedCollection["environments"] = [];
  const secrets: ImportedSecret[] = [];
  if (isObj(root.config) && Array.isArray(root.config.environments)) {
    const { environments: envs, ...config } = root.config;
    for (const env of asArray<Obj>(envs).filter(isObj)) {
      const name = str(env.name) || "Untitled Environment";
      // A bundle may carry secret values; keep them out of the environment file.
      const variables = asArray<Obj>(env.variables).map((v) => {
        if (isObj(v) && v.secret === true && v.value !== undefined) {
          if (str(v.value)) secrets.push({ environment: name, name: str(v.name), value: str(v.value) });
          const { value: _v, ...secret } = v;
          void _v;
          return secret;
        }
        return v;
      });
      environments.push({ name, json: { ...env, name, ...(Array.isArray(env.variables) ? { variables } : {}) } });
    }
    if (Object.keys(config).length) root.config = config;
    else delete root.config;
  }
  const info = isObj(root.info) ? root.info : {};
  return {
    name: str(info.name) || "Untitled Collection",
    root,
    items: asArray<Obj>(items).filter(isObj).map((i) => itemOf(i, warnings)).filter((i): i is ImportedItem => !!i),
    environments,
    secrets,
    warnings,
  };
};
