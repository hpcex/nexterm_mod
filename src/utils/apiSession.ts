// Pure helpers of API workbench sessions (protocol "api", Issue #34).
import type { ApiConfig, SessionConfig } from "../types/domain";

/** Where an API session's collection is: "drafts", "managed" (data folder) or "folder". */
export function apiLocation(cfg: ApiConfig | null | undefined): "drafts" | "managed" | "folder" {
  if (cfg?.folder?.trim()) return "folder";
  if (cfg?.collectionId?.trim()) return "managed";
  return "drafts";
}

/** Last path segment of a folder ("D:\\repo\\api" → "api"). */
export function folderName(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path.trim();
}

/** The session list's second line. */
export function apiTargetSummary(s: Pick<SessionConfig, "api">): string {
  switch (apiLocation(s.api)) {
    case "folder":
      return `API · ${s.api?.folder?.trim() ?? ""}`;
    case "managed":
      return `API · ${s.api?.environment?.trim() || "Nexterm"}`;
    default:
      return "API";
  }
}

/** Methods that do not change data (no confirmation in protected environments). */
export const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

/** Whether sending `method` in `environment` needs a confirmation (`nexterm.json`). */
export function needsProtectedConfirm(method: string, environment: string | undefined, protectedEnvironments: string[] | undefined): boolean {
  if (!environment || !protectedEnvironments?.includes(environment)) return false;
  return !SAFE_METHODS.includes(method.trim().toUpperCase());
}

/** CSS class suffix of an HTTP method (colors in the tree and the URL bar). */
export function methodClass(method: string | undefined): string {
  const m = (method ?? "").toUpperCase();
  if (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(m)) return m.toLowerCase();
  return "other";
}
