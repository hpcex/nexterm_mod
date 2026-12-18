// `.proto` files -> a collection with one gRPC request per method (Issue #34: "按服务和方法生成
// gRPC 请求和示例消息"). Compiling needs protox, so the services, methods and example messages
// come from the backend (`api_proto_describe`); this turns that description into the collection:
// the files are copied under `protos/<name>/` and listed in `config.protobuf` (proto files and
// import paths), each request names its file in `protoFilePath`, and a collection with several
// services gets a folder per service.

import type { ImportedCollection, ImportedItem, ImportFile } from "./types";

/** What `api_proto_describe` returns (`ApiProtoImport` in types/api.ts). */
export interface ProtoDescription {
  services: {
    name: string;
    description?: string;
    file: string;
    methods: { name: string; path: string; kind: string; inputType: string; outputType: string; description?: string; example: string }[];
  }[];
  protoFiles: string[];
  importPaths: string[];
}

export interface ProtoImportOptions {
  /** Collection name (default: the only service's name, else "gRPC"). */
  name?: string;
  /** Server address written into the requests. */
  url?: string;
}

export const DEFAULT_GRPC_URL = "grpc://localhost:50051";

const shortName = (full: string): string => full.split(".").pop() || full;

/** A directory name from free text (the collection name). */
export const protoDirName = (name: string): string =>
  name
    .trim()
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60) || "protos";

const norm = (p: string): string =>
  p
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s && s !== ".")
    .join("/");

const join = (base: string, rel: string): string => (rel ? `${base}/${rel}` : base);

/** The collection for `.proto` `files` described as `desc`. */
export const protoToCollection = (files: ImportFile[], desc: ProtoDescription, options: ProtoImportOptions = {}): ImportedCollection => {
  if (!desc.services.length) throw new Error("这些 .proto 文件里没有 service 定义");
  const name = options.name?.trim() || (desc.services.length === 1 ? shortName(desc.services[0].name) : "gRPC");
  const base = `protos/${protoDirName(name)}`;
  const url = options.url?.trim() || DEFAULT_GRPC_URL;
  const request = (svc: ProtoDescription["services"][number], m: ProtoDescription["services"][number]["methods"][number], seq: number): ImportedItem => {
    const json: Record<string, unknown> = {
      info: { name: m.name, type: "grpc", seq },
      grpc: {
        url,
        method: m.path,
        methodType: m.kind,
        protoFilePath: join(base, norm(svc.file)),
        message: [{ title: "message 1", message: m.example || "{}" }],
        auth: "inherit",
      },
    };
    if (m.description) json.docs = m.description;
    return { kind: "request", name: m.name, json };
  };
  const items: ImportedItem[] =
    desc.services.length === 1
      ? desc.services[0].methods.map((m, i) => request(desc.services[0], m, i + 1))
      : desc.services.map((svc, i) => ({
          kind: "folder" as const,
          name: shortName(svc.name),
          folder: { info: { name: shortName(svc.name), type: "folder", seq: i + 1 }, request: { auth: "inherit" }, ...(svc.description ? { docs: svc.description } : {}) },
          items: svc.methods.map((m, j) => request(svc, m, j + 1)),
        }));
  return {
    name,
    root: {
      config: {
        protobuf: {
          protoFiles: desc.protoFiles.map((p) => ({ type: "file", path: join(base, norm(p)) })),
          importPaths: desc.importPaths.map((p) => ({ path: join(base, norm(p)) })),
        },
      },
    },
    items,
    environments: [],
    secrets: [],
    warnings: [],
    files: files.filter((f) => /\.proto$/i.test(f.path) || files.length === 1).map((f) => ({ path: join(base, norm(f.path)), text: f.text })),
  };
};
