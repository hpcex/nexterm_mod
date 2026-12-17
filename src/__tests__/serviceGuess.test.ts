import { describe, expect, it } from "vitest";
import {
  connectHost,
  containerEndpoints,
  firstContainerIp,
  guessByPort,
  guessContainer,
  guessImage,
  guessListeningPort,
  hostPort,
  httpUrlFor,
  imageWords,
  LINK_DB_ENGINES,
  parseContainerPorts,
  serviceDefaultPort,
  serviceLabel,
  type PortLike,
} from "../utils/serviceGuess";

const port = (p: number, process = "", pid: number | null = process ? 100 : null, proto = "tcp"): PortLike => ({ proto, port: p, pid, process });

describe("guessListeningPort: by process", () => {
  it("recognizes database servers on any port", () => {
    expect(guessListeningPort(port(3307, "mysqld"))).toEqual({ kind: "db", engine: "mysql" });
    expect(guessListeningPort(port(3306, "mariadbd"))).toEqual({ kind: "db", engine: "mysql", variant: "mariadb" });
    expect(guessListeningPort(port(5433, "postgres"))).toEqual({ kind: "db", engine: "postgres" });
    expect(guessListeningPort(port(5432, "postmaster"))).toEqual({ kind: "db", engine: "postgres" });
    expect(guessListeningPort(port(6380, "redis-server"))).toEqual({ kind: "db", engine: "redis" });
    expect(guessListeningPort(port(6379, "valkey-server"))).toEqual({ kind: "db", engine: "redis" });
    expect(guessListeningPort(port(27018, "mongod"))).toEqual({ kind: "db", engine: "mongodb" });
    expect(guessListeningPort(port(27017, "mongos"))).toEqual({ kind: "db", engine: "mongodb" });
    expect(guessListeningPort(port(1433, "sqlservr"))).toEqual({ kind: "db", engine: "sqlserver" });
    expect(guessListeningPort(port(4000, "tidb-server"))).toEqual({ kind: "db", engine: "mysql", variant: "tidb" });
  });

  it("is case-insensitive and takes netstat's PID/name and the kernel's 15-character names", () => {
    expect(guessListeningPort(port(3306, "MYSQLD"))).toEqual({ kind: "db", engine: "mysql" });
    expect(guessListeningPort(port(3306, "812/mysqld"))).toEqual({ kind: "db", engine: "mysql" });
    expect(guessListeningPort(port(8123, "clickhouse-serv"))).toEqual({ kind: "db", engine: "clickhouse" });
    expect(guessListeningPort(port(3389, "gnome-remote-de"))).toEqual({ kind: "desktop", protocol: "rdp" });
    // A different name that merely starts the same is not it.
    expect(guessListeningPort(port(26379, "redis-sentinel"))).toBeNull();
  });

  it("leaves out the ports of a server that are not its client protocol", () => {
    expect(guessListeningPort(port(33060, "mysqld"))).toBeNull();
    expect(guessListeningPort(port(10080, "tidb-server"))).toBeNull();
    expect(guessListeningPort(port(9000, "clickhouse-server"))).toBeNull();
    expect(guessListeningPort(port(8123, "clickhouse-server"))).toEqual({ kind: "db", engine: "clickhouse" });
    // Redis cluster bus: the client port + 10000 of the same process.
    const client = port(6379, "redis-server", 7);
    const bus = port(16379, "redis-server", 7);
    expect(guessListeningPort(bus, [client, bus])).toBeNull();
    expect(guessListeningPort(client, [client, bus])).toEqual({ kind: "db", engine: "redis" });
    expect(guessListeningPort(port(16379, "redis-server", 7), [port(6379, "redis-server", 8)])).toEqual({ kind: "db", engine: "redis" });
  });

  it("recognizes remote desktop servers", () => {
    expect(guessListeningPort(port(3389, "xrdp"))).toEqual({ kind: "desktop", protocol: "rdp" });
    expect(guessListeningPort(port(3390, "gnome-remote-desktop-daemon"))).toEqual({ kind: "desktop", protocol: "rdp" });
    expect(guessListeningPort(port(5900, "gnome-remote-desktop-daemon"))).toEqual({ kind: "desktop", protocol: "vnc" });
    for (const name of ["Xvnc", "x11vnc", "Xtigervnc", "wayvnc"]) {
      expect(guessListeningPort(port(5901, name))).toEqual({ kind: "desktop", protocol: "vnc" });
    }
    // Xvnc's X11 port and the VNC HTTP viewer are not VNC.
    expect(guessListeningPort(port(6001, "Xvnc"))).toBeNull();
    expect(guessListeningPort(port(5801, "Xvnc"))).toBeNull();
  });

  it("does not take UDP", () => {
    expect(guessListeningPort(port(3389, "xrdp", 1, "udp"))).toBeNull();
    expect(guessListeningPort(port(5432, "", null, "udp"))).toBeNull();
  });
});

describe("guessListeningPort: by port", () => {
  it("guesses well-known ports when the process is hidden", () => {
    expect(guessListeningPort(port(3306))).toEqual({ kind: "db", engine: "mysql" });
    expect(guessListeningPort(port(5432))).toEqual({ kind: "db", engine: "postgres" });
    expect(guessListeningPort(port(6379))).toEqual({ kind: "db", engine: "redis" });
    expect(guessListeningPort(port(27017))).toEqual({ kind: "db", engine: "mongodb" });
    expect(guessListeningPort(port(1433))).toEqual({ kind: "db", engine: "sqlserver" });
    expect(guessListeningPort(port(8123))).toEqual({ kind: "db", engine: "clickhouse" });
    expect(guessListeningPort(port(3389))).toEqual({ kind: "desktop", protocol: "rdp" });
    expect(guessListeningPort(port(5900))).toEqual({ kind: "desktop", protocol: "vnc" });
    expect(guessListeningPort(port(5999))).toEqual({ kind: "desktop", protocol: "vnc" });
    expect(guessListeningPort(port(6000))).toBeNull();
    expect(guessListeningPort(port(8080))).toBeNull();
  });

  it("guesses them behind a forwarding process, not for another known program", () => {
    expect(guessListeningPort(port(5432, "docker-proxy"))).toEqual({ kind: "db", engine: "postgres" });
    expect(guessListeningPort(port(3306, "sshd"))).toEqual({ kind: "db", engine: "mysql" });
    expect(guessListeningPort(port(5901, "kubectl"))).toEqual({ kind: "desktop", protocol: "vnc" });
    expect(guessListeningPort(port(5901, "node"))).toBeNull();
    expect(guessListeningPort(port(3306, "nginx"))).toBeNull();
  });

  it("guessByPort covers the list", () => {
    expect(guessByPort(1433)).toEqual({ kind: "db", engine: "sqlserver" });
    expect(guessByPort(5899)).toBeNull();
    expect(guessByPort(22)).toBeNull();
  });
});

describe("labels and default ports", () => {
  it("names a service", () => {
    expect(serviceLabel({ kind: "db", engine: "postgres" })).toBe("PostgreSQL");
    expect(serviceLabel({ kind: "db", engine: "mysql", variant: "mariadb" })).toBe("MariaDB");
    expect(serviceLabel({ kind: "desktop", protocol: "vnc" })).toBe("VNC");
  });

  it("knows default ports", () => {
    expect(serviceDefaultPort({ kind: "db", engine: "mysql", variant: "tidb" })).toBe(4000);
    expect(serviceDefaultPort({ kind: "db", engine: "redis" })).toBe(6379);
    expect(serviceDefaultPort({ kind: "desktop", protocol: "rdp" })).toBe(3389);
  });

  it("offers every engine but SQLite", () => {
    expect(LINK_DB_ENGINES).toContain("postgres");
    expect(LINK_DB_ENGINES).toContain("clickhouse");
    expect(LINK_DB_ENGINES).not.toContain("sqlite");
  });
});

describe("addresses", () => {
  it("reaches wildcards at the loopback", () => {
    for (const a of ["0.0.0.0", "::", "[::]", "*", ""]) expect(connectHost(a)).toBe("127.0.0.1");
    expect(connectHost("::1")).toBe("::1");
    expect(connectHost("[::1]")).toBe("::1");
    expect(connectHost("127.0.0.1")).toBe("127.0.0.1");
  });

  it("keeps other addresses", () => {
    expect(connectHost("10.0.1.5")).toBe("10.0.1.5");
    expect(connectHost("127.0.0.53%lo")).toBe("127.0.0.53");
    expect(connectHost("::ffff:192.168.1.2")).toBe("192.168.1.2");
    expect(connectHost("fe80::1%eth0")).toBe("fe80::1%eth0");
  });

  it("formats host:port", () => {
    expect(hostPort("127.0.0.1", 80)).toBe("127.0.0.1:80");
    expect(hostPort("::1", 5432)).toBe("[::1]:5432");
  });

  it("builds http URLs", () => {
    expect(httpUrlFor("0.0.0.0", 3000)).toBe("http://127.0.0.1:3000/");
    expect(httpUrlFor("10.0.0.5", 80)).toBe("http://10.0.0.5/");
    expect(httpUrlFor("::1", 8080)).toBe("http://[::1]:8080/");
    expect(httpUrlFor("*", 443)).toBe("https://127.0.0.1/");
    expect(httpUrlFor("127.0.0.1", 8443)).toBe("https://127.0.0.1:8443/");
    expect(httpUrlFor("localhost", 9000)).toBe("http://localhost:9000/");
    expect(httpUrlFor("fe80::1%eth0", 80)).toBe("http://[fe80::1%25eth0]/");
  });
});

describe("Docker", () => {
  it("parses published and exposed ports", () => {
    expect(parseContainerPorts("0.0.0.0:5432->5432/tcp, :::5432->5432/tcp")).toEqual([
      { hostAddress: "0.0.0.0", hostPort: 5432, containerPort: 5432, proto: "tcp" },
      { hostAddress: "::", hostPort: 5432, containerPort: 5432, proto: "tcp" },
    ]);
    expect(parseContainerPorts("6379/tcp")).toEqual([{ hostAddress: null, hostPort: null, containerPort: 6379, proto: "tcp" }]);
    expect(parseContainerPorts("[::]:8080-8081->80-81/tcp")).toEqual([
      { hostAddress: "::", hostPort: 8080, containerPort: 80, proto: "tcp" },
      { hostAddress: "::", hostPort: 8081, containerPort: 81, proto: "tcp" },
    ]);
    expect(parseContainerPorts("127.0.0.1:3307->3306/tcp, 33060/tcp, 53/udp")).toEqual([
      { hostAddress: "127.0.0.1", hostPort: 3307, containerPort: 3306, proto: "tcp" },
      { hostAddress: null, hostPort: null, containerPort: 33060, proto: "tcp" },
      { hostAddress: null, hostPort: null, containerPort: 53, proto: "udp" },
    ]);
    expect(parseContainerPorts("")).toEqual([]);
    expect(parseContainerPorts("1-65535/tcp")).toHaveLength(32);
  });

  it("picks one endpoint per TCP port, published first", () => {
    expect(containerEndpoints(parseContainerPorts(":::5432->5432/tcp, 0.0.0.0:5432->5432/tcp"))).toEqual([
      { host: "127.0.0.1", port: 5432, containerPort: 5432 },
    ]);
    expect(containerEndpoints(parseContainerPorts("127.0.0.1:3307->3306/tcp, 33060/tcp, 53/udp"))).toEqual([
      { host: "127.0.0.1", port: 3307, containerPort: 3306 },
      { host: null, port: 33060, containerPort: 33060 },
    ]);
    expect(containerEndpoints(parseContainerPorts("10.0.0.2:80->8080/tcp, 9090/tcp"))).toEqual([
      { host: "10.0.0.2", port: 80, containerPort: 8080 },
      { host: null, port: 9090, containerPort: 9090 },
    ]);
  });

  it("reads image names", () => {
    expect(imageWords("postgres:16-alpine")).toEqual(["postgres"]);
    expect(imageWords("registry.example.com:5000/team/mysql-server:8@sha256:abc")).toEqual(["registry", "example", "com:5000", "team", "mysql", "server"]);
  });

  it("recognizes database images", () => {
    expect(guessImage("mysql:8")).toEqual({ kind: "db", engine: "mysql" });
    expect(guessImage("mariadb:11")).toEqual({ kind: "db", engine: "mysql", variant: "mariadb" });
    expect(guessImage("percona:8")).toEqual({ kind: "db", engine: "mysql" });
    expect(guessImage("percona/percona-server-mongodb:7")).toEqual({ kind: "db", engine: "mongodb" });
    expect(guessImage("postgis/postgis:16-3.4")).toEqual({ kind: "db", engine: "postgres" });
    expect(guessImage("timescale/timescaledb:latest-pg16")).toEqual({ kind: "db", engine: "postgres" });
    expect(guessImage("bitnami/postgresql")).toEqual({ kind: "db", engine: "postgres" });
    expect(guessImage("redis/redis-stack-server")).toEqual({ kind: "db", engine: "redis" });
    expect(guessImage("valkey/valkey:8")).toEqual({ kind: "db", engine: "redis" });
    expect(guessImage("mongo:7")).toEqual({ kind: "db", engine: "mongodb" });
    expect(guessImage("mcr.microsoft.com/mssql/server:2022-latest")).toEqual({ kind: "db", engine: "sqlserver" });
    expect(guessImage("mcr.microsoft.com/azure-sql-edge")).toEqual({ kind: "db", engine: "sqlserver" });
    expect(guessImage("clickhouse/clickhouse-server:24")).toEqual({ kind: "db", engine: "clickhouse" });
    expect(guessImage("pingcap/tidb:v8")).toEqual({ kind: "db", engine: "mysql", variant: "tidb" });
  });

  it("does not take tools named after a database for it", () => {
    for (const image of ["mongo-express", "rediscommander/redis-commander", "prom/mysqld-exporter", "dpage/pgadmin4", "phpmyadmin", "redis/redisinsight", "nginx:latest", "sha256:0123abcd"]) {
      expect(guessImage(image)).toBeNull();
    }
  });

  it("finds the port a recognized container serves on", () => {
    const ep = (ports: string) => containerEndpoints(parseContainerPorts(ports));
    // The engine's default container port, published elsewhere on the host.
    expect(guessContainer("mysql:8", ep("0.0.0.0:3307->3306/tcp, 33060/tcp"))).toEqual({
      guess: { kind: "db", engine: "mysql" },
      endpoint: { host: "127.0.0.1", port: 3307, containerPort: 3306 },
    });
    // Not published: the container IP.
    expect(guessContainer("postgres:16", ep("5432/tcp"))).toEqual({
      guess: { kind: "db", engine: "postgres" },
      endpoint: { host: null, port: 5432, containerPort: 5432 },
    });
    // A custom port: the first one.
    expect(guessContainer("redis", ep("0.0.0.0:7000->7000/tcp"))?.endpoint).toEqual({ host: "127.0.0.1", port: 7000, containerPort: 7000 });
    // No ports at all: the container IP and the default port.
    expect(guessContainer("mongo", [])?.endpoint).toEqual({ host: null, port: 27017, containerPort: 27017 });
    // ClickHouse only on its HTTP port.
    expect(guessContainer("clickhouse/clickhouse-server", ep("0.0.0.0:9000->9000/tcp, 8123/tcp, 9009/tcp"))?.endpoint).toEqual({
      host: null,
      port: 8123,
      containerPort: 8123,
    });
    expect(guessContainer("clickhouse/clickhouse-server", ep("0.0.0.0:9000->9000/tcp"))?.endpoint).toEqual({ host: null, port: 8123, containerPort: 8123 });
  });

  it("falls back to well-known container ports", () => {
    const ep = (ports: string) => containerEndpoints(parseContainerPorts(ports));
    expect(guessContainer("myorg/db:1", ep("0.0.0.0:15432->5432/tcp"))).toEqual({
      guess: { kind: "db", engine: "postgres" },
      endpoint: { host: "127.0.0.1", port: 15432, containerPort: 5432 },
    });
    expect(guessContainer("linuxserver/rdesktop", ep("0.0.0.0:3390->3389/tcp"))?.guess).toEqual({ kind: "desktop", protocol: "rdp" });
    expect(guessContainer("nginx", ep("0.0.0.0:80->80/tcp"))).toBeNull();
  });

  it("reads the IP docker inspect prints", () => {
    expect(firstContainerIp("172.17.0.2 \n")).toBe("172.17.0.2");
    expect(firstContainerIp(" 172.18.0.5 10.0.9.3 ")).toBe("172.18.0.5");
    expect(firstContainerIp("  \n")).toBeNull();
    expect(firstContainerIp("Error: No such object")).toBeNull();
  });
});
