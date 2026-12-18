// Guesses which importer a pasted text or a set of dropped files needs. Kept free of the YAML and
// GraphQL libraries so it can run before the importer chunk is loaded.

import type { ImportFile } from "./types";
import { looksLikeCurl } from "./curlDetect";
import { isObj, parseJson } from "./util";

export type ImportFormat =
  | "curl"
  | "grpcurl"
  | "websocat"
  | "postman"
  | "postman-v3"
  | "reqable"
  | "openapi"
  | "insomnia"
  | "bruno"
  | "har"
  | "http"
  | "graphql"
  | "opencollection"
  | "proto";

/** A grpcurl command, possibly fed by `echo ... |` (for "open in API" from the terminal). */
export const looksLikeGrpcurl = (t: string): boolean => /^\s*(?:\$\s+)?(?:[^|\n]+\|\s*)?grpcurl(?:\.exe)?\s/i.test(t);
/** A websocat command, possibly fed by `echo ... |`. */
export const looksLikeWebsocat = (t: string): boolean => /^\s*(?:\$\s+)?(?:[^|\n]+\|\s*)?websocat(?:\.exe)?\s/i.test(t);

const jsonFormat = (doc: unknown): ImportFormat | null => {
  if (!isObj(doc)) return null;
  const c = isObj(doc.collection) && isObj(doc.collection.info) ? doc.collection : doc;
  if (isObj(c.info) && /schema\.(?:get)?postman\.com/.test(String(c.info.schema ?? "")) && Array.isArray(c.item)) return "postman";
  if (isObj(c.info) && "_postman_id" in c.info && Array.isArray(c.item)) return "postman";
  if (Array.isArray(doc.values) && (doc._postman_variable_scope === "environment" || doc._postman_variable_scope === "globals")) return "postman";
  if (doc.$kind === "collection") return "postman-v3";
  if (isObj(doc.log) && Array.isArray(doc.log.entries)) return "har";
  if ((doc._type === "export" && Array.isArray(doc.resources)) || String(doc.type ?? "").startsWith("collection.insomnia.rest/")) return "insomnia";
  if ((typeof doc.openapi === "string" || doc.swagger !== undefined) && isObj(doc.paths)) return "openapi";
  if (isObj(doc.__schema) || (isObj(doc.data) && isObj(doc.data.__schema))) return "graphql";
  if (doc.type === "collection" && typeof doc.version === "string" && typeof doc.info === "string" && Array.isArray(doc.items)) return "reqable";
  if (typeof doc.opencollection === "string") return "opencollection";
  if (doc.type === "collection" && typeof doc.name === "string" && "version" in doc) return "bruno";
  return null;
};

const yamlFormat = (text: string): ImportFormat | null => {
  if (/^\s*["']?openapi["']?\s*:\s*["']?3/m.test(text) || /^\s*["']?swagger["']?\s*:\s*["']?2/m.test(text)) return "openapi";
  if (/^type\s*:\s*["']?collection\.insomnia\.rest\//m.test(text)) return "insomnia";
  if (/^["']?\$kind["']?\s*:/m.test(text)) return "postman-v3";
  if (/^opencollection\s*:/m.test(text)) return "opencollection";
  return null;
};

/** A `.proto` file: a `syntax` line, or a service with rpc methods. */
export const looksLikeProto = (t: string): boolean =>
  /^\s*syntax\s*=\s*["']proto[23]["']\s*;/m.test(t) || (/^\s*service\s+\w+\s*\{/m.test(t) && /\brpc\s+\w+\s*\(/.test(t));

/** The format of pasted text (a command, or the contents of one file). */
export const detectTextFormat = (text: string): ImportFormat | null => {
  const t = text.replace(/^﻿/, "").trim();
  if (!t) return null;
  if (looksLikeCurl(t)) return "curl";
  if (looksLikeGrpcurl(t)) return "grpcurl";
  if (looksLikeWebsocat(t)) return "websocat";
  if (/^[{[]/.test(t)) {
    const f = jsonFormat(parseJson(t));
    if (f) return f;
  }
  const y = yamlFormat(t);
  if (y) return y;
  if (/^meta\s*\{/m.test(t) && /^\s+name\s*:/m.test(t)) return "bruno";
  if (/^\s*(?:schema|type|extend\s+type)\s+\w*\s*\{/m.test(t) && /\btype\s+(?:Query|Mutation)\b|\bschema\s*\{/.test(t)) return "graphql";
  if (looksLikeProto(t)) return "proto";
  if (/^###/m.test(t) || /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(?:https?:\/\/|\{\{|\/)\S*/m.test(t)) return "http";
  return null;
};

/** The format of a set of files (a directory or several dropped files). */
export const detectImportFormat = (files: ImportFile[]): ImportFormat | null => {
  if (!files.length) return null;
  const paths = files.map((f) => f.path.replace(/\\/g, "/"));
  if (paths.some((p) => /(^|\/)bruno\.json$/i.test(p)) || paths.some((p) => /\.bru$/i.test(p))) return "bruno";
  if (paths.some((p) => /\.request\.ya?ml$/i.test(p) || /(^|\/)\.resources\/definition\.ya?ml$/i.test(p))) return "postman-v3";
  if (paths.some((p) => /\.(http|rest)$/i.test(p))) return "http";
  if (paths.some((p) => /\.har$/i.test(p))) return "har";
  if (paths.some((p) => /\.(graphql|graphqls|gql)$/i.test(p))) return "graphql";
  if (paths.some((p) => /\.proto$/i.test(p))) return "proto";
  // Otherwise by content: the first file that is recognised (collections before environments).
  const found = files.map((f) => detectTextFormat(f.text)).filter((f): f is ImportFormat => !!f);
  return found[0] ?? null;
};
