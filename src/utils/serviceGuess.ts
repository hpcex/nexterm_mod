// Recognizing database and remote desktop services in the server monitor (listening ports and
// Docker containers), and the addresses to reach them at through the monitored SSH session.
// The route ends on that server, so a wildcard or loopback listener is reached at its loopback.
import type { DbEngine } from "../types/domain";
import { DB_ENGINE_LABELS, dbDefaultPort, dbEngineLabel } from "./dbSession";

export type KnownService =
  | { kind: "db"; engine: DbEngine; variant?: string }
  | { kind: "desktop"; protocol: "rdp" | "vnc" };

export type ServiceGuess = KnownService | null;

const db = (engine: DbEngine, variant?: string): KnownService => (variant ? { kind: "db", engine, variant } : { kind: "db", engine });
const desktop = (protocol: "rdp" | "vnc"): KnownService => ({ kind: "desktop", protocol });

const isVncPort = (port: number) => port >= 5900 && port <= 5999;
/** Ports a VNC server opens besides VNC itself: the Java viewer over HTTP (58xx) and X11 (60xx). */
const isVncSidePort = (port: number) => (port >= 5800 && port <= 5899) || (port >= 6000 && port <= 6063);

/** "MySQL", "MariaDB", "RDP" … */
export function serviceLabel(s: KnownService): string {
  return s.kind === "db" ? dbEngineLabel({ engine: s.engine, variant: s.variant ?? "" }) : s.protocol.toUpperCase();
}

/** The port a service listens on by default. */
export function serviceDefaultPort(s: KnownService): number {
  if (s.kind === "db") return dbDefaultPort(s.engine, s.variant ?? "");
  return s.protocol === "rdp" ? 3389 : 5900;
}

/** Engines offered under "Connect as database" (everything but SQLite, a local file). */
export const LINK_DB_ENGINES: DbEngine[] = (Object.keys(DB_ENGINE_LABELS) as DbEngine[]).filter((e) => e !== "sqlite");

// ---------------------------------------------------------------- listening ports

/** Process names (lower case) and what they serve on a port; null = that port is not it. */
const PROCESSES: { names: string[]; on: (port: number) => ServiceGuess }[] = [
  // 33060 is the X Protocol, which the MySQL driver does not speak.
  { names: ["mysqld"], on: (port) => (port === 33060 ? null : db("mysql")) },
  { names: ["mariadbd"], on: () => db("mysql", "mariadb") },
  // 10080 is TiDB's HTTP status port.
  { names: ["tidb-server"], on: (port) => (port === 10080 ? null : db("mysql", "tidb")) },
  { names: ["postgres", "postmaster"], on: () => db("postgres") },
  { names: ["redis-server", "valkey-server", "keydb-server"], on: () => db("redis") },
  { names: ["mongod", "mongos"], on: () => db("mongodb") },
  { names: ["sqlservr"], on: () => db("sqlserver") },
  // The ClickHouse driver uses the HTTP interface; 9000 (native), 9009 (replication) are not it.
  { names: ["clickhouse-server", "clickhouse"], on: (port) => (port === 8123 ? db("clickhouse") : null) },
  { names: ["xrdp"], on: () => desktop("rdp") },
  // GNOME Remote Desktop serves RDP, and VNC on 59xx when that backend is on.
  { names: ["gnome-remote-desktop-daemon"], on: (port) => desktop(isVncPort(port) ? "vnc" : "rdp") },
  {
    names: ["xvnc", "x11vnc", "xtigervnc", "xtightvnc", "wayvnc", "vncserver-x11-core", "vino-server", "krfb"],
    on: (port) => (isVncSidePort(port) ? null : desktop("vnc")),
  },
];

/**
 * Whether a process name as `ss` / `netstat` shows it is `full`: the kernel keeps 15 characters
 * of a command name (`gnome-remote-de`), netstat may cut it shorter.
 */
function sameProcess(shown: string, full: string): boolean {
  return shown === full || (shown.length >= 10 && full.startsWith(shown));
}

const processName = (process: string) => process.trim().toLowerCase().split("/").pop() ?? "";

function processRule(name: string) {
  return name ? PROCESSES.find((r) => r.names.some((n) => sameProcess(name, n))) ?? null : null;
}

/** Processes that listen for another one: Docker / Podman published ports, SSH and kubectl forwards. */
const FORWARDERS = new Set(["docker-proxy", "rootlessport", "rootlesskit", "slirp4netns", "pasta", "conmon", "sshd", "ssh", "socat", "kubectl"]);

/** A service by its well-known port alone. */
export function guessByPort(port: number): ServiceGuess {
  switch (port) {
    case 3306:
      return db("mysql");
    case 5432:
      return db("postgres");
    case 6379:
      return db("redis");
    case 27017:
      return db("mongodb");
    case 1433:
      return db("sqlserver");
    case 8123:
      return db("clickhouse");
    case 3389:
      return desktop("rdp");
  }
  return isVncPort(port) ? desktop("vnc") : null;
}

export interface PortLike {
  proto: string;
  port: number;
  pid: number | null;
  process: string;
}

/**
 * The database / remote desktop service on a listening port: by the owning process when it is a
 * known server; by the well-known port when the process is not shown (`ss` without the right to
 * see other users' processes) or only forwards the port (`docker-proxy`, `sshd` …). `all` is the
 * whole port list, to leave out Redis' cluster bus (the client port + 10000).
 */
export function guessListeningPort(p: PortLike, all: PortLike[] = []): ServiceGuess {
  if (p.proto !== "tcp") return null;
  const name = processName(p.process);
  const rule = processRule(name);
  if (rule) {
    const guess = rule.on(p.port);
    if (guess?.kind === "db" && guess.engine === "redis" && p.pid != null && p.port > 10000) {
      const bus = all.some((o) => o.proto === "tcp" && o.pid === p.pid && o.port === p.port - 10000);
      if (bus) return null;
    }
    return guess;
  }
  return !name || FORWARDERS.has(name) ? guessByPort(p.port) : null;
}

// ---------------------------------------------------------------- addresses

const WILDCARDS = new Set(["", "*", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]);

/**
 * The host to connect to for a listen address, as seen from the server itself: a wildcard
 * (`0.0.0.0`, `::`, `*`) is reached at `127.0.0.1`, `::1` at `::1`, any other address (another
 * loopback such as `127.0.0.53`, or an interface address) at itself.
 */
export function connectHost(address: string): string {
  let a = address.trim().replace(/^\[(.*)\]$/, "$1");
  if (WILDCARDS.has(a)) return "127.0.0.1";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) a = mapped[1];
  // `ss` shows the interface of a bound IPv4 address: 127.0.0.53%lo.
  if (/^\d+\.\d+\.\d+\.\d+%/.test(a)) a = a.slice(0, a.indexOf("%"));
  return a;
}

/** `host:port`, with an IPv6 host in brackets. */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

const HTTPS_PORTS = new Set([443, 6443, 8443, 9443]);

/** `http://127.0.0.1:8080/` for a listen address and port (https on the usual TLS ports). */
export function httpUrlFor(address: string, port: number): string {
  const host = connectHost(address);
  const https = HTTPS_PORTS.has(port);
  const scheme = https ? "https" : "http";
  const urlHost = host.includes(":") ? `[${host.replace(/%/g, "%25")}]` : host;
  const dflt = https ? port === 443 : port === 80;
  return `${scheme}://${urlHost}${dflt ? "" : `:${port}`}/`;
}

// ---------------------------------------------------------------- Docker

export interface ContainerPort {
  /** Host address it is published on (`0.0.0.0`, `::`, `127.0.0.1` …); null when only exposed. */
  hostAddress: string | null;
  hostPort: number | null;
  containerPort: number;
  proto: "tcp" | "udp" | "sctp";
}

/** Ports of one range at most, so `1-65535/tcp` stays a short list. */
const MAX_RANGE = 32;

/**
 * `docker ps --format '{{.Ports}}'`: `0.0.0.0:5432->5432/tcp, :::5432->5432/tcp`,
 * `[::]:8080-8081->80-81/tcp`, `6379/tcp` (exposed, not published).
 */
export function parseContainerPorts(text: string): ContainerPort[] {
  const out: ContainerPort[] = [];
  for (const raw of text.split(",")) {
    const m = /^(?:(.*):(\d+)(?:-(\d+))?->)?(\d+)(?:-(\d+))?\/(tcp|udp|sctp)$/i.exec(raw.trim());
    if (!m) continue;
    const proto = m[6].toLowerCase() as ContainerPort["proto"];
    const cFrom = Number(m[4]);
    const cTo = m[5] ? Number(m[5]) : cFrom;
    const published = m[2] !== undefined;
    const hFrom = published ? Number(m[2]) : null;
    const hTo = published ? (m[3] ? Number(m[3]) : hFrom) : null;
    const address = published ? m[1].replace(/^\[(.*)\]$/, "$1") : null;
    const count = Math.min(Math.max(cTo - cFrom, (hTo ?? 0) - (hFrom ?? 0), 0) + 1, MAX_RANGE);
    for (let i = 0; i < count; i++) {
      const containerPort = cFrom === cTo ? cFrom : cFrom + i;
      if (containerPort > cTo) break;
      const hostPort = hFrom === null ? null : hFrom === hTo ? hFrom : hFrom + i;
      out.push({ hostAddress: address, hostPort, containerPort, proto });
    }
  }
  return out;
}

/** Where a container's TCP port is reached: a host, or null for the container's own IP. */
export interface ServiceEndpoint {
  host: string | null;
  port: number;
  containerPort: number;
}

/**
 * The TCP ports of a container to connect to, by container port: the published host port
 * (an IPv4 address preferred over the matching IPv6 one), else the container IP and the port.
 */
export function containerEndpoints(ports: ContainerPort[]): ServiceEndpoint[] {
  const out: ServiceEndpoint[] = [];
  const seen = new Set<string>();
  const tcp = ports.filter((p) => p.proto === "tcp");
  const published = tcp.filter((p) => p.hostPort !== null);
  // IPv4 first, so `0.0.0.0:5432` wins over `:::5432` of the same mapping.
  const ordered = [...published].sort((a, b) => Number((a.hostAddress ?? "").includes(":")) - Number((b.hostAddress ?? "").includes(":")));
  for (const p of ordered) {
    const key = `${p.containerPort}/${p.hostPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host: connectHost(p.hostAddress ?? ""), port: p.hostPort!, containerPort: p.containerPort });
  }
  const publishedPorts = new Set(published.map((p) => p.containerPort));
  for (const p of tcp) {
    if (p.hostPort !== null || publishedPorts.has(p.containerPort) || seen.has(`${p.containerPort}/`)) continue;
    seen.add(`${p.containerPort}/`);
    out.push({ host: null, port: p.containerPort, containerPort: p.containerPort });
  }
  return out.sort((a, b) => a.containerPort - b.containerPort || a.port - b.port);
}

/** Words of an image's repository (registry and path included, tag and digest dropped). */
export function imageWords(image: string): string[] {
  let s = image.trim().toLowerCase().split("@")[0];
  const colon = s.lastIndexOf(":");
  if (colon > s.lastIndexOf("/")) s = s.slice(0, colon);
  return s.split(/[/._-]+/).filter(Boolean);
}

/** Images that carry a database's name but are not the server: web UIs, exporters, clients … */
const NOT_A_SERVER = new Set([
  "exporter", "express", "commander", "insight", "redisinsight", "admin", "pgadmin", "pgadmin4", "phpmyadmin",
  "adminer", "operator", "backup", "ui", "web", "gui", "dashboard", "client", "cli",
]);

/** Image words, strongest first ("percona-server-mongodb" is MongoDB, plain "percona" is MySQL). */
const IMAGE_WORDS: [string[], KnownService][] = [
  [["mongo", "mongodb"], db("mongodb")],
  [["postgres", "postgresql", "postgis", "timescale", "timescaledb", "pgvector"], db("postgres")],
  [["redis", "valkey", "keydb"], db("redis")],
  [["clickhouse"], db("clickhouse")],
  [["mssql"], db("sqlserver")],
  [["mariadb"], db("mysql", "mariadb")],
  [["tidb"], db("mysql", "tidb")],
  [["mysql"], db("mysql")],
  [["percona"], db("mysql")],
];

/** The database a container image is, by its name. */
export function guessImage(image: string): ServiceGuess {
  const words = imageWords(image);
  if (!words.length || words.some((w) => NOT_A_SERVER.has(w))) return null;
  for (const [names, guess] of IMAGE_WORDS) if (names.some((n) => words.includes(n))) return guess;
  // mcr.microsoft.com/azure-sql-edge
  if (words.includes("azure") && words.includes("sql")) return db("sqlserver");
  return null;
}

/**
 * The service a container runs and the port to reach it on: by image name (on the engine's
 * default container port, else its first port, else the container IP and the default port), else
 * by a well-known container port.
 */
export function guessContainer(image: string, endpoints: ServiceEndpoint[]): { guess: KnownService; endpoint: ServiceEndpoint } | null {
  const byImage = guessImage(image);
  if (byImage) {
    const want = serviceDefaultPort(byImage);
    const endpoint =
      endpoints.find((e) => e.containerPort === want) ??
      // ClickHouse is only reachable on its HTTP port.
      (byImage.kind === "db" && byImage.engine === "clickhouse" ? undefined : endpoints[0]) ??
      { host: null, port: want, containerPort: want };
    return { guess: byImage, endpoint };
  }
  for (const endpoint of endpoints) {
    const guess = guessByPort(endpoint.containerPort);
    if (guess) return { guess, endpoint };
  }
  return null;
}

/** The first IP address in `docker inspect` output (one network's address per word). */
export function firstContainerIp(text: string): string | null {
  for (const word of text.split(/\s+/)) {
    const w = word.trim();
    if (/^\d+\.\d+\.\d+\.\d+$/.test(w) || /^[0-9a-f:]+:[0-9a-f:]*$/i.test(w)) return w;
  }
  return null;
}
