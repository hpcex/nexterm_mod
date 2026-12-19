import { describe, expect, it } from "vitest";
import {
  computeDiskIo,
  parseCompose,
  parseDiskstats,
  filterGpuProcesses,
  groupThermal,
  keyThermal,
  parseGpu,
  summarizeGpus,
  parseLogins,
  parsePorts,
  parseServices,
  parseTcpStates,
  parseThermal,
  composeProjectDir,
} from "../utils/serverStatsExtra";

describe("disk I/O", () => {
  const line = (name: string, rs: number, ws: number, ms: number) =>
    `   8       0 ${name} 100 0 ${rs} 50 200 0 ${ws} 70 0 ${ms} 120 0 0 0 0`;

  it("keeps whole disks only", () => {
    const c = parseDiskstats([
      line("sda", 1000, 2000, 500),
      line("sda1", 1, 1, 1),
      line("nvme0n1", 10, 20, 30),
      line("nvme0n1p1", 1, 1, 1),
      line("loop0", 1, 1, 1),
      line("dm-0", 1, 1, 1),
      line("mmcblk0", 5, 6, 7),
      line("mmcblk0p2", 1, 1, 1),
    ]);
    expect(Object.keys(c).sort()).toEqual(["mmcblk0", "nvme0n1", "sda"]);
    expect(c.sda).toEqual({ readSectors: 1000, writeSectors: 2000, ioMs: 500 });
  });

  it("computes rates and busy percent, null on reset / first sample", () => {
    const prev = parseDiskstats([line("sda", 1000, 2000, 500)]);
    const cur = parseDiskstats([line("sda", 3000, 2000 + 4096, 1500)]);
    const [d] = computeDiskIo(prev, cur, 2);
    expect(d.readRate).toBe((2000 * 512) / 2);
    expect(d.writeRate).toBe((4096 * 512) / 2);
    expect(d.busyPercent).toBe(50);
    expect(computeDiskIo(undefined, cur, 2)[0].readRate).toBeNull();
    expect(computeDiskIo(cur, prev, 2)[0].readRate).toBeNull();
    expect(computeDiskIo(prev, cur, 0)[0].readRate).toBeNull();
  });
});

describe("tcp states", () => {
  it("parses ss output and caps unknown states into other", () => {
    const s = parseTcpStates(["ESTAB 12", "LISTEN 7", "TIME-WAIT 30", "FIN-WAIT-2 2", "LAST-ACK 1"]);
    expect(s).toMatchObject({ established: 12, listen: 7, timeWait: 30, finWait: 2, other: 1, total: 52 });
  });
  it("parses /proc/net/tcp hex codes", () => {
    const s = parseTcpStates(["hex_01 5", "hex_0A 3", "hex_06 4", "hex_08 1"]);
    expect(s).toMatchObject({ established: 5, listen: 3, timeWait: 4, closeWait: 1, total: 13 });
  });
  it("returns null without rows", () => {
    expect(parseTcpStates([])).toBeNull();
    expect(parseTcpStates(["garbage"])).toBeNull();
  });
});

describe("thermal", () => {
  it("converts millidegrees, drops nonsense and numbers duplicates", () => {
    const t = parseThermal(["x86_pkg_temp|45000", "hwmon:coretemp Core 0|52000", "acpitz|0", "acpitz|-274000", "x86_pkg_temp|47500", "bad|abc", "noval|"]);
    expect(t).toEqual([
      { label: "x86_pkg_temp", celsius: 45 },
      { label: "hwmon:coretemp Core 0", celsius: 52 },
      { label: "x86_pkg_temp 2", celsius: 47.5 },
    ]);
  });
});

describe("key temperatures", () => {
  const cores = Array.from({ length: 64 }, (_, i) => ({ label: `hwmon:coretemp Core ${i}`, celsius: 50 + (i % 5) }));

  it("keeps the hottest reading per kind and leaves the cores out", () => {
    const key = keyThermal([
      ...cores,
      { label: "x86_pkg_temp", celsius: 55 },
      { label: "hwmon:coretemp Package id 0", celsius: 57 },
      { label: "hwmon:coretemp Package id 1", celsius: 61 },
      { label: "hwmon:nvme Composite", celsius: 40 },
      { label: "hwmon:nvme Sensor 1", celsius: 48 },
      { label: "acpitz", celsius: 28 },
    ]);
    expect(key.map((k) => [k.kind, k.reading.celsius])).toEqual([
      ["cpu", 61],
      ["storage", 40],
      ["board", 28],
    ]);
  });

  it("never hides a hot sensor", () => {
    const key = keyThermal([...cores, { label: "hwmon:coretemp Package id 0", celsius: 60 }, { label: "hwmon:bnxt_en temp1", celsius: 92 }]);
    expect(key.map((k) => [k.kind, k.reading.label])).toEqual([
      ["cpu", "hwmon:coretemp Package id 0"],
      [null, "hwmon:bnxt_en temp1"],
    ]);
  });

  it("falls back to the hottest sensors when none is known", () => {
    expect(keyThermal(cores)).toHaveLength(3);
    expect(keyThermal([])).toEqual([]);
  });

  it("groups all readings by chip", () => {
    const g = groupThermal([{ label: "acpitz", celsius: 28 }, ...cores.slice(0, 2), { label: "x86_pkg_temp", celsius: 55 }]);
    expect(g.map((x) => [x.chip, x.items.map((i) => i.channel)])).toEqual([
      ["", ["acpitz", "x86_pkg_temp"]],
      ["coretemp", ["Core 0", "Core 1"]],
    ]);
  });
});

describe("gpu", () => {
  const snapshot = parseGpu(
    [
      "@@gpu_status ok",
      "@@gpu_driver",
      "550.54.15",
      "CUDA Version: 12.4",
      "@@gpu_cards",
      "0, GPU-aaa, NVIDIA GeForce RTX 3090, P2, 95, 40, 20480, 24576, 4096, 71, 320.50, 350.00, 65",
      "1, GPU-bbb, Tesla T4, P8, 0, 0, 0, 15360, 15360, 31, [N/A], 70.00, [N/A]",
      "junk",
      "@@gpu_procs",
      "GPU-bbb|300|512|bob|/usr/bin/ollama",
      "GPU-aaa|101|18000|alice|python",
      "GPU-aaa|102|[N/A]|alice|/opt/a|b",
      "@@end",
    ].join("\n")
  );

  it("parses versions, cards and processes", () => {
    expect(snapshot).toMatchObject({ status: "ok", driver: "550.54.15", cuda: "12.4" });
    expect(snapshot.cards).toHaveLength(2);
    expect(snapshot.cards[0]).toMatchObject({ uuid: "GPU-aaa", pstate: "P2", utilPercent: 95, memFree: 4096, powerLimitW: 350, fanPercent: 65 });
    expect(snapshot.cards[1]).toMatchObject({ powerW: null, fanPercent: null });
  });

  it("sorts processes by memory and maps them to the card", () => {
    expect(snapshot.processes.map((p) => [p.pid, p.gpu, p.memUsed, p.name])).toEqual([
      [101, 0, 18000, "python"],
      [300, 1, 512, "/usr/bin/ollama"],
      [102, 0, null, "/opt/a|b"],
    ]);
  });

  it("summarizes the cards", () => {
    expect(summarizeGpus(snapshot.cards)).toEqual({ count: 2, maxUtil: 95, memUsed: 20480, memTotal: 39936, maxCelsius: 71 });
    expect(summarizeGpus([])).toMatchObject({ count: 0, maxUtil: null, maxCelsius: null });
  });

  it("filters by PID, card, user and name", () => {
    const pids = (q: string) => filterGpuProcesses(snapshot.processes, q).map((p) => p.pid);
    expect(pids("101")).toEqual([101]);
    expect(pids("gpu1")).toEqual([300]);
    expect(pids("#0")).toEqual([101, 102]);
    expect(pids("ALICE")).toEqual([101, 102]);
    expect(pids("ollama")).toEqual([300]);
    expect(pids(" ")).toHaveLength(3);
  });

  it("reports a missing or failing nvidia-smi", () => {
    expect(parseGpu("@@gpu_status none\n@@end").status).toBe("none");
    expect(parseGpu("@@gpu_status error\nNVIDIA-SMI has failed\n@@end")).toMatchObject({ status: "error", error: "NVIDIA-SMI has failed" });
  });
});

describe("listening ports", () => {
  it("parses ss rows", () => {
    const text = [
      "@@ports_mode ss",
      'tcp   LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=812,fd=3))',
      'tcp   LISTEN 0 511 [::]:8080 [::]:* users:(("nginx",pid=900,fd=6),("nginx",pid=901,fd=6))',
      "udp   UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*",
      "@@end",
    ].join("\n");
    const r = parsePorts(text);
    expect(r.mode).toBe("ss");
    expect(r.ports.map((p) => [p.proto, p.address, p.port, p.pid, p.process])).toEqual([
      ["tcp", "0.0.0.0", 22, 812, "sshd"],
      ["udp", "127.0.0.53%lo", 53, null, ""],
      ["tcp", "::", 8080, 900, "nginx"],
    ].sort((a, b) => (a[2] as number) - (b[2] as number)));
  });
  it("parses netstat rows", () => {
    const text = ["@@ports_mode netstat", "tcp        0      0 0.0.0.0:3306   0.0.0.0:*   LISTEN   455/mysqld", "udp6       0      0 :::5353   :::*   120/avahi-daemon", "@@end"].join("\n");
    const r = parsePorts(text);
    expect(r.mode).toBe("netstat");
    expect(r.ports.map((p) => [p.proto, p.port, p.pid, p.process])).toEqual([
      ["tcp", 3306, 455, "mysqld"],
      ["udp", 5353, 120, "avahi-daemon"],
    ]);
  });
  it("handles none", () => {
    expect(parsePorts("@@ports_mode none\n@@end\n")).toEqual({ mode: "none", ports: [] });
    expect(parsePorts("")).toEqual({ mode: "none", ports: [] });
  });
});

describe("services", () => {
  it("merges enabled state and sorts failed first", () => {
    const text = [
      "@@systemd ok",
      "@@units",
      "ssh.service|loaded|active|running|OpenBSD Secure Shell server",
      "foo.service|loaded|failed|failed|Foo | with pipe",
      "cron.service|loaded|inactive|dead|Cron",
      "@@enabled",
      "ssh.service|enabled",
      "foo.service|disabled",
      "@@end",
    ].join("\n");
    const r = parseServices(text);
    expect(r.available).toBe(true);
    expect(r.units.map((u) => u.unit)).toEqual(["foo.service", "ssh.service", "cron.service"]);
    expect(r.units[0]).toMatchObject({ active: "failed", enabled: "disabled", description: "Foo | with pipe" });
    expect(r.units[2].enabled).toBe("");
  });
  it("reports unavailable without systemd", () => {
    expect(parseServices("@@systemd none\n@@end\n")).toEqual({ available: false, units: [] });
  });
});

describe("logins", () => {
  it("parses who and last", () => {
    const text = [
      "@@who",
      "root     pts/0        2024-05-01 10:12 (10.0.0.5)",
      "admin    tty1         2024-05-01 09:00",
      "@@last",
      "root     pts/0        10.0.0.5         Wed May  1 10:12   still logged in",
      "admin    tty1                          Wed May  1 09:00   still logged in",
      "reboot   system boot  5.15.0           Wed May  1 08:59   still running",
      "",
      "wtmp begins Mon Apr  1 00:00:00 2024",
      "@@end",
    ].join("\n");
    const r = parseLogins(text);
    expect(r.sessions).toEqual([
      { user: "root", tty: "pts/0", since: "2024-05-01 10:12", from: "10.0.0.5" },
      { user: "admin", tty: "tty1", since: "2024-05-01 09:00", from: "" },
    ]);
    expect(r.history).toHaveLength(2);
    expect(r.history[0]).toMatchObject({ user: "root", from: "10.0.0.5" });
    expect(r.history[1]).toMatchObject({ user: "admin", from: "" });
    expect(r.history[1].detail.startsWith("Wed May")).toBe(true);
  });
});

describe("compose", () => {
  const containers = [
    "web|nginx|web-nginx-1|running|Up 2 hours|nginx:1.25",
    "web|app|web-app-1|exited|Exited (1) 3 minutes ago|app:latest",
    "db|pg|db-pg-1|running|Up 5 days|postgres:16",
    "|standalone|standalone|running|Up 1 hour|busybox",
  ];

  it("parses v2 json and attaches containers", () => {
    const json = JSON.stringify([
      { Name: "web", Status: "running(1), exited(1)", ConfigFiles: "/srv/web/docker-compose.yml" },
      { Name: "db", Status: "running(1)", ConfigFiles: "/srv/db/compose.yml,/srv/db/override.yml" },
      { Name: "old", Status: "exited(2)", ConfigFiles: "/srv/old/compose.yml" },
    ]);
    const s = parseCompose(["@@compose_status ok", "@@compose_bin docker compose", "@@compose_ls", json, "@@compose_containers", ...containers, "@@end"].join("\n"));
    expect(s.status).toBe("ok");
    expect(s.bin).toBe("docker compose");
    expect(s.projects.map((p) => p.name)).toEqual(["db", "web", "old"]);
    const web = s.projects.find((p) => p.name === "web")!;
    expect(web).toMatchObject({ running: 1, total: 2 });
    expect(web.containers.map((c) => c.service)).toEqual(["app", "nginx"]);
    expect(composeProjectDir(web)).toBe("/srv/web");
    expect(s.projects.find((p) => p.name === "old")).toMatchObject({ running: 0, total: 0 });
  });

  it("parses v1 table", () => {
    const table = ["NAME      STATUS       CONFIG FILES", "web       running(1)   /srv/web/docker-compose.yml"].join("\n");
    const s = parseCompose(["@@compose_status ok", "@@compose_bin docker-compose", "@@compose_ls", table, "@@compose_containers", "@@end"].join("\n"));
    expect(s.projects).toHaveLength(1);
    expect(s.projects[0]).toMatchObject({ name: "web", status: "running(1)", configFiles: "/srv/web/docker-compose.yml" });
  });

  it("reports unavailable states", () => {
    expect(parseCompose("@@compose_status no_compose\n@@end\n")).toMatchObject({ status: "no_compose", projects: [] });
    expect(parseCompose("@@compose_status not_installed\n@@end\n").status).toBe("not_installed");
    expect(parseCompose("@@compose_status permission_denied\n@@end\n").status).toBe("permission_denied");
    expect(parseCompose("").status).toBe("daemon_down");
  });

  it("tolerates broken json", () => {
    const s = parseCompose(["@@compose_status ok", "@@compose_ls", "[{oops", "@@compose_containers", "@@end"].join("\n"));
    expect(s.projects).toEqual([]);
  });
});
