// Entry point of the API exporters. The request-level ones (code snippets, commands) are small and
// loaded eagerly; the collection-level ones are separate chunks (the bundled OpenCollection one
// pulls in the YAML library).

import type { ImportedSecret } from "../apiImport/types";
import type { CollectionData, HarEntryInput } from "./types";

export type { CollectionData, HarEntryInput, PreparedGrpc, PreparedRequest, PreparedWebSocket } from "./types";
export { effectiveAuth, preparedFromRequest, preparedGrpcFromRequest, preparedWebSocketFromRequest, type PrepareContext } from "./prepare";
export {
  SNIPPET_LANGUAGES,
  toCurl,
  toCurlCmd,
  toGoNetHttp,
  toGrpcurl,
  toJavaScriptFetch,
  toPowerShell,
  toPythonRequests,
  toSnippet,
  toWebsocat,
  type SnippetLanguage,
} from "./snippets";

export type CollectionExportFormat = "postman" | "reqable" | "http" | "opencollection";

export interface ExportedFile {
  /** Suggested file name. */
  name: string;
  text: string;
}

export interface CollectionExport {
  files: ExportedFile[];
  warnings: string[];
}

const safeFileName = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "collection";

/** Exports a collection; Postman gives the collection plus one file per environment. */
export const exportCollection = async (
  format: CollectionExportFormat,
  col: CollectionData,
  options: { secrets?: ImportedSecret[] } = {},
): Promise<CollectionExport> => {
  const base = safeFileName(col.name);
  switch (format) {
    case "postman": {
      const { toPostmanCollection } = await import("./postman");
      const { collection, environments, warnings } = toPostmanCollection(col, options);
      return {
        files: [
          { name: `${base}.postman_collection.json`, text: JSON.stringify(collection, null, 2) },
          ...environments.map((env) => ({ name: `${safeFileName(String(env.name))}.postman_environment.json`, text: JSON.stringify(env, null, 2) })),
        ],
        warnings,
      };
    }
    case "reqable": {
      const { toReqableCollection } = await import("./reqable");
      const { collection, warnings } = toReqableCollection(col);
      return { files: [{ name: `${base}.reqable_collection.json`, text: JSON.stringify(collection, null, 2) }], warnings };
    }
    case "http": {
      const { toHttpFile } = await import("./httpFile");
      const { text, warnings } = toHttpFile(col);
      return { files: [{ name: `${base}.http`, text }], warnings };
    }
    case "opencollection": {
      const { stringifyOpenCollectionBundle } = await import("./openCollection");
      return { files: [{ name: `${base}.yml`, text: stringifyOpenCollectionBundle(col) }], warnings: [] };
    }
  }
};

/** Exports sent requests (with their responses) as a HAR file. */
export const exportHar = async (entries: HarEntryInput[]): Promise<ExportedFile> => {
  const { stringifyHar } = await import("./har");
  return { name: "requests.har", text: stringifyHar(entries) };
};
