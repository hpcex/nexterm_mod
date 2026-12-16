// Seam for the request exporters (`utils/apiExport`, built separately): "Copy as cURL" and
// "Generate code" turn the request as it would be sent (`apiBackend.prepare`) into a snippet.
// Until the full exporters land, every kind gets a basic curl (bash) command.

import type { ApiRequestView } from "../../types/api";

export type SnippetKind = "curl" | "curl-cmd" | "powershell" | "python" | "js-fetch" | "go";

export const SNIPPET_KINDS: SnippetKind[] = ["curl", "curl-cmd", "powershell", "python", "js-fetch", "go"];

/** A code snippet that sends `req`. */
export async function snippet(kind: SnippetKind, req: ApiRequestView): Promise<string> {
  void kind;
  return curlBash(req);
}

/** Single-quotes a word for bash (`'it'\''s'`). */
export function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A curl command for bash. File paths are referenced with `@`, binary bodies as base64 input. */
export function curlBash(req: ApiRequestView): string {
  const lines: string[] = [];
  const method = req.method.toUpperCase();
  const b = req.body;
  const hasBody = b.kind !== "none";
  // curl picks POST for a body and GET otherwise; say the method only when it differs.
  const implied = hasBody ? "POST" : "GET";
  lines.push(`curl${method !== implied ? ` -X ${method}` : ""} ${shellQuote(req.url)}`);
  for (const h of req.headers) lines.push(`-H ${shellQuote(`${h.name}: ${h.value}`)}`);
  switch (b.kind) {
    case "text":
      lines.push(`--data-raw ${shellQuote(b.text)}`);
      break;
    case "form":
      for (const f of b.fields) lines.push(`--data-urlencode ${shellQuote(`${f.name}=${f.value}`)}`);
      break;
    case "multipart":
      for (const p of b.parts) {
        const type = p.contentType ? `;type=${p.contentType}` : "";
        lines.push("filePath" in p ? `-F ${shellQuote(`${p.name}=@${p.filePath}${type}`)}` : `--form-string ${shellQuote(`${p.name}=${p.value}`)}`);
      }
      break;
    case "file":
      lines.push(`--data-binary ${shellQuote(`@${b.filePath}`)}`);
      break;
    case "base64":
      lines.unshift(`echo ${shellQuote(b.data)} | base64 -d |`);
      lines.push("--data-binary @-");
      break;
  }
  if (b.kind === "base64") return `${lines[0]} ${lines.slice(1).join(" \\\n  ")}`;
  return lines.join(" \\\n  ");
}
