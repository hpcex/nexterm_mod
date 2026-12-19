import type { FilesBackend, FilesConfig, SessionConfig } from "../types/domain";

/** File manager protocols in the order the session form offers them. */
export const FILES_BACKENDS: FilesBackend[] = ["sftp", "scp", "ftp", "ftps", "webdav", "s3"];

export const DEFAULT_FILES: FilesConfig = {
  backend: "sftp",
  path: "",
  https: true,
  basePath: "",
  ftpMode: "",
  ftpsMode: "",
  region: "",
  bucket: "",
  pathStyle: false,
  insecure: false,
};

export function filesConfigOf(s: Pick<SessionConfig, "files"> | null | undefined): FilesConfig {
  return { ...DEFAULT_FILES, ...(s?.files ?? {}) };
}

export function isFilesSession(s: Pick<SessionConfig, "protocol"> | null | undefined): boolean {
  return s?.protocol === "files";
}

/** SFTP / SCP: an SSH login (key, jump host, host key check). */
export function isSshFiles(cfg: Pick<FilesConfig, "backend">): boolean {
  return cfg.backend === "sftp" || cfg.backend === "scp";
}

export function filesDefaultPort(cfg: Pick<FilesConfig, "backend" | "https" | "ftpsMode">): number {
  switch (cfg.backend) {
    case "sftp":
    case "scp":
      return 22;
    case "ftp":
      return 21;
    case "ftps":
      return cfg.ftpsMode === "implicit" ? 990 : 21;
    case "webdav":
    case "s3":
      return cfg.https ? 443 : 80;
  }
}

/** Ports some protocol uses by default: switching protocol replaces a port left at one of these. */
export const FILES_DEFAULT_PORTS = [22, 21, 990, 443, 80];

export function filesBackendLabel(backend: FilesBackend): string {
  return { sftp: "SFTP", scp: "SCP", ftp: "FTP", ftps: "FTPS", webdav: "WebDAV", s3: "S3" }[backend] ?? backend.toUpperCase();
}

/** "SFTP user@host" / "S3 bucket" for the session list. */
export function filesTargetSummary(s: Pick<SessionConfig, "host" | "port" | "username" | "files">): string {
  const cfg = filesConfigOf(s);
  const label = filesBackendLabel(cfg.backend);
  if (cfg.backend === "s3") {
    const host = s.host.trim() || `s3.${cfg.region.trim() || "us-east-1"}.amazonaws.com`;
    return `${label} ${cfg.bucket.trim() ? `${cfg.bucket.trim()} @ ` : ""}${host}`;
  }
  const port = s.port && s.port !== filesDefaultPort(cfg) ? `:${s.port}` : "";
  const user = s.username.trim() && cfg.backend !== "webdav" ? `${s.username.trim()}@` : "";
  return `${label} ${user}${s.host.trim()}${port}`;
}

/** Bookmarks / recent folders key, like `hostKeyOf` for SSH panes. */
export function filesHostKey(s: Pick<SessionConfig, "host" | "port" | "username" | "files">): string {
  const cfg = filesConfigOf(s);
  if (cfg.backend === "sftp" || cfg.backend === "scp") return `${s.username.trim()}@${s.host.trim().toLowerCase()}:${s.port || 22}`;
  const where = cfg.backend === "s3" ? `${s.host.trim().toLowerCase() || "aws"}/${cfg.bucket.trim()}` : `${s.host.trim().toLowerCase()}:${s.port || filesDefaultPort(cfg)}${cfg.basePath}`;
  return `${cfg.backend}://${s.username.trim()}@${where}`;
}

/** What the file browser offers, from the listing's mode ("sftp" | "scp" | "adb" | "ftp" | "webdav" | "s3"). */
export interface BrowserCaps {
  chmod: boolean;
  symlink: boolean;
  /** Edit locally (uploaded again on save). */
  editLocal: boolean;
  /** Rename is a copy then delete (S3): slow for big folders, said in the confirmation. */
  renameCopies: boolean;
  /** Owner / group / permissions are meaningful. */
  unixMeta: boolean;
}

export function browserCaps(mode: string): BrowserCaps {
  switch (mode) {
    case "sftp":
      return { chmod: true, symlink: true, editLocal: true, renameCopies: false, unixMeta: true };
    case "scp":
      return { chmod: true, symlink: true, editLocal: false, renameCopies: false, unixMeta: true };
    case "adb":
      return { chmod: true, symlink: true, editLocal: true, renameCopies: false, unixMeta: true };
    case "node_read":
      return { chmod: false, symlink: false, editLocal: false, renameCopies: false, unixMeta: false };
    case "ftp":
      return { chmod: true, symlink: false, editLocal: true, renameCopies: false, unixMeta: true };
    case "s3":
      return { chmod: false, symlink: false, editLocal: true, renameCopies: true, unixMeta: false };
    default:
      return { chmod: false, symlink: false, editLocal: true, renameCopies: false, unixMeta: false };
  }
}

/**
 * Settings fields from a URL typed into the host box: "ftp://user@host:2121/pub",
 * "https://dav.example.com/remote.php/dav/files/me/", "s3://bucket". Null when it is not one.
 */
export function parseFilesUrl(raw: string): { backend: FilesBackend; host: string; port: number; username: string; patch: Partial<FilesConfig> } | null {
  const m = /^(sftp|scp|ftp|ftps|ftpes|webdav|webdavs|davs?|https?|s3):\/\/(.*)$/i.exec(raw.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  let rest = m[2];
  let path = "";
  const slash = rest.indexOf("/");
  if (slash >= 0) {
    path = rest.slice(slash);
    rest = rest.slice(0, slash);
  }
  let username = "";
  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    username = decodeURIComponent(rest.slice(0, at).split(":")[0]);
    rest = rest.slice(at + 1);
  }
  let host = rest;
  let port = 0;
  const pm = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rest);
  if (pm) {
    host = pm[1];
    port = Number(pm[2]);
  }
  const https = scheme === "https" || scheme === "webdavs" || scheme === "davs";
  switch (scheme) {
    case "sftp":
    case "scp":
    case "ftp":
      return { backend: scheme, host, port, username, patch: { path: decodeURIComponent(path) } };
    case "ftps":
    case "ftpes":
      return { backend: "ftps", host, port, username, patch: { path: decodeURIComponent(path), ftpsMode: scheme === "ftps" && port === 990 ? "implicit" : "explicit" } };
    case "s3":
      // s3://bucket/prefix: AWS, the bucket in the host part.
      return { backend: "s3", host: "", port: 0, username, patch: { bucket: host, path: decodeURIComponent(path), https: true } };
    default:
      return { backend: "webdav", host, port, username, patch: { https, basePath: decodeURIComponent(path) || "/" } };
  }
}
