// Requests as commands: "copy as command" (curl for HTTP / GraphQL, grpcurl for gRPC, websocat for
// WebSocket, in the exporters' format) and the one-line command of "run in terminal". Variables
// are filled in by the backend (`api_prepare` / `api_prepare_command`), which also gives the
// request's own proxy setting (`utils/apiProxy.ts` puts it on the command line).
import type { ApiCommandProxy, ApiItemKind, ApiJson, ApiRequestSettings } from "../../types/api";
import type { PreparedGrpc, PreparedRequest, PreparedWebSocket } from "../../utils/apiExport/types";
import { apiBackend } from "../../services/apiBackend";
import { apiLinks } from "../../services/apiLinks";
import { preparedGrpcFromRequest, preparedWebSocketFromRequest } from "../../utils/apiExport/prepare";
import { toCurl, toGrpcurl, toWebsocat } from "../../utils/apiExport/snippets";
import { grpcCommand, httpCommand, websocketCommand, type CommandShell } from "../../utils/apiTerminal";
import { withCommandProxy, type ProxyNote } from "../../utils/apiProxy";

export interface CommandArgs {
  root: string;
  path: string;
  /** Unsaved edits of the request. */
  item?: ApiJson;
  environment?: string;
  /** Its own settings instead of `nexterm.json`'s for `path` (an unsaved request's). */
  requestSettings?: ApiRequestSettings;
}

type Prepared = (
  | { kind: "http"; req: PreparedRequest; unresolved: string[] }
  | { kind: "grpc"; req: PreparedGrpc; unresolved: string[] }
  | { kind: "websocket"; req: PreparedWebSocket; unresolved: string[] }
) & { proxy?: ApiCommandProxy };

/** Request kinds that have a command (`curl`, `grpcurl`, `websocat`). */
export const hasCommand = (kind: ApiItemKind) => kind === "http" || kind === "graphql" || kind === "grpc" || kind === "websocket";

async function prepare(kind: ApiItemKind, a: CommandArgs): Promise<Prepared> {
  if (kind === "grpc" || kind === "websocket") {
    const p = await apiLinks.prepareCommand({ root: a.root, path: a.path, item: a.item, environment: a.environment, requestSettings: a.requestSettings });
    if (kind === "grpc") return { kind, req: preparedGrpcFromRequest(p.item, { defaults: p.defaults, protoFiles: p.protoFiles, importPaths: p.importPaths }), unresolved: p.unresolved, proxy: p.proxy };
    return { kind, req: preparedWebSocketFromRequest(p.item, { defaults: p.defaults }), unresolved: p.unresolved, proxy: p.proxy };
  }
  const p = await apiBackend.prepare({ root: a.root, path: a.path, item: a.item, environment: a.environment, requestSettings: a.requestSettings });
  return { kind: "http", req: p.request as PreparedRequest, unresolved: p.unresolved, proxy: p.proxy };
}

const TOOL = { http: "curl", grpc: "grpcurl", websocket: "websocat" } as const;

/** The URL a request connects to, variables filled in. */
export async function requestUrl(kind: ApiItemKind, a: CommandArgs): Promise<string> {
  const p = await prepare(kind, a);
  return p.req.url;
}

/** "Copy as command": one option per line, as the exporters write it; `proxyNote`: the request's proxy the tool cannot take. */
export async function copyCommandText(kind: ApiItemKind, a: CommandArgs): Promise<{ text: string; unresolved: string[]; proxyNote?: ProxyNote }> {
  const p = await prepare(kind, a);
  const text = p.kind === "grpc" ? toGrpcurl(p.req) : p.kind === "websocket" ? toWebsocat(p.req) : toCurl(p.req);
  const r = withCommandProxy(text, TOOL[p.kind], "posix", p.proxy);
  return { text: r.text, unresolved: p.unresolved, proxyNote: r.note };
}

/**
 * The command line "run in terminal" types for `shell`; `local`: the terminal is on this computer
 * (`droppedProto`: a remote one got no `.proto` files and relies on server reflection).
 */
export async function terminalCommandText(
  kind: ApiItemKind,
  a: CommandArgs,
  shell: CommandShell,
  local: boolean
): Promise<{ text: string; unresolved: string[]; droppedProto: boolean; proxyNote?: ProxyNote }> {
  const p = await prepare(kind, a);
  const text = p.kind === "grpc" ? grpcCommand(p.req, shell, local) : p.kind === "websocket" ? websocketCommand(p.req, shell) : httpCommand(p.req, shell);
  const r = withCommandProxy(text, TOOL[p.kind], shell, p.proxy);
  return { text: r.text, unresolved: p.unresolved, droppedProto: p.kind === "grpc" && !local && p.req.protoFiles.length > 0, proxyNote: r.note };
}
