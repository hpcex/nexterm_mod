// Which component edits which kind of request (tree entries of type http / graphql / grpc /
// websocket). Every editor takes `RequestEditorProps` (context.ts).
import type React from "react";
import type { ApiItemKind } from "../../types/api";
import type { RequestEditorProps } from "./context";
import { GraphqlEditor } from "./GraphqlEditor";
import { GrpcEditor } from "./GrpcEditor";
import { HttpEditor } from "./HttpEditor";
import { WebSocketEditor } from "./WebSocketEditor";

export const REQUEST_EDITORS: Partial<Record<ApiItemKind, React.ComponentType<RequestEditorProps>>> = {
  http: HttpEditor,
  graphql: GraphqlEditor,
  grpc: GrpcEditor,
  websocket: WebSocketEditor,
};

/** The editor of a request kind; null for kinds Nexterm does not edit (script, app, unknown). */
export function editorFor(kind: ApiItemKind): React.ComponentType<RequestEditorProps> | null {
  return REQUEST_EDITORS[kind] ?? null;
}
