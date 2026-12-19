/**
 * Parsers for the extra monitor sections (disk I/O, TCP states, temperatures, GPU, listening ports,
 * systemd services, logins, Docker Compose). The shell side lives in src-tauri/src/server_stats.rs.
 */

import { splitSections } from "./serverStats";

// ---------------------------------------------------------------- disk I/O (/proc/diskstats)

export interface DiskIoCounters {
  /** 512-byte sectors since boot. */
  readSectors: number;
  writeSectors: number;
  /** Milliseconds the device spent doing I/O (field 13). */
  ioMs: number;
}

export interface DiskIoStats {
  device: string;
  /** Bytes per second; null on the first sample or after a counter reset. */
  readRate: number | null;
  writeRate: number | null;
  /** 0-100, time the device was busy. */
  busyPercent: number | null;
}

/** Whole disks only: partitions, loop / ram / device-mapper and zram devices are skipped. */
function isWholeDisk(name: string): boolean {
  if (/^(loop|ram|zram|sr|fd|md|dm-|nbd)/.test(name)) return false;
  if (/^(nvme\d+n\d+|mmcblk\d+)$/.test(name)) return true;
  if (/^(nvme\d+n\d+p\d+|mmcblk\d+p\d+)$/.test(name)) return false;
  return /^(sd|vd|xvd|hd)[a-z]+$/.test(name);
}

/** `major minor name reads rmerged rsectors rms writes wmerged wsectors wms inflight ioms ...`. */
export function parseDiskstats(lines: string[]): Record<string, DiskIoCounters> {
  const out: Record<string, DiskIoCounters> = {};
  for (const line of lines) {
    const p = line.trim().split(/\s+/);
    if (p.length < 14) continue;
    const name = p[2];
    if (!isWholeDisk(name)) continue;
    const readSectors = Number(p[5]);
    const writeSectors = Number(p[9]);
    const ioMs = Number(p[12]);
    if (![readSectors, writeSectors, ioMs].every(Number.isFinite)) continue;
    out[name] = { readSectors, writeSectors, ioMs };
  }
  return out;
}

export function computeDiskIo(
  prev: Record<string, DiskIoCounters> | undefined,
  cur: Record<string, DiskIoCounters> | undefined,
  secs: number
): DiskIoStats[] {
  if (!cur) return [];
  return Object.entries(cur)
    .map(([device, c]) => {
      const p = prev?.[device];
      const ok = p && secs > 0 && c.readSectors >= p.readSectors && c.writeSectors >= p.writeSectors && c.ioMs >= p.ioMs;
      return {
        device,
        readRate: ok ? ((c.readSectors - p.readSectors) * 512) / secs : null,
        writeRate: ok ? ((c.writeSectors - p.writeSectors) * 512) / secs : null,
        busyPercent: ok ? Math.min(100, Math.max(0, ((c.ioMs - p.ioMs) / (secs * 1000)) * 100)) : null,
      };
    })
    .sort((a, b) => a.device.localeCompare(b.device));
}

// ---------------------------------------------------------------- TCP connection states

export interface TcpStates {
  established: number;
  listen: number;
  timeWait: number;
  closeWait: number;
  synSent: number;
  synRecv: number;
  finWait: number;
  other: number;
  total: number;
}

/** /proc/net/tcp hex state codes. */
const TCP_HEX: Record<string, keyof TcpStates> = {
  "01": "established",
  "02": "synSent",
  "03": "synRecv",
  "04": "finWait",
  "05": "finWait",
  "06": "timeWait",
  "08": "closeWait",
  "0A": "listen",
};

const TCP_NAMES: Record<string, keyof TcpStates> = {
  ESTAB: "established",
  "ESTAB.": "established",
  LISTEN: "listen",
  "TIME-WAIT": "timeWait",
  "CLOSE-WAIT": "closeWait",
  "SYN-SENT": "synSent",
  "SYN-RECV": "synRecv",
  "FIN-WAIT-1": "finWait",
  "FIN-WAIT-2": "finWait",
};

/** `STATE count` rows from `ss -ant`, or `hex_<code> count` rows from /proc/net/tcp. */
export function parseTcpStates(lines: string[]): TcpStates | null {
  const out: TcpStates = { established: 0, listen: 0, timeWait: 0, closeWait: 0, synSent: 0, synRecv: 0, finWait: 0, other: 0, total: 0 };
  let any = false;
  for (const line of lines) {
    const [key, count] = line.trim().split(/\s+/);
    const n = Number(count);
    if (!key || !Number.isFinite(n)) continue;
    any = true;
    const field = key.startsWith("hex_") ? TCP_HEX[key.slice(4).toUpperCase()] : TCP_NAMES[key.toUpperCase()];
    out[field ?? "other"] += n;
    out.total += n;
  }
  return any ? out : null;
}

// ---------------------------------------------------------------- temperatures

export interface ThermalReading {
  label: string;
  /** Celsius. */
  celsius: number;
}

/** `label|millidegrees` rows; implausible values (<= 0 or > 150 C) are dropped, duplicates are merged. */
export function parseThermal(lines: string[]): ThermalReading[] {
  const out: ThermalReading[] = [];
  const seen = new Map<string, number>();
  for (const line of lines) {
    const i = line.lastIndexOf("|");
    if (i < 0) continue;
    const raw = Number(line.slice(i + 1).trim());
    if (!Number.isFinite(raw)) continue;
    const celsius = Math.abs(raw) >= 1000 ? raw / 1000 : raw;
    if (celsius <= 0 || celsius > 150) continue;
    let label = line.slice(0, i).trim() || "temp";
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    if (n > 1) label = `${label} ${n}`;
    out.push({ label, celsius });
  }
  return out;
}

export type ThermalKind = "cpu" | "storage" | "gpu" | "board";

/** A reading of the default (collapsed) view; `kind` is null when the sensor is shown under its own name. */
export interface KeyThermal {
  kind: ThermalKind | null;
  reading: ThermalReading;
}

/** Colour steps of a temperature; from `THERMAL_WARN` on a reading is never hidden. */
export const THERMAL_WARN = 75;
export const THERMAL_CRIT = 90;

/** Channels that come one per core / per sensor: only in the expanded grid. */
const PER_CORE = /^(?:core|cpu|sensor)\s*#?\d+(?:\s+\d+)?$/i;
const KEY_KINDS: [ThermalKind, RegExp][] = [
  ["cpu", /package id|x86_pkg_temp|tctl|tdie|cpu\d*[-_ ]?thermal|soc[-_ ]?thermal|\bcpu\b/i],
  ["storage", /nvme|drivetemp/i],
  ["gpu", /gpu|radeon|nouveau/i],
  ["board", /acpitz|pch|board|ambient/i],
];

/** Sensor chip and channel: `hwmon:coretemp Core 3` -> `coretemp` + `Core 3`; thermal zones have no chip. */
function splitThermalLabel(label: string): { chip: string; channel: string } {
  const m = /^hwmon:(\S*)\s*(.*)$/.exec(label);
  return m ? { chip: m[1] || "hwmon", channel: m[2] || m[1] } : { chip: "", channel: label };
}

/**
 * The few temperatures shown by default: the hottest one per kind (CPU, storage, GPU, board), plus the
 * hottest sensor of all when it runs hot. Without any known sensor: the three hottest readings.
 */
export function keyThermal(readings: ThermalReading[]): KeyThermal[] {
  const byHeat = [...readings].sort((a, b) => b.celsius - a.celsius);
  const summary = byHeat.filter((r) => !PER_CORE.test(splitThermalLabel(r.label).channel));
  const picked: KeyThermal[] = [];
  for (const [kind, re] of KEY_KINDS) {
    const reading = summary.find((r) => re.test(r.label));
    if (reading) picked.push({ kind, reading });
  }
  if (picked.length === 0) return byHeat.slice(0, 3).map((reading) => ({ kind: null, reading }));
  const hottest = byHeat[0];
  if (hottest.celsius >= THERMAL_WARN && !picked.some((p) => p.reading.celsius >= hottest.celsius)) {
    picked.push({ kind: null, reading: hottest });
  }
  return picked;
}

/** All readings by sensor chip, in the order they were reported (chip "" = thermal zones). */
export function groupThermal(readings: ThermalReading[]): { chip: string; items: { channel: string; celsius: number }[] }[] {
  const groups = new Map<string, { channel: string; celsius: number }[]>();
  for (const r of readings) {
    const { chip, channel } = splitThermalLabel(r.label);
    const items = groups.get(chip);
    if (items) items.push({ channel, celsius: r.celsius });
    else groups.set(chip, [{ channel, celsius: r.celsius }]);
  }
  return [...groups].map(([chip, items]) => ({ chip, items }));
}

// ---------------------------------------------------------------- GPU (nvidia-smi)

export interface GpuCard {
  index: number;
  uuid: string;
  name: string;
  /** P0 (max performance) .. P12 (idle). */
  pstate: string;
  /** 0-100. */
  utilPercent: number | null;
  /** Memory controller busy share, 0-100. */
  memUtilPercent: number | null;
  /** MiB. */
  memUsed: number | null;
  memTotal: number | null;
  memFree: number | null;
  celsius: number | null;
  /** Watts. */
  powerW: number | null;
  powerLimitW: number | null;
  /** 0-100, null for passively cooled cards. */
  fanPercent: number | null;
}

export interface GpuProcess {
  pid: number;
  /** Index of the card the process runs on (-1 when the UUID is unknown). */
  gpu: number;
  /** MiB. */
  memUsed: number | null;
  user: string;
  name: string;
}

export interface GpuSnapshot {
  status: "ok" | "none" | "error";
  /** First lines of nvidia-smi's error output when status is "error". */
  error: string;
  driver: string;
  cuda: string;
  cards: GpuCard[];
  processes: GpuProcess[];
}

function numOrNull(raw: string | undefined): number | null {
  const n = Number((raw ?? "").trim());
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) ? n : null;
}

/** Output of the GPU script (`server_stats_gpu`). */
export function parseGpu(text: string): GpuSnapshot {
  const sec = splitSections(text);
  const status = (sec.get("gpu_status") ?? [])[0]?.trim();
  const empty: GpuSnapshot = { status: "none", error: "", driver: "", cuda: "", cards: [], processes: [] };
  if (status === "error") return { ...empty, status: "error", error: (sec.get("gpu_status") ?? []).slice(1).join("\n").trim() };
  if (status !== "ok") return empty;
  const drv = sec.get("gpu_driver") ?? [];
  const driver = (drv.find((l) => /^\s*\d/.test(l)) ?? "").trim();
  const cuda = (drv.join(" ").match(/CUDA[A-Za-z ]*Version:\s*([\d.]+)/) ?? [])[1] ?? "";
  const cards: GpuCard[] = [];
  for (const line of sec.get("gpu_cards") ?? []) {
    const p = line.split(",").map((x) => x.trim());
    if (p.length < 13) continue;
    const index = Number(p[0]);
    if (!Number.isFinite(index) || p[0] === "") continue;
    cards.push({
      index,
      uuid: p[1],
      name: p[2],
      pstate: p[3],
      utilPercent: numOrNull(p[4]),
      memUtilPercent: numOrNull(p[5]),
      memUsed: numOrNull(p[6]),
      memTotal: numOrNull(p[7]),
      memFree: numOrNull(p[8]),
      celsius: numOrNull(p[9]),
      powerW: numOrNull(p[10]),
      powerLimitW: numOrNull(p[11]),
      fanPercent: numOrNull(p[12]),
    });
  }
  const byUuid = new Map(cards.map((c) => [c.uuid, c.index]));
  const processes: GpuProcess[] = [];
  for (const line of sec.get("gpu_procs") ?? []) {
    const p = line.split("|");
    if (p.length < 5) continue;
    const pid = Number(p[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    processes.push({
      pid,
      gpu: byUuid.get(p[0].trim()) ?? -1,
      memUsed: numOrNull(p[2]),
      user: p[3].trim(),
      name: p.slice(4).join("|").trim(),
    });
  }
  processes.sort((x, y) => (y.memUsed ?? -1) - (x.memUsed ?? -1) || x.pid - y.pid);
  return { status: "ok", error: "", driver, cuda, cards, processes };
}

export interface GpuSummary {
  count: number;
  maxUtil: number | null;
  /** MiB, summed over the cards that report memory. */
  memUsed: number;
  memTotal: number;
  maxCelsius: number | null;
}

export function summarizeGpus(cards: GpuCard[]): GpuSummary {
  const max = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x != null);
    return v.length ? Math.max(...v) : null;
  };
  return {
    count: cards.length,
    maxUtil: max(cards.map((c) => c.utilPercent)),
    memUsed: cards.reduce((a, c) => a + (c.memUsed ?? 0), 0),
    memTotal: cards.reduce((a, c) => a + (c.memTotal ?? 0), 0),
    maxCelsius: max(cards.map((c) => c.celsius)),
  };
}

/** Free-text filter of the GPU process list: PID, GPU index (`gpu1` or `#1` also work), user or name. */
export function filterGpuProcesses(list: GpuProcess[], query: string): GpuProcess[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  const gpuQ = q.match(/^(?:gpu\s*|#)(\d+)$/);
  return list.filter((p) => {
    if (gpuQ) return p.gpu === Number(gpuQ[1]);
    return (
      String(p.pid).includes(q) ||
      (p.gpu >= 0 && String(p.gpu) === q) ||
      p.user.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q)
    );
  });
}

// ---------------------------------------------------------------- listening ports

export interface ListeningPort {
  proto: "tcp" | "udp";
  /** Address without the port: `0.0.0.0`, `::`, `127.0.0.1` ... */
  address: string;
  port: number;
  pid: number | null;
  process: string;
}

export type PortsResult = { mode: "ss" | "netstat" | "none"; ports: ListeningPort[] };

function splitHostPort(addr: string): { address: string; port: number } | null {
  const i = addr.lastIndexOf(":");
  if (i < 0) return null;
  const port = Number(addr.slice(i + 1));
  if (!Number.isFinite(port)) return null;
  const address = addr.slice(0, i).replace(/^\[|\]$/g, "");
  return { address, port };
}

/** `users:(("sshd",pid=812,fd=3),("nginx",pid=9,fd=6))` (ss) or `812/sshd` (netstat). */
function ownerOf(text: string): { pid: number | null; process: string } {
  const ss = /\("([^"]*)",pid=(\d+)/.exec(text);
  if (ss) return { pid: Number(ss[2]), process: ss[1] };
  const ns = /(\d+)\/(\S+)\s*$/.exec(text);
  if (ns) return { pid: Number(ns[1]), process: ns[2] };
  return { pid: null, process: "" };
}

export function parsePorts(text: string): PortsResult {
  const sec = splitSections(text);
  const modeRaw = (sec.get("ports_mode") ?? [])[0] ?? "none";
  const mode = modeRaw === "ss" || modeRaw === "netstat" ? modeRaw : "none";
  const ports: ListeningPort[] = [];
  const seen = new Set<string>();
  // `ports_mode` swallows the rows: splitSections only keeps lines after a `@@` header, which is the mode line.
  for (const line of sec.get("ports_mode") ?? []) {
    if (line === modeRaw) continue;
    const p = line.trim().split(/\s+/);
    let proto: string;
    let local: string;
    if (mode === "ss") {
      // Netid State Recv-Q Send-Q Local:Port Peer:Port Process
      if (p.length < 5) continue;
      proto = p[0];
      local = p[4];
    } else {
      // Proto Recv-Q Send-Q Local Foreign [State] PID/Program
      if (p.length < 5) continue;
      proto = p[0];
      local = p[3];
    }
    const kind = proto.startsWith("tcp") ? "tcp" : proto.startsWith("udp") ? "udp" : null;
    const hp = splitHostPort(local);
    if (!kind || !hp) continue;
    const owner = ownerOf(line);
    const key = `${kind}/${hp.address}/${hp.port}/${owner.pid ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({ proto: kind, address: hp.address, port: hp.port, ...owner });
  }
  ports.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
  return { mode, ports };
}

// ---------------------------------------------------------------- systemd services

export interface SystemdUnit {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
  /** enabled / disabled / static / masked ... ("" when unknown). */
  enabled: string;
}

export type ServicesResult = { available: boolean; units: SystemdUnit[] };

export function parseServices(text: string): ServicesResult {
  const sec = splitSections(text);
  if (((sec.get("systemd") ?? [])[0] ?? "none") !== "ok") return { available: false, units: [] };
  const enabled = new Map<string, string>();
  for (const line of sec.get("enabled") ?? []) {
    const i = line.indexOf("|");
    if (i > 0) enabled.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const units: SystemdUnit[] = [];
  for (const line of sec.get("units") ?? []) {
    const p = line.split("|");
    if (p.length < 4 || !p[0].endsWith(".service")) continue;
    units.push({
      unit: p[0],
      load: p[1],
      active: p[2],
      sub: p[3],
      description: p.slice(4).join("|").trim(),
      enabled: enabled.get(p[0]) ?? "",
    });
  }
  // Failed first, then active, then the rest; alphabetical inside each group.
  const rank = (u: SystemdUnit) => (u.active === "failed" ? 0 : u.active === "active" ? 1 : 2);
  units.sort((a, b) => rank(a) - rank(b) || a.unit.localeCompare(b.unit));
  return { available: true, units };
}

// ---------------------------------------------------------------- logins (who / last)

export interface LoginSession {
  user: string;
  tty: string;
  /** Raw login time text. */
  since: string;
  /** Remote address in parentheses, "" for local sessions. */
  from: string;
}

export interface LoginRecord {
  user: string;
  tty: string;
  from: string;
  /** The remaining `last` columns (login time, duration, still logged in ...). */
  detail: string;
}

export function parseLogins(text: string): { sessions: LoginSession[]; history: LoginRecord[] } {
  const sec = splitSections(text);
  const sessions: LoginSession[] = [];
  for (const line of sec.get("who") ?? []) {
    const m = /^(\S+)\s+(\S+)\s+(.*?)(?:\s+\(([^)]*)\))?$/.exec(line.trim());
    if (m) sessions.push({ user: m[1], tty: m[2], since: m[3], from: m[4] ?? "" });
  }
  const history: LoginRecord[] = [];
  for (const line of sec.get("last") ?? []) {
    const t = line.trim();
    if (!t || /^(wtmp|btmp) begins/.test(t)) continue;
    const p = t.split(/\s+/);
    if (p.length < 3 || p[0] === "reboot" || p[0] === "shutdown") continue;
    // user tty [host] day mon dd hh:mm ...: host is missing for local logins.
    const hostLike = /^[\w.:-]+$/.test(p[2]) && !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/.test(p[2]);
    const from = hostLike ? p[2] : "";
    history.push({ user: p[0], tty: p[1], from, detail: p.slice(hostLike ? 3 : 2).join(" ") });
  }
  return { sessions, history };
}

// ---------------------------------------------------------------- Docker Compose

export type ComposeStatus = "ok" | "not_installed" | "no_compose" | "permission_denied" | "daemon_down";

export interface ComposeContainer {
  service: string;
  name: string;
  state: string;
  status: string;
  image: string;
}

export interface ComposeProject {
  name: string;
  /** Raw status text from `compose ls` (`running(2)`, `exited(1), running(1)`). */
  status: string;
  /** Comma separated compose file paths (absolute), "" when unknown. */
  configFiles: string;
  containers: ComposeContainer[];
  running: number;
  total: number;
}

export interface ComposeSnapshot {
  status: ComposeStatus;
  /** `docker compose` (v2) or `docker-compose` (v1). */
  bin: string;
  projects: ComposeProject[];
}

/** Project working directory = folder of the first compose file. */
export function composeProjectDir(p: ComposeProject): string {
  const first = p.configFiles.split(",")[0]?.trim() ?? "";
  const i = first.lastIndexOf("/");
  return i > 0 ? first.slice(0, i) : "";
}

function parseComposeLs(lines: string[]): { name: string; status: string; configFiles: string }[] {
  const joined = lines.join("\n").trim();
  if (!joined) return [];
  // v2: a JSON array (`--format json`).
  if (joined.startsWith("[")) {
    try {
      const rows = JSON.parse(joined) as { Name?: string; Status?: string; ConfigFiles?: string }[];
      return rows
        .filter((r) => r && r.Name)
        .map((r) => ({ name: String(r.Name), status: String(r.Status ?? ""), configFiles: String(r.ConfigFiles ?? "") }));
    } catch {
      return [];
    }
  }
  // v1: NAME STATUS CONFIG FILES (table, columns separated by 2+ spaces).
  const out: { name: string; status: string; configFiles: string }[] = [];
  for (const line of lines) {
    if (/^NAME\s+/i.test(line.trim())) continue;
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length >= 2 && cols[0]) out.push({ name: cols[0], status: cols[1], configFiles: cols[2] ?? "" });
  }
  return out;
}

export function parseCompose(text: string): ComposeSnapshot {
  const sec = splitSections(text);
  const statusRaw = (sec.get("compose_status") ?? [])[0] ?? "";
  const known: ComposeStatus[] = ["ok", "not_installed", "no_compose", "permission_denied", "daemon_down"];
  const status = (known as string[]).includes(statusRaw) ? (statusRaw as ComposeStatus) : "daemon_down";
  const bin = (sec.get("compose_bin") ?? [])[0] ?? "docker compose";
  if (status !== "ok") return { status, bin, projects: [] };
  const byProject = new Map<string, ComposeContainer[]>();
  for (const line of sec.get("compose_containers") ?? []) {
    const p = line.split("|");
    if (p.length < 6 || !p[0]) continue;
    const list = byProject.get(p[0]) ?? [];
    list.push({ service: p[1], name: p[2], state: p[3], status: p[4], image: p.slice(5).join("|") });
    byProject.set(p[0], list);
  }
  const projects: ComposeProject[] = parseComposeLs(sec.get("compose_ls") ?? []).map((r) => {
    const containers = byProject.get(r.name) ?? [];
    return {
      ...r,
      configFiles: r.configFiles,
      containers: containers.sort((a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name)),
      running: containers.filter((c) => c.state === "running").length,
      total: containers.length,
    };
  });
  projects.sort((a, b) => Number(b.running > 0) - Number(a.running > 0) || a.name.localeCompare(b.name));
  return { status, bin, projects };
}
