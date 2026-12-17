// Commands of the API workbench (`src-tauri/src/api/commands.rs`), kept apart from backend.ts
// because there are many of them.
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SessionConfig } from "../types/domain";
import type {
  ApiCommandProxy,
  ApiCookie,
  ApiFileContent,
  ApiFolderKind,
  ApiGrpcDescription,
  ApiHistoryDetail,
  ApiRunnerArgs,
  ApiSent,
  ApiRunnerItem,
  ApiRunnerResult,
  ApiTrustState,
  ApiHistoryEntry,
  ApiGrpcCallEvent,
  ApiSendEvent,
  ApiWsConnectInfo,
  ApiWsEvent,
  ApiJson,
  ApiManagedCollection,
  ApiNextermSettings,
  ApiRequestSettings,
  ApiOpenInfo,
  ApiProtoImport,
  ApiRequestView,
  ApiSecretRef,
  ApiRoute,
  ApiRouteDesc,
  ApiRouteStatus,
  ApiScopeVars,
  ApiSendArgs,
  ApiSendResult,
  ApiSnapshot,
  ApiVariable,
} from "../types/api";
import type { ImportedCollection, ImportFile } from "../utils/apiImport/types";
import { createAcker, unpackBatch } from "../utils/apiFlow";

const tauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!tauri()) return Promise.reject(new Error("Browser preview mode"));
  return invoke<T>(cmd, args);
}

const streamAck = (id: string, seq: number) => void call<void>("api_stream_ack", { id, seq }).catch(() => undefined);

/**
 * The channel of a gRPC call / WebSocket connection: unpacks the backend's batches into single
 * events, reports skipped runs, and acknowledges handled batches (`utils/apiFlow.ts`) once the
 * stream's id is known.
 */
function streamChannel<E>(onEvent: (e: E) => void, onSkipped?: (count: number) => void) {
  const acker = createAcker(streamAck);
  const channel = new Channel<unknown>((msg) => {
    const seq = unpackBatch(msg as E, onEvent, onSkipped);
    if (seq !== undefined) acker.saw(seq);
  });
  return { channel, acker };
}

export type ApiCreateKind = "http" | "graphql" | "grpc" | "websocket" | "folder";

export const apiBackend = {
  /** Opens the session's collection for a pane; failures also arrive as `terminal-state`. */
  open: (instanceId: string, session: SessionConfig) => call<ApiOpenInfo>("api_open", { instanceId, session }),
  close: (instanceId: string) => {
    if (tauri()) void invoke("api_close", { instanceId }).catch(() => undefined);
  },
  updateSession: (instanceId: string, session: SessionConfig) => call<void>("api_update_session", { instanceId, session }),
  snapshot: (root: string) => call<ApiSnapshot>("api_snapshot", { root }),
  read: (root: string, path: string) => call<ApiFileContent>("api_read", { root, path }),
  /** Merges `json` into the file; with `baseHash`, fails with "conflict: ..." when it changed. */
  write: (root: string, path: string, json: ApiJson, baseHash?: string) => call<string>("api_write", { root, path, json, baseHash: baseHash ?? null }),
  create: (root: string, parent: string, name: string, kind: ApiCreateKind) => call<string>("api_create", { root, parent, name, kind }),
  rename: (root: string, path: string, name: string) => call<string>("api_rename", { root, path, name }),
  move: (root: string, path: string, parent: string, index: number) => call<string>("api_move", { root, path, parent, index }),
  remove: (root: string, path: string) => call<void>("api_delete", { root, path }),
  duplicate: (root: string, path: string) => call<string>("api_duplicate", { root, path }),
  /**
   * Saves a request that is not in the collection yet (new / save as): `parent/<name>.yml` with
   * `json`; returns its path. Its own proxy / certificate settings go into `nexterm.json` in the
   * same step: `settings` (an unsaved request's own), else those of `from` (the saved request a
   * "save as" started from).
   */
  createWith: (root: string, parent: string, name: string, json: ApiJson, from?: string, settings?: ApiRequestSettings) =>
    call<string>("api_create_with", { root, parent, name, json, from: from ?? null, settings: settings ?? null }),
  envCreate: (root: string, name: string) => call<string>("api_env_create", { root, name }),
  envRename: (root: string, path: string, name: string) => call<string>("api_env_rename", { root, path, name }),
  envDelete: (root: string, path: string) => call<void>("api_env_delete", { root, path }),
  saveSettings: (root: string, settings: ApiNextermSettings) => call<void>("api_settings_save", { root, settings }),
  secrets: (root: string, environment: string) => call<Record<string, string>>("api_secrets_get", { root, environment }),
  setSecret: (root: string, environment: string, name: string, value: string | null) =>
    call<void>("api_secret_set", { root, environment, name, value }),
  globals: () => call<ApiVariable[]>("api_globals_get"),
  setGlobals: (vars: ApiVariable[]) => call<void>("api_globals_set", { vars }),
  runtimeVars: (root: string) => call<Record<string, unknown>>("api_runtime_vars", { root }),
  setRuntimeVars: (root: string, vars: Record<string, unknown>) => call<void>("api_runtime_vars_set", { root, vars }),
  cookies: (root: string) => call<ApiCookie[]>("api_cookies", { root }),
  clearCookies: (root: string, domain?: string) => call<void>("api_cookies_clear", { root, domain: domain ?? null }),
  deleteCookie: (root: string, domain: string, path: string, name: string) => call<void>("api_cookie_delete", { root, domain, path, name }),
  setRoute: (instanceId: string, route: ApiRoute) => call<ApiRouteStatus>("api_route_set", { instanceId, route }),
  collections: () => call<ApiManagedCollection[]>("api_collections"),
  createCollection: (name: string, folder?: string) => call<ApiManagedCollection>("api_collection_create", { name, folder: folder ?? null }),
  folderKind: (folder: string) => call<ApiFolderKind>("api_folder_kind", { folder }),
  /** Runs a request; `onEvent` gets the status and headers when they arrive, server-sent events and progress. */
  send: (instanceId: string, args: ApiSendArgs, onEvent?: (e: ApiSendEvent) => void) =>
    call<ApiSendResult>("api_send", { instanceId, args: { requestId: "", ...args }, events: new Channel<ApiSendEvent>(onEvent ?? (() => undefined)) }),
  cancel: (instanceId: string, requestId?: string) => call<void>("api_cancel", { instanceId, requestId: requestId ?? null }),
  /** Server-sent events up to `seq` of request `requestId` were handled (flow control). */
  streamAck,
  /** Part of a response body. */
  responseBody: (responseId: string, offset: number, length: number) => call<ArrayBuffer>("api_response_body", { responseId, offset, length }),
  saveResponse: (responseId: string, path: string) => call<void>("api_response_save", { responseId, path }),
  prepare: (args: ApiSendArgs) => call<{ request: ApiRequestView; unresolved: string[]; proxy?: ApiCommandProxy }>("api_prepare", { args: { requestId: "", ...args } }),
  variables: (args: ApiSendArgs) => call<ApiScopeVars[]>("api_variables", { args: { requestId: "", ...args } }),
  /** OAuth 2 "Get access token" / "Refresh" / "Clear" for an auth form (`path`: the file it is in). */
  oauth2: (
    instanceId: string,
    args: { root: string; path: string; item?: ApiJson; environment?: string; requestSettings?: ApiRequestSettings; auth: ApiJson; action: "fetch" | "refresh" | "clear" }
  ) =>
    call<Record<string, unknown> | null>("api_oauth2", { instanceId, args }),
  oauth2List: (root: string) => call<{ url: string; credentialsId: string; credentials: Record<string, unknown> }[]>("api_oauth2_list", { root }),
  /** A GraphQL schema by introspection (the `data` of the response: `{ __schema }`). */
  graphqlSchema: (instanceId: string, args: ApiSendArgs) => call<Record<string, unknown>>("api_graphql_schema", { instanceId, args: { requestId: "", ...args } }),
  // ---- gRPC (args: the request, with unsaved edits as `item`)
  /** Services from server reflection or the `.proto` files (`source` forces one). */
  grpcDescribe: (instanceId: string, args: ApiSendArgs, source?: "reflection" | "proto") =>
    call<ApiGrpcDescription>("api_grpc_describe", { instanceId, args, source: source ?? null }),
  /** Example input message and JSON schema of a method's input type (after `grpcDescribe`). */
  grpcTemplate: (instanceId: string, path: string, method: string) =>
    call<{ inputType: string; outputType: string; example: unknown; schema: unknown }>("api_grpc_template", { instanceId, path, method }),
  /**
   * Starts a call; `onEvent` gets its events and the results of the request's gRPC hooks
   * (`script`). `onSkipped`: messages the backend left out while this window was behind (flow control).
   */
  grpcStart: async (instanceId: string, args: ApiSendArgs, onEvent: (e: ApiGrpcCallEvent) => void, onSkipped?: (count: number) => void) => {
    const { channel, acker } = streamChannel(onEvent, onSkipped);
    const r = await call<{ id: string }>("api_grpc_start", { instanceId, args, events: channel });
    acker.bind(r.id);
    return r;
  },
  /** Sends one message (JSON text, `{{vars}}` filled in; Before Message Send runs first); unary / server-streaming calls take exactly one. */
  grpcSend: (id: string, message: string) => call<ApiSent>("api_grpc_send", { id, message }),
  grpcEnd: (id: string) => call<void>("api_grpc_end", { id }),
  grpcCancel: (id: string) => call<void>("api_grpc_cancel", { id }),
  // ---- WebSocket
  /** `onSkipped`: messages the backend left out while this window was behind (flow control). */
  wsConnect: async (instanceId: string, args: ApiSendArgs, onEvent: (e: ApiWsEvent) => void, onSkipped?: (count: number) => void) => {
    const { channel, acker } = streamChannel(onEvent, onSkipped);
    const r = await call<{ id: string; info: ApiWsConnectInfo }>("api_ws_connect", { instanceId, args, events: channel });
    acker.bind(r.id);
    return r;
  },
  /** `kind`: text / json / xml, or binary with base64 `data`. */
  wsSend: (id: string, kind: "text" | "json" | "xml" | "binary", data: string) => call<ApiSent>("api_ws_send", { id, kind, data }),
  wsPing: (id: string) => call<void>("api_ws_ping", { id }),
  wsClose: (id: string, code?: number, reason?: string) => call<void>("api_ws_close", { id, code: code ?? null, reason: reason ?? null }),
  // ---- temporary forwards: open a remote service in the browser through the pane's route
  /** `request`: the request it is opened for (its own proxy setting is taken too). */
  forwardStart: (instanceId: string, url: string, request?: Omit<ApiSendArgs, "requestId">) =>
    call<{ id: string; target: string; localPort: number; localUrl?: string }>("api_forward_start", { instanceId, url, request: request ? { requestId: "", ...request } : null }),
  /** What a request whose proxy setting is "inherit" goes through in this pane (the collection's proxy, else the pane's route). */
  proxyInherit: (instanceId: string) => call<ApiRouteDesc>("api_proxy_inherit", { instanceId }),
  forwardList: (instanceId: string) => call<{ id: string; target: string; localPort: number }[]>("api_forward_list", { instanceId }),
  forwardStop: (id: string) => call<void>("api_forward_stop", { id }),
  // ---- collection trust (scripts of collections in folders of the user's)
  trust: (root: string) => call<ApiTrustState>("api_trust_get", { root }),
  setTrust: (root: string, trusted: boolean) => call<void>("api_trust_set", { root, trusted }),
  // ---- collection runner
  /** Runs a folder or the collection; `onItem` gets each request's result as it ends. Cancel with `cancel(paneId, runId)`. */
  runnerStart: (instanceId: string, args: ApiRunnerArgs, onItem: (item: ApiRunnerItem) => void) =>
    call<ApiRunnerResult>("api_runner_start", {
      instanceId,
      args,
      events: new Channel<{ type: "item"; item: ApiRunnerItem }>((e) => onItem(e.item)),
    }),
  /** Writes the pane's last run: `junit`, `html` or `json`. */
  runnerReport: (instanceId: string, format: "junit" | "html" | "json", path: string) => call<void>("api_runner_report", { instanceId, format, path }),
  // ---- history (this machine only)
  historyList: (collection?: string) => call<ApiHistoryEntry[]>("api_history_list", { collection: collection ?? null }),
  historyGet: (id: string) => call<ApiHistoryDetail | null>("api_history_get", { id }),
  historyDelete: (id: string) => call<void>("api_history_delete", { id }),
  historyClear: (collection?: string) => call<void>("api_history_clear", { collection: collection ?? null }),
  // ---- import
  /**
   * Writes an imported collection (`utils/apiImport`): a new collection in the data folder or a
   * folder, or a new folder inside an open collection.
   */
  importCollection: (
    target: { kind: "managed" } | { kind: "folder"; folder: string } | { kind: "into"; root: string; parent: string },
    collection: ImportedCollection
  ) => call<{ root: string; collectionId?: string; folder?: string; requests: number; environments: string[] }>("api_import", { target, collection }),
  /** Text files of a folder (`.bru` collections, Postman v3, `.http`), for the importers. */
  readFolder: (folder: string) => call<ImportFile[]>("api_read_folder", { folder }),
  /** Services, methods and example messages of `.proto` files (compiled by the backend). */
  protoDescribe: (files: ImportFile[]) => call<ApiProtoImport>("api_proto_describe", { files }),
  /**
   * Copies a request (`item`: its unsaved edits) into another collection, named `name` (else as it
   * is named); `keepFolders` recreates its folder path there. Its own proxy / certificate settings
   * go along: `settings` (an unsaved request's), else this collection's `nexterm.json` for `path`.
   */
  copyRequest: (
    root: string,
    path: string,
    item: ApiJson | undefined,
    target: { collectionId?: string; folder?: string },
    parent: string,
    keepFolders: boolean,
    name?: string,
    settings?: ApiRequestSettings
  ) => call<{ root: string; path: string }>("api_copy_request", { root, path, item: item ?? null, settings: settings ?? null, target, parent, keepFolders, name: name ?? null }),
  /** Folders of a collection that is not open (copy target). */
  collectionFolders: (target: { collectionId?: string; folder?: string }) => call<string[]>("api_collection_folders", { target }),
  /** A GraphQL schema cached on this computer: `{ data, savedAt }` (`data`: introspection or `{ sdl }`). */
  gqlSchemaCacheGet: (key: string) => call<{ data: unknown; savedAt: number } | null>("api_gql_schema_cache_get", { key }),
  gqlSchemaCachePut: (key: string, data: unknown) => call<void>("api_gql_schema_cache_put", { key, data }),
  /** Secret variables of an environment that take their value from the credential manager. */
  secretRefs: (root: string, environment: string) => call<Record<string, ApiSecretRef>>("api_secret_refs_get", { root, environment }),
  setSecretRef: (root: string, environment: string, name: string, reference: ApiSecretRef | null) =>
    call<void>("api_secret_ref_set", { root, environment, name, reference }),
  /** A collection changed on disk (edited elsewhere, git pull): its root. */
  onCollectionChanged: (cb: (root: string) => void): Promise<UnlistenFn> => {
    if (!tauri()) return Promise.resolve(() => undefined);
    return listen<string>("api-collection-changed", (e) => cb(e.payload));
  },
  /**
   * Tells every pane showing the collection (in any window) that this pane changed it. The
   * backend's watcher skips Nexterm's own writes, so other panes would not notice otherwise.
   */
  notifyChanged: (root: string) => {
    if (tauri()) void emit("api-collection-changed", root).catch(() => undefined);
  },
};
