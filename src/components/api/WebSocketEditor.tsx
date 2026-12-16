// The WebSocket request editor (OpenCollection `info.type: websocket`): not built yet; shows the
// request file read-only. It receives `RequestEditorProps` (context.ts) like `HttpEditor`:
// `tabId`, `path` (the request file, relative to the collection root; changes on rename),
// `kind`, `visible` (hidden tabs stay mounted) and `onDirty`. Collection, environment, route
// and host functions come from `useApiPane()`; `useApiDocument(path, onDirty)` loads, tracks and
// saves the file; `useRequestVars(path, doc)` + `VarIndexContext` give `VarInput` /
// `CodeEditor` their `{{var}}` highlighting.
import React from "react";
import type { RequestEditorProps } from "./context";
import { RequestStub } from "./RequestStub";

export const WebSocketEditor: React.FC<RequestEditorProps> = (props) => <RequestStub {...props} title="WebSocket" />;
