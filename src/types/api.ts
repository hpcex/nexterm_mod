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
  /** A request's own "ignore certificate errors" over `insecureTls`, by request path. */
  insecureTlsRequests?: Record<string, boolean>;
  /** A request's own proxy, by request path (no entry: inherit). Used only when the collection is trusted. */
  requestProxies?: Record<string, ApiRequestProxy>;
  /** Keep connections open between requests (default: a new connection per request). */
  reuseConnections?: boolean;
  [key: string]: unknown;
}

/**
 * A request's own proxy setting (`nexterm.json` `requestProxies`, Rust `nexterm_api::proxy`):
 * no proxy (not the collection's either; the pane's route is still taken), or its own, in Bruno's
 * proxy connection format (`{{variables}}` allowed in every field).
 */
export type ApiRequestProxy = { mode: "direct" } | { mode: "custom"; config: ApiProxyConnection };

/**
 * A request's own settings that `nexterm.json` keeps by its path (`requestProxies`,
 * `insecureTlsRequests`; Rust `collection::RequestSettings`). An unsaved request keeps them
 * itself and sends them with each command (`requestSettings`, which wins over `nexterm.json`);
 * its first save writes them there.
 */
export interface ApiRequestSettings {
  /** Its own proxy; absent: inherit. */
  proxy?: ApiRequestProxy;
  /** true: ignore certificate errors, false: check them; absent: as the collection. */
  insecureTls?: boolean;
}

/** Bruno's proxy connection config (`config.proxy.config` of the collection file). */
export interface ApiProxyConnection {
  /** http, https, socks4, socks5. */
  protocol?: string;
  hostname?: string;
  port?: number | string;
  auth?: { disabled?: boolean; username?: string; password?: string };
  /** Hosts reached without the proxy, comma separated (`localhost, *.corp`). */
  bypassProxy?: string;
}

/** A request's proxy as a command takes it (Rust `api::proxy::CommandProxy`): its own (trusted collections) or none. */
export type ApiCommandProxy =
  | { mode: "direct" }
  | { mode: "custom"; url: string; protocol: string; host: string; port: number; username?: string; password?: string; bypass: string[] };

/** A secret variable whose value is a field of a saved credential (`api_secret_refs.json`). */
export interface ApiSecretRef {
  credential: string;
  field: "password" | "passphrase" | "username";
}

/** `api_proto_describe`: services of dropped `.proto` files. */
export interface ApiProtoImport {
  services: {
    name: string;
    description?: string;
    /** The given file that defines it. */
    file: string;
    methods: { name: string; path: string; kind: "unary" | "client-streaming" | "server-streaming" | "bidi-streaming"; inputType: string; outputType: string; description?: string; example: string }[];
  }[];
  protoFiles: string[];
  importPaths: string[];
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

/**
 * Phases of one exchange (Rust `http::Timings`). DNS / connect / TLS only when it opened a
 * connection (connect includes the tunnel of a proxy, jump host or node, whose far end resolves
 * the name: no DNS then). `totalMs`: the whole hop including its connection (older history
 * entries: from sending on).
 */
export interface ApiTimings {
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  sendMs: number;
  waitMs: number;
  downloadMs: number;
  totalMs: number;
}

/** How a WebSocket / gRPC connection was set up (Rust `grpc::ConnectTiming`). */
export interface ApiConnectTiming {
  dnsMs?: number;
  connectMs: number;
  tlsMs?: number;
  /** The HTTP upgrade (WebSocket) or HTTP/2 handshake (gRPC). */
  handshakeMs?: number;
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
  /** TLS settings of an untrusted collection that were left out (`insecureTls`, `caCertificate`, `clientCertificates`). */
  ignored?: string[];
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
  /** When the hop began (Unix ms). Missing in older history entries, like the sizes below. */
  startedAt?: number;
  /** When the hop began, ms after its request started. */
  startMs?: number;
  /** The request head as written (HTTP/1.1 request line and headers; HTTP/2 HEADERS frames). */
  requestHeaderBytes?: number;
  /** The response head as received, the same way. */
  responseHeaderBytes?: number;
  /** The response body as received (still content-encoded). */
  responseBodyBytes?: number;
  /** Bytes the exchange wrote / read on its connection (above TLS, framing included). */
  sentBytes?: number;
  receivedBytes?: number;
  /** An OAuth 2 token request made before the request (its own clock). */
  tokenRequest?: boolean;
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
  /** Names the send (the history entry has it as its id); missing in older history entries. */
  requestId?: string;
  /** When the request went out (Unix ms). */
  startedAt?: number;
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
  /** The body was stopped while it was arriving (a stream the user stopped). */
  aborted: boolean;
  /** Script tests (`test("name", fn)`). */
  tests: ApiTestResult[];
  /** The request's assertions. */
  assertions: ApiTestResult[];
  /** `console.*` output of the scripts. */
  logs: ApiLogEntry[];
  /** Script errors after the response (a failing pre-request script is `error`). */
  scriptErrors?: string[];
  /** Runner directive from a script: a request to go to, "skip" or "stop". */
  next?: string;
}

export interface ApiTestResult {
  name: string;
  passed: boolean;
  error?: string;
}

export interface ApiLogEntry {
  level: "log" | "debug" | "info" | "warn" | "error";
  text: string;
  /** The script phase, or the gRPC hook. */
  phase: "before-request" | "after-response" | "tests" | ApiGrpcHook;
}

/** A gRPC hook (Bruno's gRPC scripting); the script `type` is `grpc:<hook>`. */
export type ApiGrpcHook = "before-call-start" | "before-message-send" | "after-message-receive" | "after-call-end";

/** Whether scripts of a collection may run (`api_trust_get`). */
export interface ApiTrustState {
  trusted: boolean;
  /** The collection has script code. */
  hasScripts: boolean;
  /** What trusting the collection turns on. */
  features: ApiTrustFeatures;
  /** Something in the collection only works once it is trusted. */
  needsTrust: boolean;
  /** In Nexterm's data folder (always trusted). */
  managed: boolean;
}

/** What only works in a trusted collection (`api/trust.rs` `Features`). */
export interface ApiTrustFeatures {
  scripts: boolean;
  /** The collection proxy, `host:port`. */
  proxy?: string;
  /** Requests' own proxies, `host:port` as written. */
  requestProxies?: string[];
  insecureTls: boolean;
  caCertificate: boolean;
  clientCertificates: boolean;
  /** NTLM with no user name and password (the Windows logon). */
  windowsLogon: boolean;
  /** `process.env` names its `.env` files don't define. */
  systemEnv: string[];
  /** Body files (uploads) outside the collection folder. */
  outsideFiles?: string[];
}

export interface ApiRunnerArgs {
  root: string;
  /** Folder path, "" for the whole collection. */
  folder: string;
  environment?: string;
  iterations?: number;
  /** CSV or JSON data file: one iteration per row. */
  dataFile?: string;
  delayMs?: number;
  /** Stop at the first failure. */
  bail?: boolean;
  includeTags?: string[];
  excludeTags?: string[];
  /** WebSocket / gRPC / subscription / SSE requests end after this many messages (unset: the kind's default). */
  streamMaxMessages?: number;
  /** ... or after this long open (ms; default 10 s). */
  streamMaxMs?: number;
  runId: string;
}

export interface ApiRunnerItem {
  iteration: number;
  path: string;
  name: string;
  /** http, graphql, grpc, websocket. */
  kind?: string;
  method: string;
  url: string;
  /** HTTP status; the gRPC status code; 101 for WebSocket / subscriptions. */
  status?: number;
  statusText?: string;
  ms: number;
  /** Not sent / no response. */
  error?: string;
  tests: ApiTestResult[];
  assertions?: ApiTestResult[];
  /** Post-response / test scripts (and gRPC hooks) that threw. */
  scriptErrors?: string[];
  /** Streams: messages received and sent, why it ended (count, time, closed, complete, error, cancelled). */
  messages?: number;
  sent?: number;
  ended?: string;
  /** Skipped by `bru.runner.skipRequest()`. */
  skipped?: boolean;
  passed: boolean;
}

export interface ApiRunnerResult {
  collection: string;
  folder: string;
  environment?: string;
  startedAt: string;
  totalMs: number;
  passed: number;
  failed: number;
  errors?: number;
  skipped?: number;
  testsPassed?: number;
  testsFailed?: number;
  assertionsPassed?: number;
  assertionsFailed?: number;
  items: ApiRunnerItem[];
  stopped: boolean;
}

export interface ApiSendResult {
  /** Fetch the body with `apiBackend.responseBody`. */
  responseId?: string;
  summary: ApiRunSummary;
  /** The body is in a temporary file (large). */
  spilled: boolean;
  /** Charset of a text body (WHATWG name, a `TextDecoder` label) and where it came from. */
  charset?: ApiCharset;
}

export interface ApiCharset {
  name: string;
  /** Unknown for responses from the history. */
  source?: "bom" | "header" | "document" | "guess";
}

export interface ApiSendArgs {
  root: string;
  path: string;
  /** Unsaved edits of the request (else the file on disk). */
  item?: ApiJson;
  environment?: string;
  requestId?: string;
  /** gRPC / WebSocket: `cancel(instanceId, connectId)` gives up the call while it is being set up. */
  connectId?: string;
  /** The request's own settings instead of `nexterm.json`'s for `path` (an unsaved request's, `requestSettingsArg`). */
  requestSettings?: ApiRequestSettings;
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

/** Route chosen in the pane ("经由" picker), not saved with the session; `pane`: an open SSH pane (saved session or not). */
export type ApiRoute = { kind: "session" } | { kind: "direct" } | { kind: "via"; sessionId: string } | { kind: "node"; id: string } | { kind: "pane"; paneId: string };

/** What a route is (Rust `api::route::RouteDesc`); rendered by `utils/apiRoute.ts`. The timeline's route is this as JSON. */
export type ApiRouteDesc =
  | { kind: "direct" }
  | { kind: "via"; sessionId: string; route?: import("./domain").ViaRoute }
  | { kind: "pane"; paneId: string; name: string }
  | { kind: "jump"; host: string; port: number }
  | { kind: "node"; id: string }
  | { kind: "proxy"; type: string; host: string; port: number }
  /** `bypassed`: a host of its bypass list, reached without it. */
  | { kind: "collectionProxy"; host: string; port: number; type?: string; bypassed?: boolean }
  /** A request's own proxy, reached over `over` (the pane's route; none: direct). */
  | { kind: "requestProxy"; type: string; host: string; port: number; bypassed?: boolean; over?: ApiRouteDesc }
  /** The request turned proxies off. */
  | { kind: "noProxy"; over?: ApiRouteDesc }
  /** The request's own proxy was not used: the collection is not trusted. */
  | { kind: "proxyIgnored"; over?: ApiRouteDesc };

/** A pane's route and how far it got (`api_route_set`, `api-route-state` events). */
export interface ApiRouteStatus {
  desc: ApiRouteDesc;
  state: "idle" | "connecting" | "connected" | "failed";
  error?: string;
}

export interface ApiManagedCollection {
  /** Empty for a collection created in a folder. */
  id: string;
  name: string;
  root: string;
}

/** Live events while a response arrives (`apiBackend.send`'s `onEvent`; `src-tauri/src/api/live.rs`). */
export type ApiSendEvent =
  | { type: "start"; status: number; headers: [string, string][]; sse: boolean }
  /**
   * Server-sent events of a chunk, with flow control: acknowledge `seq` (`apiBackend.streamAck`
   * with the request id); `skipped` entries stand where events were left out. `lastId` / `retry`:
   * the stream's state for reconnecting.
   */
  | { type: "sse"; seq: number; events: (ApiSseEvent | ApiSkipped)[]; lastId?: string; retry?: number }
  /** Text of a text body as it arrives (its start only: `cut` after that). */
  | { type: "body"; text: string; cut?: boolean }
  | { type: "progress"; received: number };

/** Messages left out of a stream while the webview was behind (`flow.rs`). */
export interface ApiSkipped {
  type: "skipped";
  count: number;
}

/** A batch of a gRPC / WebSocket stream's events (`flow.rs`); `apiBackend` unpacks it. */
export interface ApiStreamBatch<E> {
  type: "batch";
  seq: number;
  events: (E | ApiSkipped)[];
}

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

/** What one run of a gRPC hook produced (sent after the event it ran for). */
export interface ApiGrpcScriptEvent {
  type: "script";
  hook: ApiGrpcHook;
  tests: ApiTestResult[];
  logs: ApiLogEntry[];
  /** The script failed (a failing Before Call Start also stopped the call). */
  error?: string | null;
}

/** Everything that arrives on a call's channel. */
export type ApiGrpcCallEvent = ApiGrpcEvent | ApiGrpcScriptEvent;

/** What a gRPC / WebSocket send put on the wire: `{{var}}` filled in (base64 for binary frames). */
export interface ApiSent {
  text: string;
  size: number;
}

export interface ApiWsConnectInfo {
  url: string;
  status: number;
  requestHeaders: [string, string][];
  responseHeaders: [string, string][];
  subprotocol?: string;
  tls?: ApiTlsInfo;
  route: string;
  connectMs: number;
  timing?: ApiConnectTiming;
  /** When connecting began (Unix ms). */
  startedAt?: number;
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
  /** Charset of a text body. */
  charset?: string;
}

export type ApiFolderKind = "opencollection" | "bru" | "empty" | "other" | "missing";
