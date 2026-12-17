// The cURL importer (`utils/apiImport/curl`) as the URL bar uses it: pasting a curl command
// replaces the request with what the command describes. The importer is loaded with `import()`
// on the first paste; `looksLikeCurl` (small) decides whether to load it at all.

export { looksLikeCurl } from "../../utils/apiImport/curlDetect";

/**
 * Parses a curl command into an OpenCollection request file (JSON with `info` / `http` /
 * `settings`, as `api_read` returns it) and what could not be converted. `null` when the text is
 * not a curl command the importer understands; the URL bar then keeps the pasted text as typed.
 */
export async function parseCurlToItem(text: string): Promise<{ item: Record<string, unknown>; warnings: string[] } | null> {
  try {
    const { curlToRequest } = await import("../../utils/apiImport/curl");
    const warnings: string[] = [];
    const r = curlToRequest(text, warnings);
    return r?.json ? { item: r.json, warnings } : null;
  } catch {
    return null;
  }
}
