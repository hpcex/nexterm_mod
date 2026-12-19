// The new-session picker: a category, then a protocol, database engine or file protocol in it.
import type { DbEngine, FilesBackend, ProtocolType } from "../types/domain";
import { DB_ENGINES } from "./dbSession";
import { FILES_BACKENDS } from "./filesSession";

export type SessionCategory = "terminal" | "desktop" | "database" | "files" | "api";

export const SESSION_CATEGORIES: SessionCategory[] = ["terminal", "desktop", "database", "files", "api"];

/** One tile of the second row: a protocol, or a database engine / file protocol under theirs. */
export type SessionKind =
  | { protocol: Exclude<ProtocolType, "database" | "files"> }
  | { protocol: "database"; engine: DbEngine }
  | { protocol: "files"; backend: FilesBackend };

const TERMINALS: ProtocolType[] = ["ssh", "telnet", "serial", "tcp", "adb", "powershell", "cmd", "wsl", "gitbash", "custom"];
const DESKTOPS: ProtocolType[] = ["rdp", "vnc"];

export function categoryOf(protocol: ProtocolType): SessionCategory {
  if (protocol === "database") return "database";
  if (protocol === "files") return "files";
  if (protocol === "api") return "api";
  if (DESKTOPS.includes(protocol)) return "desktop";
  return "terminal";
}

export function kindsOf(category: SessionCategory): SessionKind[] {
  switch (category) {
    case "database":
      return DB_ENGINES.map((engine) => ({ protocol: "database", engine }));
    case "files":
      return FILES_BACKENDS.map((backend) => ({ protocol: "files", backend }));
    case "api":
      return [{ protocol: "api" }];
    case "desktop":
      return DESKTOPS.map((p) => ({ protocol: p as "rdp" | "vnc" }));
    default:
      return TERMINALS.map((p) => ({ protocol: p as Exclude<ProtocolType, "database" | "files"> }));
  }
}

/** Stable key of a tile (also which one is selected). */
export function kindKey(k: SessionKind): string {
  if (k.protocol === "database") return `database:${k.engine}`;
  if (k.protocol === "files") return `files:${k.backend}`;
  return k.protocol;
}

export function currentKindKey(protocol: ProtocolType, engine: DbEngine, backend: FilesBackend): string {
  if (protocol === "database") return `database:${engine}`;
  if (protocol === "files") return `files:${backend}`;
  return protocol;
}
