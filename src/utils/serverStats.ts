import {
  computeDiskIo,
  parseDiskstats,
  parseTcpStates,
  parseThermal,
  type DiskIoCounters,
  type DiskIoStats,
  type TcpStates,
  type ThermalReading,
} from "./serverStatsExtra";

/**
 * Server resource monitor: parse the raw output of the sampling script
 * (src-tauri/src/server_stats.rs: /proc/stat, /proc/meminfo, /proc/loadavg, /proc/net/dev,
 * /proc/uptime, `df -P -k`) and turn two consecutive samples into rates.
 */

export interface CpuTimes {
  /** All jiffies (user .. steal; guest time is already part of user / nice). */
  total: number;
  /** idle + iowait. */
  idle: number;
}

export interface NicCounters {
  rx: number;
  tx: number;
}

export interface DiskUsage {
  filesystem: string;
  mount: string;
  /** Bytes. */
  size: number;
  used: number;
  avail: number;
  /** 0-100. */
  percent: number;
}

/** One parsed sample, before any rate is known. */
export interface RawSample {
  /** Client clock (ms), the fallback time base. */
  at: number;
  cpu: CpuTimes | null;
  cores: number;
  /** Per-core jiffies (`cpu0`, `cpu1` ...), in core order; empty when /proc/stat is hidden. */
  coreTimes?: CpuTimes[];
  /** Bytes. */
  memTotal: number;
  memAvailable: number;
  swapTotal: number;
  swapFree: number;
  load: [number, number, number] | null;
  /** Server uptime in seconds (also the preferred time base for rates). */
  uptime: number | null;
  nics: Record<string, NicCounters>;
  disks: DiskUsage[];
  /** Android (`dumpsys battery`), else null. */
  battery?: BatteryInfo | null;
  /** Whole-disk I/O counters (/proc/diskstats). */
  diskio?: Record<string, DiskIoCounters>;
  tcp?: TcpStates | null;
  thermal?: ThermalReading[];
}

export interface BatteryInfo {
  /** 0-100. */
  level: number;
  /** "charging" | "discharging" | "full" | "not charging" | "unknown" */
  status: string;
  /** AC / USB / wireless, or "" on battery. */
  plugged: string;
  /** Celsius. */
  temperature: number | null;
  health: string;
}

export type ParseResult = { supported: true; sample: RawSample } | { supported: false; os: string };

export interface NicStats {
  name: string;
  /** Bytes per second; null on the first sample or after a counter reset. */
  rxRate: number | null;
  txRate: number | null;
  rxTotal: number;
  txTotal: number;
  virtual: boolean;
}

export interface ServerStats {
  /** 0-100, null until two samples exist. */
  cpuPercent: number | null;
  cores: number;
  /** 0-100 per core (null until two samples exist or when a core went offline), in core order. */
  corePercents: (number | null)[];
  memTotal: number;
  memUsed: number;
  memPercent: number;
  swapTotal: number;
  swapUsed: number;
  swapPercent: number;
  load: [number, number, number] | null;
  uptime: number | null;
  nics: NicStats[];
  /** Sum over physical interfaces (no loopback, bridges, veth ...). */
  rxRate: number | null;
  txRate: number | null;
  disks: DiskUsage[];
  battery: BatteryInfo | null;
  /** Per whole disk read / write rate and busy percent. */
  diskIo: DiskIoStats[];
  /** Sum over all disks, null until a rate is known. */
  diskReadRate: number | null;
  diskWriteRate: number | null;
  tcp: TcpStates | null;
  thermal: ThermalReading[];
}

/** Split the script output into `@@name` sections. */
export function splitSections(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const m = /^@@(\w+)(.*)$/.exec(line);
    if (m) {
      current = [];
      out.set(m[1], current);
      if (m[2].trim()) current.push(m[2].trim());
      continue;
    }
    if (current && line) current.push(line);
  }
  return out;
}

function cpuTimesOf(parts: string[]): CpuTimes | null {
  // user nice system idle iowait irq softirq steal [guest guest_nice]
  const v = parts.slice(1, 9).map((x) => Number(x) || 0);
  if (v.length < 4) return null;
  return { total: v.reduce((a, b) => a + b, 0), idle: v[3] + (v[4] ?? 0) };
}

/** The aggregate `cpu` line of /proc/stat, the number of `cpuN` lines, and each core's times. */
export function parseProcStat(lines: string[]): { cpu: CpuTimes | null; cores: number; coreTimes: CpuTimes[] } {
  let cpu: CpuTimes | null = null;
  let cores = 0;
  const byIndex = new Map<number, CpuTimes>();
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === "cpu") {
      cpu = cpuTimesOf(parts);
    } else if (/^cpu\d+$/.test(parts[0])) {
      cores++;
      const t = cpuTimesOf(parts);
      if (t) byIndex.set(Number(parts[0].slice(3)), t);
    }
  }
  const coreTimes = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  return { cpu, cores, coreTimes };
}

/** Busy percentage between two readings of one CPU line; null when no time passed. */
export function cpuBusyPercent(prev: CpuTimes | undefined, cur: CpuTimes | undefined): number | null {
  if (!prev || !cur) return null;
  const dTotal = cur.total - prev.total;
  const dIdle = cur.idle - prev.idle;
  if (dTotal <= 0 || dIdle < 0) return null;
  return Math.min(100, Math.max(0, ((dTotal - dIdle) / dTotal) * 100));
}

/** /proc/meminfo in bytes. MemAvailable when the kernel has it (3.14+), else estimated. */
export function parseMeminfo(lines: string[]): { memTotal: number; memAvailable: number; swapTotal: number; swapFree: number } {
  const kb = new Map<string, number>();
  for (const line of lines) {
    const m = /^(\w+(?:\(\w+\))?):\s+(\d+)/.exec(line.trim());
    if (m) kb.set(m[1], Number(m[2]));
  }
  const get = (k: string) => (kb.get(k) ?? 0) * 1024;
  const memTotal = get("MemTotal");
  const available = kb.has("MemAvailable")
    ? get("MemAvailable")
    : get("MemFree") + get("Buffers") + get("Cached") + get("SReclaimable") - get("Shmem");
  return {
    memTotal,
    memAvailable: Math.min(memTotal, Math.max(0, available)),
    swapTotal: get("SwapTotal"),
    swapFree: Math.min(get("SwapTotal"), get("SwapFree")),
  };
}

export function parseLoadavg(lines: string[]): [number, number, number] | null {
  const parts = (lines[0] ?? "").trim().split(/\s+/).slice(0, 3).map(Number);
  return parts.length === 3 && parts.every((n) => Number.isFinite(n)) ? [parts[0], parts[1], parts[2]] : null;
}

export function parseUptime(lines: string[]): number | null {
  const n = Number((lines[0] ?? "").trim().split(/\s+/)[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** /proc/net/dev: `iface: rx_bytes rx_packets ... (8 rx fields) tx_bytes ...`. */
export function parseNetDev(lines: string[]): Record<string, NicCounters> {
  const out: Record<string, NicCounters> = {};
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const name = line.slice(0, idx).trim();
    const fields = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (!name || fields.length < 9 || !Number.isFinite(fields[0]) || !Number.isFinite(fields[8])) continue;
    out[name] = { rx: fields[0], tx: fields[8] };
  }
  return out;
}

const PSEUDO_FS = /^(rootfs|tmpfs|devtmpfs|udev|overlay|shm|none|proc|sysfs|cgroup2?|devfs|efivarfs)$/;
const PSEUDO_MOUNT = /^\/(dev|proc|sys|run|snap)(\/|$)|^\/var\/lib\/docker\/|^\/boot\/efi$/;

/**
 * `df -P -k` (1024-byte blocks). Pseudo / container file systems and squashfs snaps are
 * dropped; a long file system name may wrap onto its own line (handled).
 */
export function parseDf(lines: string[]): DiskUsage[] {
  const out: DiskUsage[] = [];
  const seen = new Set<string>();
  let pending = "";
  for (const raw of lines) {
    const line = pending ? `${pending} ${raw.trim()}` : raw.trim();
    if (/^Filesystem\s/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 6) {
      pending = parts.length === 1 ? line : "";
      continue;
    }
    pending = "";
    // Mount points may contain spaces: the first five fields are fixed.
    const [filesystem, size, used, avail, pct] = parts;
    const mount = parts.slice(5).join(" ");
    const sizeKb = Number(size);
    if (!Number.isFinite(sizeKb) || sizeKb <= 0) continue;
    if (PSEUDO_FS.test(filesystem) || PSEUDO_MOUNT.test(mount) || filesystem.startsWith("/dev/loop")) continue;
    // Bind mounts of the same device show up more than once.
    if (seen.has(filesystem) && filesystem.startsWith("/dev/")) continue;
    seen.add(filesystem);
    const usedB = (Number(used) || 0) * 1024;
    const availB = (Number(avail) || 0) * 1024;
    const pctN = Number(pct.replace("%", ""));
    out.push({
      filesystem,
      mount,
      size: sizeKb * 1024,
      used: usedB,
      avail: availB,
      percent: Number.isFinite(pctN) ? pctN : usedB + availB > 0 ? Math.round((usedB / (usedB + availB)) * 100) : 0,
    });
  }
  return out;
}

/** `dumpsys battery`: "  level: 87", "  status: 2", "  AC powered: true", "  temperature: 312". */
export function parseBattery(lines: string[]): BatteryInfo | null {
  const kv = new Map<string, string>();
  for (const line of lines) {
    const i = line.indexOf(":");
    if (i > 0) kv.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  const level = Number(kv.get("level"));
  const scale = Number(kv.get("scale")) || 100;
  if (!Number.isFinite(level) || !kv.has("level")) return null;
  const statuses: Record<string, string> = { "1": "unknown", "2": "charging", "3": "discharging", "4": "not charging", "5": "full" };
  const healths: Record<string, string> = { "1": "unknown", "2": "good", "3": "overheat", "4": "dead", "5": "over voltage", "6": "failure", "7": "cold" };
  const plugged = ["AC", "USB", "Wireless", "Dock"].filter((k) => kv.get(`${k.toLowerCase()} powered`) === "true").join(" / ");
  const temp = Number(kv.get("temperature"));
  return {
    level: Math.round((level / scale) * 100),
    status: statuses[kv.get("status") ?? ""] ?? "unknown",
    plugged,
    temperature: Number.isFinite(temp) && kv.has("temperature") ? temp / 10 : null,
    health: healths[kv.get("health") ?? ""] ?? "unknown",
  };
}

/** Parse one sampling script output. Non-Linux hosts (no /proc) report `supported: false`. */
export function parseServerSample(text: string, at: number): ParseResult {
  const sec = splitSections(text);
  if (sec.has("unsupported")) return { supported: false, os: (sec.get("unsupported") ?? [])[0] ?? "" };
  // Android 8+ hides /proc/stat from the shell user: CPU then stays unknown.
  const cpuLines = sec.get("cpu") ?? [];
  const memLines = sec.get("mem");
  if (!memLines) return { supported: false, os: "" };
  const { cpu, cores, coreTimes } = parseProcStat(cpuLines);
  const mem = parseMeminfo(memLines);
  if (!cpu && mem.memTotal === 0) return { supported: false, os: "" };
  return {
    supported: true,
    sample: {
      at,
      cpu,
      cores,
      coreTimes,
      ...mem,
      load: parseLoadavg(sec.get("load") ?? []),
      uptime: parseUptime(sec.get("uptime") ?? []),
      nics: parseNetDev(sec.get("net") ?? []),
      disks: parseDf(sec.get("df") ?? []),
      battery: sec.has("battery") ? parseBattery(sec.get("battery") ?? []) : null,
      diskio: parseDiskstats(sec.get("diskio") ?? []),
      tcp: parseTcpStates(sec.get("tcp") ?? []),
      thermal: parseThermal(sec.get("thermal") ?? []),
    },
  };
}

/** Interfaces that mirror traffic already counted elsewhere (loopback, bridges, veth ...). */
export function isVirtualNic(name: string): boolean {
  return /^(lo|veth|docker|br-|virbr|cni|flannel|cali|vxlan|kube-|tunl|dummy|ifb|lxcbr|vnet)/.test(name);
}

/** Seconds between two samples: server uptime when both have it, else the client clock. */
export function sampleInterval(prev: RawSample, cur: RawSample): number {
  if (prev.uptime != null && cur.uptime != null && cur.uptime > prev.uptime) return cur.uptime - prev.uptime;
  return Math.max(0, (cur.at - prev.at) / 1000);
}

function rate(prevV: number | undefined, curV: number, secs: number): number | null {
  if (prevV === undefined || secs <= 0 || curV < prevV) return null; // first sample / counter reset
  return (curV - prevV) / secs;
}

/** Stats from the latest sample and the one before it (null for the first sample). */
export function computeServerStats(prev: RawSample | null, cur: RawSample): ServerStats {
  // A reboot between samples resets every counter: treat it as a first sample.
  const usable = prev && !(prev.uptime != null && cur.uptime != null && cur.uptime < prev.uptime) ? prev : null;
  let cpuPercent: number | null = null;
  if (usable?.cpu && cur.cpu) {
    const dTotal = cur.cpu.total - usable.cpu.total;
    const dIdle = cur.cpu.idle - usable.cpu.idle;
    if (dTotal > 0 && dIdle >= 0) cpuPercent = Math.min(100, Math.max(0, ((dTotal - dIdle) / dTotal) * 100));
  }
  const curCores = cur.coreTimes ?? [];
  const prevCores = usable?.coreTimes ?? [];
  // Same number of cores in both samples, else (hot-plug) wait for the next one.
  const corePercents = curCores.map((c, i) => (prevCores.length === curCores.length ? cpuBusyPercent(prevCores[i], c) : null));
  const secs = usable ? sampleInterval(usable, cur) : 0;
  const nics: NicStats[] = Object.entries(cur.nics).map(([name, c]) => ({
    name,
    rxRate: usable ? rate(usable.nics[name]?.rx, c.rx, secs) : null,
    txRate: usable ? rate(usable.nics[name]?.tx, c.tx, secs) : null,
    rxTotal: c.rx,
    txTotal: c.tx,
    virtual: isVirtualNic(name),
  }));
  nics.sort((a, b) => Number(a.virtual) - Number(b.virtual) || b.rxTotal + b.txTotal - (a.rxTotal + a.txTotal));
  const physical = nics.filter((n) => !n.virtual);
  const sum = (key: "rxRate" | "txRate") =>
    physical.length && physical.every((n) => n[key] != null) ? physical.reduce((a, n) => a + (n[key] ?? 0), 0) : null;
  const diskIo = computeDiskIo(usable?.diskio, cur.diskio, secs);
  const ioKnown = diskIo.length > 0 && diskIo.every((d) => d.readRate != null && d.writeRate != null);
  const memUsed = Math.max(0, cur.memTotal - cur.memAvailable);
  const swapUsed = Math.max(0, cur.swapTotal - cur.swapFree);
  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);
  return {
    cpuPercent,
    cores: cur.cores,
    corePercents,
    memTotal: cur.memTotal,
    memUsed,
    memPercent: pct(memUsed, cur.memTotal),
    swapTotal: cur.swapTotal,
    swapUsed,
    swapPercent: pct(swapUsed, cur.swapTotal),
    load: cur.load,
    uptime: cur.uptime,
    nics,
    rxRate: sum("rxRate"),
    txRate: sum("txRate"),
    disks: cur.disks,
    battery: cur.battery ?? null,
    diskIo,
    diskReadRate: ioKnown ? diskIo.reduce((a, d) => a + (d.readRate ?? 0), 0) : null,
    diskWriteRate: ioKnown ? diskIo.reduce((a, d) => a + (d.writeRate ?? 0), 0) : null,
    tcp: cur.tcp ?? null,
    thermal: cur.thermal ?? [],
  };
}

/** 1023 B, 1.5 KB, 12 MB, 3.2 GB (binary units). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "-";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? Math.round(v) : v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatRate(n: number | null): string {
  return n == null ? "-" : `${formatBytes(n)}/s`;
}

/** Uptime as "3d 4h", "5h 12m" or "7m". */
export function formatServerUptime(secs: number | null): string {
  if (secs == null) return "-";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// ------------------------------------------------------------ Processes

export interface ServerProcess {
  pid: number;
  ppid: number;
  user: string;
  /** CPU percentage (0+), null when ps output has no %CPU column. */
  cpu: number | null;
  /** Memory percentage (0-100), null when ps output has no %MEM column. */
  mem: number | null;
  /** Resident set size in bytes, null when unavailable. */
  rss: number | null;
  state: string;
  /** Short executable name derived from `command`. */
  name: string;
  /** Full command line. */
  command: string;
}

export type ProcessSortKey = "cpu" | "rss" | "pid" | "name";

/** Short process name from a command line (e.g. `/usr/sbin/nginx -g ...` -> `nginx`, `[kworker/0:1]` kept). */
export function processDisplayName(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  const first = trimmed.split(/\s+/)[0] ?? "";
  const stripped = first.replace(/^-+/, "").replace(/:+$/, "");
  const slash = stripped.lastIndexOf("/");
  const base = slash >= 0 ? stripped.slice(slash + 1) : stripped;
  return base || first;
}

/** Parse an RSS value from ps (KiB by default, or with K/M/G suffix on BusyBox). Returns bytes or null. */
function parsePsRssBytes(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([kKmMgGtT])?$/.exec(raw.trim());
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const u = (m[2] ?? "k").toLowerCase();
  const mul = u === "g" ? 1024 ** 3 : u === "m" ? 1024 ** 2 : u === "t" ? 1024 ** 4 : 1024;
  return Math.round(v * mul);
}

function parseFinite(raw: string | undefined): number | null {
  if (raw == null || raw === "" || raw === "-") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Parse `ps` output with a header row (toybox / BusyBox / generic). */
function parseHeaderedPs(lines: string[]): ServerProcess[] {
  if (lines.length < 2) return [];
  const cols = lines[0].trim().split(/\s+/).map((c) => c.toUpperCase());
  const idx = (...names: string[]) => cols.findIndex((c) => names.includes(c));
  const pidI = idx("PID");
  const cmdI = idx("ARGS", "COMMAND", "CMD", "NAME");
  if (pidI < 0 || cmdI < 0) return [];
  const ppidI = idx("PPID");
  const userI = idx("USER", "UID");
  const cpuI = idx("%CPU", "CPU");
  const memI = idx("%MEM", "MEM");
  const rssI = idx("RSS", "VSZ");
  const statI = idx("STAT", "S", "STATE");
  const out: ServerProcess[] = [];

  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < cols.length) continue;
    const pid = Number(parts[pidI]);
    if (!Number.isInteger(pid) || pid < 0) continue;
    // Android toolbox ps prints an unnamed single-char state letter right before NAME.
    let state = statI >= 0 ? parts[statI] ?? "" : "";
    let cmdStart = cmdI;
    if (statI < 0 && parts.length > cols.length && (parts[cmdI]?.length ?? 0) === 1) {
      state = parts[cmdI];
      cmdStart = cmdI + 1;
    }
    const command = parts.slice(cmdStart).join(" ");
    if (!command) continue;
    out.push({
      pid,
      ppid: ppidI >= 0 ? Number(parts[ppidI]) || 0 : 0,
      user: userI >= 0 ? parts[userI] ?? "" : "",
      cpu: cpuI >= 0 ? parseFinite(parts[cpuI]) : null,
      mem: memI >= 0 ? parseFinite(parts[memI]) : null,
      rss: rssI >= 0 ? parsePsRssBytes(parts[rssI] ?? "") : null,
      state,
      name: processDisplayName(command),
      command,
    });
  }
  return out;
}

/** Parse output of `server_stats::PROCESSES_SCRIPT`. */
export function parseServerProcesses(text: string): ServerProcess[] {
  const sec = splitSections(text);
  const lines = sec.get("ps_mode") ?? [];
  if (lines.length === 0) return [];
  const [mode, ...rows] = lines;
  if (mode === "procps") {
    const out: ServerProcess[] = [];
    const re = /^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+|-)\s+([\d.]+|-)\s+(\d+|-)\s+(\S+)\s+(.*)$/;
    for (const row of rows) {
      const m = re.exec(row.trim());
      if (!m) continue;
      const command = m[8].trim();
      if (!command) continue;
      const rssKb = parseFinite(m[6]);
      out.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        user: m[3],
        cpu: parseFinite(m[4]),
        mem: parseFinite(m[5]),
        rss: rssKb != null ? Math.round(rssKb * 1024) : null,
        state: m[7],
        name: processDisplayName(command),
        command,
      });
    }
    return out;
  }
  return parseHeaderedPs(rows);
}

export function filterAndSortProcesses(
  procs: ServerProcess[],
  query: string,
  sort: ProcessSortKey
): ServerProcess[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? procs.filter(
        (p) =>
          p.name.toLowerCase().includes(needle) ||
          p.command.toLowerCase().includes(needle) ||
          p.user.toLowerCase().includes(needle) ||
          String(p.pid).includes(needle)
      )
    : procs;
  return [...filtered].sort((a, b) => {
    if (sort === "cpu") {
      return (b.cpu ?? -1) - (a.cpu ?? -1) || (b.rss ?? -1) - (a.rss ?? -1) || a.pid - b.pid;
    }
    if (sort === "rss") {
      return (b.rss ?? -1) - (a.rss ?? -1) || (b.cpu ?? -1) - (a.cpu ?? -1) || a.pid - b.pid;
    }
    if (sort === "pid") return a.pid - b.pid;
    return a.name.localeCompare(b.name) || a.pid - b.pid;
  });
}

/** Reverse a sorted list (the UI toggles ascending / descending on the same key). */
/** Lower bounds of heat levels 1-5 for a process' CPU (% of one core, as ps reports it). */
const CPU_HEAT = [0.5, 5, 20, 50, 90];
/** Lower bounds of heat levels 1-5 for a process' memory (% of total RAM). */
const MEM_HEAT = [0.5, 2, 5, 15, 40];

/**
 * Heat level 0-5 used to shade a process' CPU / memory cell (like Task Manager). CPU is per core,
 * so one process spinning a whole core is already the hottest level on a many-core server.
 */
export function processHeat(kind: "cpu" | "mem", value: number | null): number {
  if (value == null || !Number.isFinite(value)) return 0;
  const steps = kind === "cpu" ? CPU_HEAT : MEM_HEAT;
  let level = 0;
  while (level < steps.length && value >= steps[level]) level++;
  return level;
}

export function sortProcesses(
  procs: ServerProcess[],
  query: string,
  sort: ProcessSortKey,
  desc: boolean
): ServerProcess[] {
  const base = filterAndSortProcesses(procs, query, sort);
  // cpu / rss are descending by nature: `desc` flips relative to that natural order.
  const natural = sort === "cpu" || sort === "rss";
  return desc === natural ? base : base.slice().reverse();
}

export interface ProcessTreeRow {
  proc: ServerProcess;
  depth: number;
  /** Direct children, used to show a collapse marker. */
  children: number;
}

/**
 * Parent / child order of the processes (roots first, siblings by CPU then PID). Processes whose
 * parent is not in the list count as roots. With a query, matching processes keep their ancestors
 * so the branch stays readable. `collapsed` hides the subtree of the given pids.
 */
export function flattenProcessTree(
  procs: ServerProcess[],
  query = "",
  collapsed: ReadonlySet<number> = new Set()
): ProcessTreeRow[] {
  const byPid = new Map<number, ServerProcess>();
  for (const p of procs) byPid.set(p.pid, p);
  const needle = query.trim().toLowerCase();
  let keep: Set<number> | null = null;
  if (needle) {
    keep = new Set();
    for (const p of procs) {
      const hit =
        p.name.toLowerCase().includes(needle) ||
        p.command.toLowerCase().includes(needle) ||
        p.user.toLowerCase().includes(needle) ||
        String(p.pid).includes(needle);
      if (!hit) continue;
      let cur: ServerProcess | undefined = p;
      const guard = new Set<number>();
      while (cur && !keep.has(cur.pid) && !guard.has(cur.pid)) {
        guard.add(cur.pid);
        keep.add(cur.pid);
        cur = byPid.get(cur.ppid);
      }
    }
  }
  const kids = new Map<number, ServerProcess[]>();
  const roots: ServerProcess[] = [];
  for (const p of procs) {
    if (keep && !keep.has(p.pid)) continue;
    if (p.ppid !== p.pid && byPid.has(p.ppid) && (!keep || keep.has(p.ppid))) {
      const arr = kids.get(p.ppid) ?? [];
      arr.push(p);
      kids.set(p.ppid, arr);
    } else {
      roots.push(p);
    }
  }
  const order = (a: ServerProcess, b: ServerProcess) => (b.cpu ?? -1) - (a.cpu ?? -1) || a.pid - b.pid;
  roots.sort(order);
  const out: ProcessTreeRow[] = [];
  const seen = new Set<number>();
  const walk = (p: ServerProcess, depth: number) => {
    if (seen.has(p.pid)) return;
    seen.add(p.pid);
    const children = (kids.get(p.pid) ?? []).slice().sort(order);
    out.push({ proc: p, depth, children: children.length });
    if (collapsed.has(p.pid)) return;
    for (const c of children) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

// ------------------------------------------------------------ Docker

export type DockerStatus = "ok" | "not_installed" | "permission_denied" | "daemon_down" | "error";

export interface DockerContainer {
  id: string;
  shortId: string;
  name: string;
  image: string;
  /** Lowercased container state: running, exited, paused, restarting, created, dead... */
  state: string;
  /** Human-readable status, e.g. "Up 3 hours (healthy)". */
  status: string;
  ports: string;
  runningFor: string;
  /** CPU percentage from `docker stats --no-stream` (running containers only). */
  cpuPercent: number | null;
  memUsage: string;
  memPercent: number | null;
  netIO: string;
  blockIO: string;
  pids: number | null;
}

export interface DockerImage {
  id: string;
  repository: string;
  tag: string;
  size: string;
  createdSince: string;
}

export interface DockerNetwork {
  id: string;
  shortId: string;
  name: string;
  driver: string;
  scope: string;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
}

/** One row of `docker system df` (Images / Containers / Local Volumes / Build Cache). */
export interface DockerDiskUsage {
  type: string;
  /** Chinese / English label resolved from `type` by the view. */
  total: number | null;
  size: string;
  reclaimable: string;
}

export interface DockerSnapshot {
  status: DockerStatus;
  version: string;
  error: string;
  containers: DockerContainer[];
  images: DockerImage[];
  networks: DockerNetwork[];
  volumes: DockerVolume[];
  diskUsage: DockerDiskUsage[];
}

interface DockerStatRow {
  cpuPercent: number | null;
  memUsage: string;
  memPercent: number | null;
  netIO: string;
  blockIO: string;
  pids: number | null;
}

function parsePercent(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim().replace(/%$/, ""));
  return Number.isFinite(n) ? n : null;
}

function containerStateRank(state: string): number {
  switch (state) {
    case "running":
      return 0;
    case "restarting":
      return 1;
    case "paused":
      return 2;
    case "created":
      return 3;
    case "exited":
      return 4;
    default:
      return 5;
  }
}

/** Parse output of `server_stats::DOCKER_SCRIPT`. */
export function parseDockerSnapshot(text: string): DockerSnapshot {
  const sec = splitSections(text);
  const statusLines = sec.get("docker_status") ?? [];
  const rawStatus = statusLines[0] ?? "";
  const known: DockerStatus[] = ["ok", "not_installed", "permission_denied", "daemon_down", "error"];
  const status: DockerStatus = known.includes(rawStatus as DockerStatus) ? (rawStatus as DockerStatus) : "error";
  if (status !== "ok") {
    return {
      status,
      version: "",
      error: statusLines.slice(1).join("\n").trim(),
      containers: [],
      images: [],
      networks: [],
      volumes: [],
      diskUsage: [],
    };
  }

  const version = (sec.get("docker_version") ?? [])[0]?.trim() ?? "";
  const statsById = new Map<string, DockerStatRow>();
  for (const line of sec.get("docker_stats") ?? []) {
    const parts = line.split("|");
    if (parts.length < 7) continue;
    const id = parts[0].trim();
    if (!id) continue;
    const row: DockerStatRow = {
      cpuPercent: parsePercent(parts[1]),
      memUsage: parts[2].trim(),
      memPercent: parsePercent(parts[3]),
      netIO: parts[4].trim(),
      blockIO: parts[5].trim(),
      pids: parseFinite(parts[6].trim()),
    };
    statsById.set(id, row);
    if (id.length > 12) statsById.set(id.slice(0, 12), row);
  }

  const containers: DockerContainer[] = [];
  for (const line of sec.get("docker_containers") ?? []) {
    const parts = line.split("|");
    if (parts.length < 5) continue;
    const id = parts[0].trim();
    if (!id) continue;
    const shortId = id.slice(0, 12);
    const stat = statsById.get(id) ?? statsById.get(shortId);
    containers.push({
      id,
      shortId,
      name: (parts[1] ?? "").trim().replace(/^\/+/, ""),
      image: (parts[2] ?? "").trim(),
      state: (parts[3] ?? "").trim().toLowerCase(),
      status: (parts[4] ?? "").trim(),
      ports: (parts[5] ?? "").trim(),
      runningFor: (parts[6] ?? "").trim(),
      cpuPercent: stat?.cpuPercent ?? null,
      memUsage: stat?.memUsage ?? "",
      memPercent: stat?.memPercent ?? null,
      netIO: stat?.netIO ?? "",
      blockIO: stat?.blockIO ?? "",
      pids: stat?.pids ?? null,
    });
  }
  containers.sort((a, b) => containerStateRank(a.state) - containerStateRank(b.state) || a.name.localeCompare(b.name));

  const images: DockerImage[] = [];
  for (const line of sec.get("docker_images") ?? []) {
    const parts = line.split("|");
    if (parts.length < 4) continue;
    const id = parts[0].trim();
    if (!id) continue;
    images.push({
      id,
      repository: (parts[1] ?? "").trim(),
      tag: (parts[2] ?? "").trim(),
      size: (parts[3] ?? "").trim(),
      createdSince: (parts[4] ?? "").trim(),
    });
  }

  const networks: DockerNetwork[] = [];
  for (const line of sec.get("docker_networks") ?? []) {
    const parts = line.split("|");
    if (parts.length < 3) continue;
    const id = parts[0].trim();
    const name = (parts[1] ?? "").trim();
    if (!id || !name) continue;
    networks.push({
      id,
      shortId: id.slice(0, 12),
      name,
      driver: (parts[2] ?? "").trim(),
      scope: (parts[3] ?? "").trim(),
    });
  }

  const volumes: DockerVolume[] = [];
  for (const line of sec.get("docker_volumes") ?? []) {
    const parts = line.split("|");
    if (parts.length < 2) continue;
    const name = parts[0].trim();
    if (!name) continue;
    volumes.push({
      name,
      driver: (parts[1] ?? "").trim(),
      mountpoint: (parts[2] ?? "").trim(),
    });
  }

  const diskUsage: DockerDiskUsage[] = [];
  for (const line of sec.get("docker_df") ?? []) {
    const parts = line.split("|");
    if (parts.length < 3) continue;
    const type = parts[0].trim();
    if (!type) continue;
    diskUsage.push({
      type,
      total: parseFinite(parts[1]?.trim()),
      size: (parts[2] ?? "").trim(),
      reclaimable: (parts[3] ?? "").trim(),
    });
  }

  return { status: "ok", version, error: "", containers, images, networks, volumes, diskUsage };
}

export function filterDockerContainers(
  containers: DockerContainer[],
  query: string,
  onlyRunning: boolean
): DockerContainer[] {
  const needle = query.trim().toLowerCase();
  return containers.filter((c) => {
    if (onlyRunning && c.state !== "running") return false;
    if (!needle) return true;
    return (
      c.name.toLowerCase().includes(needle) ||
      c.image.toLowerCase().includes(needle) ||
      c.shortId.toLowerCase().includes(needle) ||
      c.ports.toLowerCase().includes(needle) ||
      c.state.includes(needle)
    );
  });
}

export function filterDockerImages(images: DockerImage[], query: string): DockerImage[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return images;
  return images.filter(
    (img) =>
      img.repository.toLowerCase().includes(needle) ||
      img.tag.toLowerCase().includes(needle) ||
      img.id.toLowerCase().includes(needle)
  );
}

export function filterDockerNetworks(networks: DockerNetwork[], query: string): DockerNetwork[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return networks;
  return networks.filter(
    (n) =>
      n.name.toLowerCase().includes(needle) ||
      n.driver.toLowerCase().includes(needle) ||
      n.shortId.toLowerCase().includes(needle)
  );
}

export function filterDockerVolumes(volumes: DockerVolume[], query: string): DockerVolume[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return volumes;
  return volumes.filter((v) => v.name.toLowerCase().includes(needle) || v.mountpoint.toLowerCase().includes(needle));
}

/** Docker's built-in objects that `docker network rm` / `volume rm` must not be offered for. */
export function isBuiltinNetwork(n: DockerNetwork): boolean {
  return n.name === "bridge" || n.name === "host" || n.name === "none";
}

/** Reasons a container may be removed / started, shown next to the menu items. */
export function containerCanRemove(c: DockerContainer): boolean {
  return c.state !== "removing";
}

/**
 * Shell command that changes into a volume's mount point. The path comes from
 * `docker volume ls`, so it is single-quoted (POSIX) before being typed into the shell.
 */
export function volumeCdCommand(mountpoint: string): string {
  const path = mountpoint.trim();
  if (!path) return "";
  return `cd '${path.replace(/'/g, `'\\''`)}'`;
}
