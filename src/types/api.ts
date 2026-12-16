/**
 * Types of the API workbench (protocol "api", Issue #34), matching the Rust side:
 * `crates/nexterm-api` (collection snapshot, run summary, timeline) and `src-tauri/src/api`
 * (commands). Collection files themselves are OpenCollection JSON (`ApiJson`), edited as plain
 * objects and merged into the YAML on disk by the backend.
 */

export type ApiJson = Record<string, unknown>;

export type ApiItemKind = "folder" | "http" | "graphql" | "grpc" | "websocket" | "script" | "app" | "unknown";

export interface ApiTreeNode {
  kind: ApiItemKind;
  /** Folder: its directory; anything else: its file (relative, `/` separators). */
  path: string;
  name: string;
  seq?: number;
  /** HTTP / GraphQL method, or the gRPC method type. */
  method?: string;
  tags?: string[];
  /** The file could not be read. */
  error?: string;
  children?: ApiTreeNode[];
}

export interface ApiEnvSummary {
  name: string;
  path: string;
  color?: string;
  error?: string;
}

/** `nexterm.json` of a collection: Nexterm's settings shared with the team. */
export interface ApiNextermSettings {
  protectedEnvironments?: string[];
  /** Accept any TLS certificate ("忽略证书错误"). */
  insecureTls?: boolean;
  /** A CA certificate file (relative to the collection) to trust. */
  caCertificate?: string;
  [key: string]: unknown;
}

export interface ApiSnapshot {
  root: string;
  name: string;
  tree: ApiTreeNode;
  environments: ApiEnvSummary[];
  settings: ApiNextermSettings;
  error?: string;
  readOnly: boolean;
}

export interface ApiOpenInfo {
  root: string;
  /** `id:<collection id>` or `path:<folder>`: key of local state (secrets, selected environment). */
  key: string;
  /** In Nexterm's data folder (synced) rather than a folder of the user's. */
  managed: boolean;
  /** The built-in drafts collection (quick connect). */
  drafts: boolean;
  snapshot: ApiSnapshot;
}

export interface ApiFileContent {
  json: ApiJson;
  hash: string;
}

export interface ApiTimings {
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  sendMs: number;
  waitMs: number;
  downloadMs: number;
  totalMs: number;
}

export interface ApiCertInfo {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  serial: string;
  dnsNames: string[];
  sha256: string;
}

export interface ApiTlsInfo {
  alpn?: string;
  certificate?: ApiCertInfo;
  insecure: boolean;
}

/** One request / response on the wire (a hop of a redirect or authentication). */
export interface ApiExchange {
  method: string;
  url: string;
  httpVersion: string;
  requestHeaders: [string, string][];
  requestBodySize: number;
  status: number;
  statusText: string;
  responseHeaders: [string, string][];
  remoteAddr?: string;
  route: string;
  tls?: ApiTlsInfo;
  reusedConnection: boolean;
  timings: ApiTimings;
  followedBy?: "redirect" | "auth";
}

/** The request as sent (`PreparedRequest` of the exporters). */
export interface ApiRequestView {
  method: string;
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

export interface ApiRunSummary {
  request?: ApiRequestView;
  status?: number;
  statusText: string;
  httpVersion: string;
  headers: [string, string][];
  timeline: ApiExchange[];
  totalMs: number;
  bodySize: number;
  wireSize: number;
  unresolved: string[];
  error?: string;
  url: string;
}

export interface ApiSendResult {
  /** Fetch the body with `apiBackend.responseBody`. */
  responseId?: string;
  summary: ApiRunSummary;
  /** The body is in a temporary file (large). */
  spilled: boolean;
}

export interface ApiSendArgs {
  root: string;
  path: string;
  /** Unsaved edits of the request (else the file on disk). */
  item?: ApiJson;
  environment?: string;
  requestId?: string;
}

export interface ApiVariable {
  name: string;
  value?: unknown;
  description?: unknown;
  disabled?: boolean;
  secret?: boolean;
  type?: string;
}

export type ApiScopeName = "global" | "collection" | "environment" | "folder" | "request" | "runtime" | "processEnv";

export interface ApiScopeVars {
  scope: ApiScopeName;
  vars: { name: string; value: unknown; secret: boolean }[];
}

export interface ApiCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Unix seconds; absent for session cookies. */
  expires?: number;
  sameSite?: string;
  created: number;
}

/** Route chosen in the pane ("经由" picker), not saved with the session. */
export type ApiRoute = { kind: "session" } | { kind: "direct" } | { kind: "via"; sessionId: string } | { kind: "node"; id: string };

export interface ApiManagedCollection {
  /** Empty for a collection created in a folder. */
  id: string;
  name: string;
  root: string;
}

/** Live events while a response arrives (`apiBackend.send`'s `onEvent`). */
export type ApiSendEvent =
  | { type: "start"; status: number; headers: [string, string][]; sse: boolean }
  | { type: "sse"; event: ApiSseEvent }
  | { type: "progress"; received: number };

export interface ApiSseEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export type ApiGrpcMethodKind = "unary" | "client-streaming" | "server-streaming" | "bidi-streaming";

export interface ApiGrpcMethod {
  name: string;
  fullName: string;
  /** `/pkg.Service/Method`, as saved in the request's `method`. */
  path: string;
  kind: ApiGrpcMethodKind;
  inputType: string;
  outputType: string;
  description?: string;
}

export interface ApiGrpcService {
  name: string;
  description?: string;
  methods: ApiGrpcMethod[];
}

export interface ApiGrpcDescription {
  services: ApiGrpcService[];
  warnings: string[];
  source: "reflection" | "proto";
}

export interface ApiGrpcStatus {
  code: number;
  name: string;
  message: string;
  details?: unknown;
  metadata: [string, string][];
}

/** Events of a gRPC call (Rust `grpc::CallEvent`, tagged by `type`). */
export type ApiGrpcEvent =
  | { type: "connected"; [key: string]: unknown }
  | { type: "headers"; metadata: [string, string][] }
  | { type: "message"; json: unknown; size: number }
  | ({ type: "trailers" } & ApiGrpcStatus)
  | { type: "error"; message: string };

export interface ApiWsConnectInfo {
  url: string;
  status: number;
  requestHeaders: [string, string][];
  responseHeaders: [string, string][];
  subprotocol?: string;
  tls?: ApiTlsInfo;
  route: string;
  connectMs: number;
}

/** Events of a WebSocket connection (Rust `ws::WsEvent`). Binary data is base64. */
export type ApiWsEvent =
  | { type: "message"; kind: "text" | "binary"; data: string; size: number; at: number }
  | { type: "ping"; at: number }
  | { type: "pong"; at: number }
  | { type: "closed"; code: number; reason: string; at: number }
  | { type: "error"; message: string; at: number };

/** A request in the history (`api_history_list`). */
export interface ApiHistoryEntry {
  id: string;
  /** Unix milliseconds. */
  time: number;
  /** Collection key (`ApiOpenInfo.key`). */
  collection: string;
  root: string;
  path: string;
  name: string;
  method: string;
  url: string;
  status?: number;
  totalMs: number;
  bodySize: number;
  error?: string;
}

export interface ApiHistoryDetail {
  entry: ApiHistoryEntry;
  summary: ApiRunSummary;
  /** Base64 of (the start of) the body; secret values masked. */
  body?: string;
  bodyTruncated: boolean;
}

export type ApiFolderKind = "opencollection" | "bru" | "empty" | "other" | "missing";
