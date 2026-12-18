// Entry points into the API workbench from text: a URL in the terminal, a selected curl /
// grpcurl / websocat command, quick connect input.
import type { NodeSummary } from "../types/domain";
import { looksLikeCurl, looksLikeGrpcurl, looksLikeWebsocat } from "./apiImport";
import { resolveNodeRef, splitNodeSuffix } from "./nodes";
import { trimLink } from "./triggers";

const API_SCHEMES = ["http", "https", "ws", "wss", "grpc", "grpcs"];

/** A URL with a host, of one of `schemes` (default: http(s), ws(s), grpc(s)). */
export function isApiUrl(text: string, schemes: string[] = API_SCHEMES): boolean {
  const s = text.trim();
  if (!s || /\s/.test(s)) return false;
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(s);
  if (!m || !schemes.includes(m[1].toLowerCase())) return false;
  const authority = m[2].slice(m[2].lastIndexOf("@") + 1);
  return authority.length > 0 && authority[0] !== ":";
}

/** Links a program prints that the workbench can request: http(s) and WebSocket. */
const LINK_SCHEMES = ["http", "https", "ws", "wss"];
const LINK_RE = /(?<![\w.+-])(?:https?|wss?):\/\/[^\s<>"'`]+/gi;

/** The http(s) / ws(s) URL in `text` that covers character `index`. */
export function apiUrlAt(text: string, index: number): string | null {
  if (index < 0) return null;
  for (const m of text.matchAll(LINK_RE)) {
    const start = m.index ?? 0;
    if (index < start) break;
    const url = trimLink(m[0]);
    if (index < start + url.length) return isApiUrl(url, LINK_SCHEMES) ? url : null;
  }
  return null;
}

/** Selected text that is one http(s) / ws(s) URL. */
export function apiUrlIn(selection: string): string | null {
  const s = trimLink(selection.trim());
  return isApiUrl(s, LINK_SCHEMES) ? s : null;
}

const isApiCommand = (s: string) => looksLikeCurl(s) || looksLikeGrpcurl(s) || looksLikeWebsocat(s);

/**
 * A curl / grpcurl / websocat command in selected terminal text, with a shell prompt before it
 * dropped (`user@host:~$ curl …`).
 */
export function apiCommandIn(selection: string): string | null {
  const text = selection.trim();
  if (!text) return null;
  if (isApiCommand(text)) return text;
  const prompt = /^[^\n]*?[$#%>❯➜»λ]\s+(?=(?:curl|grpcurl|websocat)(?:\.exe)?\s)/i.exec(text);
  if (prompt) {
    const rest = text.slice(prompt[0].length);
    if (isApiCommand(rest)) return rest;
  }
  return null;
}

/** Quick connect input that opens an API draft: a URL or a pasted command, maybe ` @<node>`. */
export type ApiQuickInput = ({ url: string } | { command: string }) & { node?: string };

/**
 * Quick connect input for the API workbench: an `http(s)://`, `ws(s)://` or `grpc(s)://` URL, or
 * a curl / grpcurl / websocat command. A trailing ` @<node ID or name>` goes through that node
 * (only when it names one: `curl … -d @body.json` keeps its `@file`).
 */
export function apiQuickInput(raw: string, nodes: Pick<NodeSummary, "id" | "name">[] = []): ApiQuickInput | null {
  const plain = (s: string): ApiQuickInput | null => {
    const t = s.trim();
    if (isApiUrl(t)) return { url: t };
    // A one-line input drops the line breaks of a pasted multi-line command: drop the `\` too.
    if (isApiCommand(t)) return { command: t.includes("\n") ? t : t.replace(/\s\\(?=\s)/g, "") };
    return null;
  };
  const { rest, ref } = splitNodeSuffix(raw);
  if (ref !== null) {
    const node = resolveNodeRef(ref, nodes);
    const parsed = node ? plain(rest) : null;
    if (parsed && node) return { ...parsed, node };
  }
  return plain(raw);
}

/** The URL of an OpenCollection request item (`http.url`, `graphql.url`, `grpc.url`, `websocket.url`). */
export function itemUrl(item: Record<string, unknown> | undefined): string | undefined {
  if (!item) return undefined;
  for (const key of ["http", "graphql", "grpc", "websocket"]) {
    const part = item[key];
    if (part && typeof part === "object") {
      const url = (part as Record<string, unknown>).url;
      if (typeof url === "string" && url.trim()) return url.trim();
    }
  }
  return undefined;
}
