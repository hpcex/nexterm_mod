// Seam for the cURL importer (`utils/apiImport`, built separately): pasting a curl command into
// the URL bar of an HTTP request replaces the request with what the command describes.

/**
 * Parses a curl command into an OpenCollection request file (JSON with `info` / `http` /
 * `settings`, as `api_read` returns it). `null` when the text is not a curl command the importer
 * understands; the URL bar then keeps the pasted text as typed.
 *
 * The importer lands later; until then nothing is converted.
 */
export async function parseCurlToItem(text: string): Promise<Record<string, unknown> | null> {
  void text;
  return null;
}
