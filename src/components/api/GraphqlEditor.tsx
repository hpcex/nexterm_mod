// The GraphQL request editor (OpenCollection `info.type: graphql`): the HTTP editor on the
// request's `graphql` block, with a Query tab (cm6-graphql query editor with schema-based
// completion and validation, operation picker, variables), schema docs from introspection or a
// file, and subscriptions over WebSocket (graphql-transport-ws). See `HttpEditor.tsx`.
import React from "react";
import type { RequestEditorProps } from "./context";
import { HttpEditor } from "./HttpEditor";

export const GraphqlEditor: React.FC<RequestEditorProps> = (props) => <HttpEditor {...props} kind="graphql" />;
