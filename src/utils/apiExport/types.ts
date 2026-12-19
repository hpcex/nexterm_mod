// Inputs of the exporters. Request-level exporters (code snippets, commands) take a request the
// backend has already resolved (variables, auth, inherited headers); collection-level exporters
// take the collection files as they are (`{{vars}}` kept).

import type { ImportedCollection } from "../apiImport/types";

export interface PreparedRequest {
  method: string;
  /** Fully resolved, including the query. */
  url: string;
  headers: { name: string; value: string }[];
  body:
    | { kind: "none" }
    | { kind: "text"; text: string }
    | { kind: "base64"; data: string }
    | { kind: "form"; fields: { name: string; value: string }[] }
    | { kind: "multipart"; parts: ({ name: string; value: string; contentType?: string } | { name: string; filePath: string; contentType?: string })[] }
    | { kind: "file"; filePath: string };
}

export interface PreparedGrpc {
  url: string;
  /** `pkg.Service/Method` */
  method: string;
  metadata: { name: string; value: string }[];
  /** JSON messages */
  messages: string[];
  protoFiles: string[];
  importPaths: string[];
  plaintext: boolean;
  insecure: boolean;
}

export interface PreparedWebSocket {
  url: string;
  headers: { name: string; value: string }[];
  messages: string[];
}

/** A collection as the importers produce it / as the files hold it. */
export type CollectionData = Pick<ImportedCollection, "name" | "root" | "items" | "environments"> & {
  /** Ancestor folder.yml files, through the selected folder, for a scoped export. */
  ancestors?: Record<string, unknown>[];
};

export interface HarEntryInput {
  request: PreparedRequest;
  response?: {
    status: number;
    statusText: string;
    headers: { name: string; value: string }[];
    bodyText?: string;
    bodyBase64?: string;
    timeMs: number;
    /** ISO 8601 */
    startedAt: string;
  };
}
