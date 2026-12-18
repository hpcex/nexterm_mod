// The request exporters (`utils/apiExport`) as the pane uses them: "Copy as cURL" and "Generate
// code" turn the request as it would be sent (`apiBackend.prepare`) into a snippet. The exporters
// are loaded with `import()` the first time, so they stay out of the pane's chunk.

import type { ApiRequestView } from "../../types/api";

export type SnippetKind = "curl" | "curl-cmd" | "powershell" | "python" | "javascript" | "go";

/** Same ids as `SNIPPET_LANGUAGES` of the exporters (kept here so the list needs no import). */
export const SNIPPET_KINDS: SnippetKind[] = ["curl", "curl-cmd", "powershell", "python", "javascript", "go"];

/** A code snippet that sends `req`. */
export async function snippet(kind: SnippetKind, req: ApiRequestView): Promise<string> {
  const { toSnippet } = await import("../../utils/apiExport/snippets");
  return toSnippet(kind, req);
}
