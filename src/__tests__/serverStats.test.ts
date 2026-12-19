import { describe, expect, it } from "vitest";
import {
  computeServerStats,
  filterAndSortProcesses,
  flattenProcessTree,
  sortProcesses,
  processHeat,
  filterDockerContainers,
  filterDockerImages,
  filterDockerNetworks,
  filterDockerVolumes,
  formatBytes,
  formatRate,
  formatServerUptime,
  isBuiltinNetwork,
  isVirtualNic,
  volumeCdCommand,
  parseDf,
  parseDockerSnapshot,
  parseMeminfo,
  parseNetDev,
  parseProcStat,
  parseServerProcesses,
  parseServerSample,
  processDisplayName,
  type RawSample,
} from "../utils/serverStats";

function output(o: { cpu: string; rx: number; tx: number; uptime: number; extra?: string }): string {
  return [
    "@@cpu",
    o.cpu,
    "cpu0 1 0 1 1 0 0 0 0 0 0",
    "cpu1 1 0 1 1 0 0 0 0 0 0",
    "@@mem",
    "MemTotal:        8000000 kB",
    "MemFree:         1000000 kB",
    "MemAvailable:    6000000 kB",
    "Buffers:          100000 kB",
    "SwapTotal:       2000000 kB",
    "SwapFree:        1500000 kB",
    "@@load",
    "0.52 0.40 0.35 2/345 12345",
    "@@net",
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    `    lo: 5000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0`,
    `  eth0: ${o.rx} 100 0 0 0 0 0 0 ${o.tx} 90 0 0 0 0 0 0`,
    `docker0: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0`,
    "@@uptime",
    `${o.uptime} 9000.00`,
    "@@df",
    "Filesystem     1024-blocks    Used Available Capacity Mounted on",
    "/dev/sda1         41152736 20576368  18463004      53% /",
    "tmpfs               816396     1508    814888       1% /run",
    "/dev/mapper/vg-very-long-logical-volume-name",
    "                 103081248 51540624  46281000      53% /data disk",
    "/dev/loop3           56832    56832         0     100% /snap/core18/2812",
    "overlay           41152736 20576368  18463004      53% /var/lib/docker/overlay2/abc/merged",
    o.extra ?? "",
    "@@end",
  ].join("\r\n");
}

const first = output({ cpu: "cpu  1000 0 500 8000 500 0 0 0 0 0", rx: 1_000_000, tx: 500_000, uptime: 100 });
const second = output({ cpu: "cpu  1300 0 600 8500 600 0 0 0 0 0", rx: 1_300_000, tx: 530_000, uptime: 103 });

function sample(text: string, at: number): RawSample {
  const r = parseServerSample(text, at);
  if (!r.supported) throw new Error("unsupported");
  return r.sample;
}

describe("parseServerSample", () => {
  it("parses every section", () => {
    const s = sample(first, 0);
    expect(s.cpu).toEqual({ total: 10000, idle: 8500 });
    expect(s.cores).toBe(2);
    expect(s.memTotal).toBe(8_000_000 * 1024);
    expect(s.memAvailable).toBe(6_000_000 * 1024);
    expect(s.load).toEqual([0.52, 0.4, 0.35]);
    expect(s.uptime).toBe(100);
    expect(Object.keys(s.nics)).toEqual(["lo", "eth0", "docker0"]);
    expect(s.nics.eth0).toEqual({ rx: 1_000_000, tx: 500_000 });
  });

  it("reports non-Linux hosts as unsupported", () => {
    expect(parseServerSample("@@unsupported Darwin\n", 0)).toEqual({ supported: false, os: "Darwin" });
    expect(parseServerSample("@@unsupported\n", 0)).toEqual({ supported: false, os: "" });
    expect(parseServerSample("garbage", 0).supported).toBe(false);
  });
});

describe("parsers", () => {
  it("estimates available memory on old kernels", () => {
    const m = parseMeminfo(["MemTotal: 1000 kB", "MemFree: 100 kB", "Buffers: 50 kB", "Cached: 300 kB", "SReclaimable: 50 kB", "Shmem: 20 kB"]);
    expect(m.memAvailable).toBe(480 * 1024);
    expect(m.swapTotal).toBe(0);
  });

  it("reads /proc/stat with or without per-core lines", () => {
    expect(parseProcStat(["cpu 1 2 3 4"])).toEqual({ cpu: { total: 10, idle: 4 }, cores: 0, coreTimes: [] });
    expect(parseProcStat([]).cpu).toBeNull();
  });

  it("skips malformed /proc/net/dev lines", () => {
    expect(parseNetDev(["eth0: 1 2 3", "bad line", "wlan0: 10 0 0 0 0 0 0 0 20"])).toEqual({ wlan0: { rx: 10, tx: 20 } });
  });

  it("filters pseudo file systems and joins wrapped df lines", () => {
    expect(parseDf(["Filesystem 1024-blocks Used Available Capacity Mounted on", "tmpfs 100 1 99 1% /dev/shm", "/dev/sdb1 0 0 0 - /mnt"])).toEqual([]);
    const s = sample(first, 0);
    expect(s.disks.map((d) => d.mount)).toEqual(["/", "/data disk"]);
    expect(s.disks[1].filesystem).toBe("/dev/mapper/vg-very-long-logical-volume-name");
    expect(s.disks[0]).toMatchObject({ size: 41152736 * 1024, percent: 53 });
  });
});

describe("computeServerStats", () => {
  it("computes per-core usage in core order", () => {
    const mk = (c0: string, c1: string, c10: string, up: number) =>
      sample(
        ["@@cpu", "cpu 0 0 0 0", c10, c0, c1, "@@mem", "MemTotal: 1000 kB", "MemAvailable: 500 kB", "@@uptime", `${up} 1`, "@@end"].join("\n"),
        up * 1000
      );
    const a = mk("cpu0 100 0 0 100", "cpu1 0 0 0 200", "cpu10 50 0 0 50", 10);
    const b = mk("cpu0 200 0 0 100", "cpu1 0 0 0 300", "cpu10 50 0 0 150", 13);
    // Numeric order: cpu0, cpu1, cpu10 (not lexical).
    expect(a.coreTimes).toHaveLength(3);
    const st = computeServerStats(a, b);
    expect(st.corePercents).toEqual([100, 0, 0]);
    expect(computeServerStats(null, b).corePercents).toEqual([null, null, null]);
    // Core count changed between samples (hot-plug): no per-core rates yet.
    const c = sample(["@@cpu", "cpu 0 0 0 0", "cpu0 1 0 0 1", "@@mem", "MemTotal: 1000 kB", "MemAvailable: 500 kB", "@@end"].join("\n"), 0);
    expect(computeServerStats(c, b).corePercents).toEqual([null, null, null]);
  });

  it("has no rates on the first sample", () => {
    const st = computeServerStats(null, sample(first, 0));
    expect(st.cpuPercent).toBeNull();
    expect(st.rxRate).toBeNull();
    expect(st.memPercent).toBeCloseTo(25);
    expect(st.swapUsed).toBe(500_000 * 1024);
    expect(st.swapPercent).toBeCloseTo(25);
  });

  it("computes CPU usage and NIC rates over the server's uptime", () => {
    const a = sample(first, 0);
    // The client clock says 10 s (slow round trip); the server's uptime says 3 s.
    const b = sample(second, 10_000);
    const st = computeServerStats(a, b);
    // Δtotal = 1000, Δidle = 600 → 40 %.
    expect(st.cpuPercent).toBeCloseTo(40);
    const eth0 = st.nics.find((n) => n.name === "eth0")!;
    expect(eth0.rxRate).toBeCloseTo(100_000);
    expect(eth0.txRate).toBeCloseTo(10_000);
    expect(st.rxRate).toBeCloseTo(100_000);
    expect(st.nics[0].name).toBe("eth0");
    expect(st.nics.find((n) => n.name === "lo")!.virtual).toBe(true);
  });

  it("falls back to the client clock and survives counter resets", () => {
    const a = { ...sample(first, 0), uptime: null };
    const b = { ...sample(second, 2_000), uptime: null };
    expect(computeServerStats(a, b).nics.find((n) => n.name === "eth0")!.rxRate).toBeCloseTo(150_000);

    const reset = sample(output({ cpu: "cpu  10 0 5 80 5 0 0 0", rx: 10, tx: 10, uptime: 103 }), 3_000);
    const st = computeServerStats(sample(first, 0), reset);
    expect(st.nics.find((n) => n.name === "eth0")!.rxRate).toBeNull();
    expect(st.cpuPercent).toBeNull();

    // Reboot: uptime went backwards.
    const rebooted = sample(output({ cpu: "cpu  2000 0 900 9000 600 0 0 0", rx: 2_000_000, tx: 600_000, uptime: 5 }), 3_000);
    expect(computeServerStats(sample(first, 0), rebooted).rxRate).toBeNull();
  });
});

describe("formatting", () => {
  it("formats sizes, rates and uptime", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
    expect(formatRate(null)).toBe("-");
    expect(formatRate(2048)).toBe("2.0 KB/s");
    expect(formatServerUptime(3 * 86400 + 4 * 3600)).toBe("3d 4h");
    expect(formatServerUptime(5 * 3600 + 12 * 60)).toBe("5h 12m");
    expect(formatServerUptime(420)).toBe("7m");
    expect(isVirtualNic("veth12ab")).toBe(true);
    expect(isVirtualNic("enp3s0")).toBe(false);
  });
});

describe("processes", () => {
  it("parses procps output with spaces in args and computes display name", () => {
    const raw = [
      "@@ps_mode procps",
      "    1     0 root      0.1  0.2  12345 Ss   /sbin/init splash",
      "  412     1 www-data 12.5  3.4 204800 S    /usr/sbin/nginx -g daemon off;",
      "   42     2 root      0.0  0.0      0 I    [kworker/0:1-events]",
      "@@end",
    ].join("\n");
    const list = parseServerProcesses(raw);
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({ pid: 1, ppid: 0, user: "root", cpu: 0.1, mem: 0.2, rss: 12345 * 1024, state: "Ss", name: "init" });
    expect(list[1]).toMatchObject({ pid: 412, user: "www-data", cpu: 12.5, rss: 204800 * 1024, name: "nginx", command: "/usr/sbin/nginx -g daemon off;" });
    expect(list[2].name).toBe("[kworker/0:1-events]");
    expect(processDisplayName("-bash")).toBe("bash");
  });

  it("parses toybox and busybox ps output", () => {
    const toybox = [
      "@@ps_mode toybox",
      "  PID  PPID USER       %CPU    RSS S NAME",
      "  100     1 shell       5.5  10240 S com.example.app",
      "@@end",
    ].join("\n");
    expect(parseServerProcesses(toybox)).toEqual([
      { pid: 100, ppid: 1, user: "shell", cpu: 5.5, mem: null, rss: 10240 * 1024, state: "S", name: "com.example.app", command: "com.example.app" },
    ]);

    const busybox = [
      "@@ps_mode busybox",
      "PID PPID USER RSS STAT ARGS",
      "  7    1 root 2m  S    /bin/sh -c sleep 10",
      "@@end",
    ].join("\n");
    expect(parseServerProcesses(busybox)[0]).toMatchObject({ pid: 7, rss: 2 * 1024 * 1024, name: "sh", command: "/bin/sh -c sleep 10" });
  });

  it("filters and sorts processes", () => {
    const raw = [
      "@@ps_mode procps",
      "10 1 root 1.0 0.5 1000 S /usr/bin/alpha",
      "20 1 dev  8.0 2.0 5000 R /usr/bin/beta --port 8080",
      "30 1 dev  2.0 4.0 9000 S /usr/bin/gamma",
      "@@end",
    ].join("\n");
    const procs = parseServerProcesses(raw);
    expect(filterAndSortProcesses(procs, "", "cpu").map((p) => p.pid)).toEqual([20, 30, 10]);
    expect(filterAndSortProcesses(procs, "", "rss").map((p) => p.pid)).toEqual([30, 20, 10]);
    expect(filterAndSortProcesses(procs, "", "name").map((p) => p.pid)).toEqual([10, 20, 30]);
    expect(filterAndSortProcesses(procs, "8080", "pid").map((p) => p.pid)).toEqual([20]);
    expect(filterAndSortProcesses(procs, "dev", "pid").map((p) => p.pid)).toEqual([20, 30]);
  });
});

describe("docker", () => {
  it("handles non-ok docker statuses", () => {
    expect(parseDockerSnapshot("@@docker_status not_installed\n@@end\n").status).toBe("not_installed");
    expect(parseDockerSnapshot("@@docker_status permission_denied\n@@end\n").status).toBe("permission_denied");
    expect(parseDockerSnapshot("@@docker_status daemon_down\n@@end\n").status).toBe("daemon_down");
    const err = parseDockerSnapshot("@@docker_status error\nsome failure\n@@end\n");
    expect(err.status).toBe("error");
    expect(err.error).toBe("some failure");
  });

  it("parses containers, live stats, and images and filters them", () => {
    const raw = [
      "@@docker_status ok",
      "@@docker_version",
      "27.3.1",
      "@@docker_containers",
      "aaaa111122223333|db-backup|postgres:16|exited|Exited (0) 2 days ago||3 days ago",
      "bbbb444455556666|/web-app|nginx:alpine|running|Up 4 hours (healthy)|0.0.0.0:80->80/tcp|4 hours ago",
      "@@docker_stats",
      "bbbb444455556666|1.25%|32.5MiB / 7.7GiB|0.41%|12MB / 3.4MB|0B / 4.1kB|6",
      "@@docker_images",
      "sha256:1111|nginx|alpine|43.2MB|2 weeks ago",
      "sha256:2222|postgres|16|431MB|1 month ago",
      "@@end",
    ].join("\n");
    const snap = parseDockerSnapshot(raw);
    expect(snap.status).toBe("ok");
    expect(snap.version).toBe("27.3.1");
    // Running container sorts before exited.
    expect(snap.containers.map((c) => c.name)).toEqual(["web-app", "db-backup"]);
    expect(snap.containers[0]).toMatchObject({
      shortId: "bbbb44445555",
      state: "running",
      cpuPercent: 1.25,
      memUsage: "32.5MiB / 7.7GiB",
      memPercent: 0.41,
      pids: 6,
    });
    expect(snap.containers[1].cpuPercent).toBeNull();
    expect(snap.images).toHaveLength(2);

    expect(filterDockerContainers(snap.containers, "", true).map((c) => c.name)).toEqual(["web-app"]);
    expect(filterDockerContainers(snap.containers, "postgres", false).map((c) => c.name)).toEqual(["db-backup"]);
    expect(filterDockerImages(snap.images, "alpine").map((i) => i.repository)).toEqual(["nginx"]);
  });

  it("parses networks, volumes and system df", () => {
    const raw = [
      "@@docker_status ok",
      "@@docker_version",
      "27.3.1",
      "@@docker_containers",
      "@@docker_stats",
      "@@docker_images",
      "@@docker_networks",
      "net111bridge|bridge|bridge|local",
      "net222customabcdef|app-net|overlay|swarm",
      "@@docker_volumes",
      "app-data|local|/var/lib/docker/volumes/app-data/_data",
      "@@docker_df",
      "Images|12|4.1GB|1.2GB (29%)",
      "Containers|3|18MB|18MB (100%)",
      "Local Volumes|2|640MB|0B (0%)",
      "Build Cache|41|1.8GB|1.8GB",
      "@@end",
    ].join("\n");
    const snap = parseDockerSnapshot(raw);
    expect(snap.networks).toEqual([
      { id: "net111bridge", shortId: "net111bridge", name: "bridge", driver: "bridge", scope: "local" },
      { id: "net222customabcdef", shortId: "net222custom", name: "app-net", driver: "overlay", scope: "swarm" },
    ]);
    expect(snap.volumes).toEqual([
      { name: "app-data", driver: "local", mountpoint: "/var/lib/docker/volumes/app-data/_data" },
    ]);
    expect(snap.diskUsage).toHaveLength(4);
    expect(snap.diskUsage[0]).toEqual({ type: "Images", total: 12, size: "4.1GB", reclaimable: "1.2GB (29%)" });

    expect(isBuiltinNetwork(snap.networks[0])).toBe(true);
    expect(isBuiltinNetwork(snap.networks[1])).toBe(false);
    expect(filterDockerNetworks(snap.networks, "app").map((n) => n.name)).toEqual(["app-net"]);
    expect(filterDockerVolumes(snap.volumes, "_data").map((v) => v.name)).toEqual(["app-data"]);
  });

  it("keeps non-ok snapshots free of networks and volumes", () => {
    const snap = parseDockerSnapshot("@@docker_status daemon_down\n@@end\n");
    expect(snap.networks).toEqual([]);
    expect(snap.volumes).toEqual([]);
    expect(snap.diskUsage).toEqual([]);
  });

  it("quotes the volume mount point for a cd into it", () => {
    expect(volumeCdCommand("/var/lib/docker/volumes/app_data/_data")).toBe(
      "cd '/var/lib/docker/volumes/app_data/_data'"
    );
    // A quote in the path must not end the quoting.
    expect(volumeCdCommand("/data/it's here")).toBe("cd '/data/it'\\''s here'");
    expect(volumeCdCommand("   ")).toBe("");
  });
});

describe("process sort direction and tree", () => {
  const mk = (pid: number, ppid: number, cpu: number, name = "p" + pid) => ({
    pid, ppid, user: "root", cpu, mem: 1, rss: pid * 1000, state: "S", name, command: name,
  });
  const procs = [mk(1, 0, 0, "init"), mk(10, 1, 5, "sshd"), mk(11, 10, 20, "bash"), mk(12, 1, 1, "cron")];

  it("flips the natural order with desc=false for cpu / rss", () => {
    expect(sortProcesses(procs, "", "cpu", true).map((p) => p.pid)).toEqual([11, 10, 12, 1]);
    expect(sortProcesses(procs, "", "cpu", false).map((p) => p.pid)).toEqual([1, 12, 10, 11]);
    expect(sortProcesses(procs, "", "pid", false).map((p) => p.pid)).toEqual([1, 10, 11, 12]);
    expect(sortProcesses(procs, "", "pid", true).map((p) => p.pid)).toEqual([12, 11, 10, 1]);
  });

  it("builds a depth-ordered tree", () => {
    const rows = flattenProcessTree(procs);
    expect(rows.map((r) => [r.proc.pid, r.depth])).toEqual([[1, 0], [10, 1], [11, 2], [12, 1]]);
    expect(rows[0].children).toBe(2);
  });

  it("hides collapsed subtrees and keeps ancestors of matches", () => {
    expect(flattenProcessTree(procs, "", new Set([10])).map((r) => r.proc.pid)).toEqual([1, 10, 12]);
    expect(flattenProcessTree(procs, "bash").map((r) => r.proc.pid)).toEqual([1, 10, 11]);
  });

  it("treats orphans and self-parented processes as roots without looping", () => {
    const odd = [mk(5, 5, 0), mk(6, 99, 0)];
    expect(flattenProcessTree(odd).map((r) => r.proc.pid).sort()).toEqual([5, 6]);
  });
});

describe("processHeat", () => {
  it("maps CPU (per core) and memory share to levels 0-5", () => {
    expect(processHeat("cpu", null)).toBe(0);
    expect(processHeat("cpu", 0.2)).toBe(0);
    expect(processHeat("cpu", 0.5)).toBe(1);
    expect(processHeat("cpu", 12)).toBe(2);
    expect(processHeat("cpu", 99)).toBe(5);
    expect(processHeat("cpu", 400)).toBe(5);
    expect(processHeat("mem", 3)).toBe(2);
    expect(processHeat("mem", 20)).toBe(4);
    expect(processHeat("mem", Number.NaN)).toBe(0);
  });
});
