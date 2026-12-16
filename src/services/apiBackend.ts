// Commands of the API workbench (`src-tauri/src/api/commands.rs`), kept apart from backend.ts
// because there are many of them.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SessionConfig } from "../types/domain";
import type {
  ApiCookie,
  ApiFileContent,
  ApiFolderKind,
  ApiJson,
  ApiManagedCollection,
  ApiNextermSettings,
  ApiOpenInfo,
  ApiRequestView,
  ApiRoute,
  ApiScopeVars,
  ApiSendArgs,
  ApiSendResult,
  ApiSnapshot,
  ApiVariable,
} from "../types/api";

const tauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!tauri()) return Promise.reject(new Error("Browser preview mode"));
  return invoke<T>(cmd, args);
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
  setRoute: (instanceId: string, route: ApiRoute) => call<string>("api_route_set", { instanceId, route }),
  collections: () => call<ApiManagedCollection[]>("api_collections"),
  createCollection: (name: string, folder?: string) => call<ApiManagedCollection>("api_collection_create", { name, folder: folder ?? null }),
  folderKind: (folder: string) => call<ApiFolderKind>("api_folder_kind", { folder }),
  send: (instanceId: string, args: ApiSendArgs) => call<ApiSendResult>("api_send", { instanceId, args: { requestId: "", ...args } }),
  cancel: (instanceId: string, requestId?: string) => call<void>("api_cancel", { instanceId, requestId: requestId ?? null }),
  /** Part of a response body. */
  responseBody: (responseId: string, offset: number, length: number) => call<ArrayBuffer>("api_response_body", { responseId, offset, length }),
  saveResponse: (responseId: string, path: string) => call<void>("api_response_save", { responseId, path }),
  prepare: (args: ApiSendArgs) => call<{ request: ApiRequestView; unresolved: string[] }>("api_prepare", { args: { requestId: "", ...args } }),
  variables: (args: ApiSendArgs) => call<ApiScopeVars[]>("api_variables", { args: { requestId: "", ...args } }),
  /** OAuth 2 "Get access token" / "Refresh" / "Clear" for an auth form (`path`: the file it is in). */
  oauth2: (instanceId: string, args: { root: string; path: string; environment?: string; auth: ApiJson; action: "fetch" | "refresh" | "clear" }) =>
    call<Record<string, unknown> | null>("api_oauth2", { instanceId, args }),
  oauth2List: (root: string) => call<{ url: string; credentialsId: string; credentials: Record<string, unknown> }[]>("api_oauth2_list", { root }),
  /** A collection changed on disk (edited elsewhere, git pull): its root. */
  onCollectionChanged: (cb: (root: string) => void): Promise<UnlistenFn> => {
    if (!tauri()) return Promise.resolve(() => undefined);
    return listen<string>("api-collection-changed", (e) => cb(e.payload));
  },
};
