// Entry point of the API importers. Only the format detection and the curl check are loaded
// eagerly; every importer (and the YAML / GraphQL libraries some of them use) is a separate chunk
// loaded with `import()` when an import actually runs.

import type { ImportedCollection, ImportedRequest, ImportFile } from "./types";
import { detectImportFormat, detectTextFormat, type ImportFormat } from "./detect";

export type { ImportedCollection, ImportedFolder, ImportedGlobal, ImportedItem, ImportedRequest, ImportedSecret, ImportFile } from "./types";
export type { ImportFormat } from "./detect";
export { detectImportFormat, detectTextFormat, looksLikeGrpcurl, looksLikeWebsocat } from "./detect";
export { looksLikeCurl } from "./curlDetect";

export type ImportResult =
  | { kind: "collection"; format: ImportFormat; collection: ImportedCollection }
  | { kind: "request"; format: ImportFormat; item: ImportedRequest; warnings: string[] };

export interface ImportOptions {
  /** Skip detection. */
  format?: ImportFormat;
  /** Collection name for formats that do not carry one (.http, HAR, GraphQL). */
  name?: string;
  /** GraphQL: endpoint written into the generated requests. */
  graphqlUrl?: string;
  /** OpenAPI: folders by tag (default) or by path. */
  groupBy?: "tags" | "path";
  /** Postman: keep `pm.*` scripts untranslated. */
  preserveScripts?: boolean;
  /** .proto: server address written into the generated requests. */
  grpcUrl?: string;
  /** .proto: compiles the files (the backend's `api_proto_describe`). */
  protoDescribe?: (files: ImportFile[]) => Promise<import("./proto").ProtoDescription>;
}

const single = (files: ImportFile[]): string => {
  if (files.length !== 1) throw new Error("一次只能导入一个文件");
  return files[0].text;
};

/** Imports a set of files (a dropped directory, or one or more files). */
export const importFiles = async (files: ImportFile[], options: ImportOptions = {}): Promise<ImportResult> => {
  const format = options.format ?? detectImportFormat(files);
  if (!format) throw new Error("无法识别的导入格式");
  switch (format) {
    case "curl":
    case "grpcurl":
    case "websocat": {
      const text = single(files);
      const warnings: string[] = [];
      if (format === "curl") {
        const { curlToRequest } = await import("./curl");
        return { kind: "request", format, item: curlToRequest(text, warnings), warnings };
      }
      const commands = await import("./commands");
      const item = format === "grpcurl" ? commands.grpcurlToRequest(text, warnings) : commands.websocatToRequest(text, warnings);
      return { kind: "request", format, item, warnings };
    }
    case "postman": {
      const { postmanFilesToCollection } = await import("./postman");
      return { kind: "collection", format, collection: postmanFilesToCollection(files, { preserveScripts: options.preserveScripts }) };
    }
    case "postman-v3": {
      const { postmanV3ToCollection } = await import("./postmanV3");
      return { kind: "collection", format, collection: postmanV3ToCollection(files, { preserveScripts: options.preserveScripts }) };
    }
    case "reqable": {
      const { reqableToCollection } = await import("./reqable");
      return { kind: "collection", format, collection: reqableToCollection(single(files)) };
    }
    case "openapi": {
      const { openApiToCollection } = await import("./openapi");
      return { kind: "collection", format, collection: openApiToCollection(single(files), { groupBy: options.groupBy }) };
    }
    case "insomnia": {
      const { insomniaToCollection } = await import("./insomnia");
      return { kind: "collection", format, collection: insomniaToCollection(single(files)) };
    }
    case "bruno": {
      const { bruToCollection } = await import("./bru");
      return { kind: "collection", format, collection: bruToCollection(files) };
    }
    case "har": {
      const { harToCollection } = await import("./har");
      return { kind: "collection", format, collection: harToCollection(single(files), { name: options.name }) };
    }
    case "http": {
      const { httpFilesToCollection } = await import("./httpFile");
      return { kind: "collection", format, collection: httpFilesToCollection(files, { name: options.name }) };
    }
    case "graphql": {
      const { graphqlSchemaToCollection } = await import("./graphql");
      return { kind: "collection", format, collection: graphqlSchemaToCollection(single(files), { name: options.name, url: options.graphqlUrl }) };
    }
    case "opencollection": {
      const { openCollectionBundleToCollection } = await import("./openCollection");
      return { kind: "collection", format, collection: openCollectionBundleToCollection(single(files)) };
    }
    case "proto": {
      if (!options.protoDescribe) throw new Error("无法编译 .proto 文件");
      const protos = files.filter((f) => /\.proto$/i.test(f.path) || files.length === 1);
      if (!protos.length) throw new Error("没有 .proto 文件");
      const { protoToCollection } = await import("./proto");
      return { kind: "collection", format, collection: protoToCollection(protos, await options.protoDescribe(protos), { name: options.name, url: options.grpcUrl }) };
    }
  }
};

/** Imports pasted text (a curl / grpcurl / websocat command or the contents of one file). */
export const importText = async (text: string, options: ImportOptions = {}): Promise<ImportResult> => {
  const format = options.format ?? detectTextFormat(text);
  if (!format) throw new Error("无法识别的导入格式");
  const name = format === "http" ? "requests.http" : format === "bruno" ? "request.bru" : format === "proto" ? "pasted.proto" : "pasted";
  return importFiles([{ path: name, text }], { ...options, format });
};
