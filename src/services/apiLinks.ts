// Commands behind the API pane's links to terminals and port forwards (`src-tauri/src/api/links.rs`
// and the forwards of `streams.rs`): commands with variables filled in, secret values in them,
// the route's status, and API forwards in an SSH pane's port forward panel.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ApiCommandProxy, ApiRequestSettings, ApiRouteStatus } from "../types/api";

const tauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!tauri()) return Promise.reject(new Error("Browser preview mode"));
  return invoke<T>(cmd, args);
}

/** A gRPC / WebSocket request with its variables filled in, for `utils/apiExport/prepare.ts`. */
export interface ApiPreparedCommand {
  item: Record<string, unknown>;
  /** `{ headers }` of the collection and folders, outermost first. */
  defaults: unknown[];
  protoFiles: string[];
  importPaths: string[];
  unresolved: string[];
  /** The request's own proxy setting. */
  proxy?: ApiCommandProxy;
}

/** A temporary forward of an API pane whose route goes through an SSH pane. */
export interface ApiSshForward {
  id: string;
  target: string;
  localPort: number;
  /** The API pane. */
  paneId?: string;
  /** Its session label. */
  source?: string;
}

export const apiLinks = {
  /** `requestSettings`: the request's own settings instead of `nexterm.json`'s for `path` (an unsaved request's). */
  prepareCommand: (args: { root: string; path: string; item?: unknown; environment?: string; requestSettings?: ApiRequestSettings }) =>
    call<ApiPreparedCommand>("api_prepare_command", { args: { ...args, item: args.item ?? null, environment: args.environment || null, requestSettings: args.requestSettings ?? null } }),
  /** Secret variables of `environment` whose values are in `text`, and `text` with `{{name}}` instead. */
  maskSecrets: (root: string, environment: string | undefined, text: string) =>
    call<{ masked: string; names: string[] }>("api_mask_secrets", { root, environment: environment || null, text }),
  routeStatus: (instanceId: string) => call<ApiRouteStatus | null>("api_route_status", { instanceId }),
  /** API forwards going through the SSH pane `instanceId` (or its saved session). */
  forwardsViaSsh: (instanceId: string, sessionId?: string) => call<ApiSshForward[]>("api_forward_list_ssh", { instanceId, sessionId: sessionId ?? null }),
  forwardStop: (id: string) => call<void>("api_forward_stop", { id }),
  /** The route of a pane changed state (connecting, connected through ..., failed). */
  onRouteState: (cb: (instanceId: string, status: ApiRouteStatus) => void): Promise<UnlistenFn> => {
    if (!tauri()) return Promise.resolve(() => undefined);
    return listen<{ instanceId: string; status: ApiRouteStatus }>("api-route-state", (e) => cb(e.payload.instanceId, e.payload.status));
  },
};
