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

/** One `console.*` call of a script (rendered when the summary carries script output). */
export interface ApiConsoleEntry {
  level: string;
  text: string;
  args?: unknown;
  /** Unix milliseconds. */
  time?: number;
}

/** One `test()` of a tests script. */
export interface ApiTestResult {
  name: string;
  passed: boolean;
  error?: string;
  actual?: unknown;
  expected?: unknown;
}

/** One row of the Assert table, evaluated. */
export interface ApiAssertionResult {
  lhsExpr: string;
  rhsExpr: string;
  operator?: string;
  rhsOperand?: string;
  passed: boolean;
  error?: string;
}

/** A script that failed (where, and why). */
export interface ApiScriptError {
  kind?: string;
  message: string;
  origin?: { level: string; file: string };
  line?: number;
  column?: number;
  stack?: string;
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
  /** Script output, tests and assertions: shown only when the engine reports them. */
  logs?: ApiConsoleEntry[];
  tests?: ApiTestResult[];
  assertions?: ApiAssertionResult[];
  scriptErrors?: ApiScriptError[];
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

export type ApiFolderKind = "opencollection" | "bru" | "empty" | "other" | "missing";
