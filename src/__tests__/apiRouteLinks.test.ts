import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import type { SessionConfig } from "../types/domain";
import type { ApiRouteDesc } from "../types/api";
import { urlTarget, forwardRule, hasForwardRule, parseRouteDesc, routeDescText, routeSsh, routeStateText, routeText, ruleBlocker, splitTarget, viaRouteText, type SshPaneRef } from "../utils/apiRoute";
import { compactJson, grpcCommand, httpCommand, terminalPlan, terminalSession, websocketCommand } from "../utils/apiTerminal";
import { apiSessionVia } from "../services/serviceLinks";
import { apiLinkResources } from "../i18n.apiLinks";

const t = ((key: string, o?: Record<string, unknown>) => `${key}${o ? JSON.stringify(o) : ""}`) as unknown as TFunction;

const ssh = (id: string, label = "prod", extra: Partial<SessionConfig> = {}): SessionConfig => ({
  id,
  label,
  group: "g",
  protocol: "ssh",
  host: "10.0.0.1",
  port: 22,
  username: "root",
  authType: "password",
  term: "xterm-256color",
  keepAliveSecs: 60,
  ...extra,
});
const api = (extra: Partial<SessionConfig> = {}): SessionConfig => ({ ...ssh("a1", "api"), protocol: "api", host: "", port: 0, ...extra });

describe("route descriptions", () => {
  it("render the backend's structured routes in the UI language", () => {
    expect(viaRouteText(t, { name: "bastion", pane: "bastion (2)" })).toBe('apiLinks.route.viaPane{"name":"bastion","pane":"bastion (2)"}');
    expect(viaRouteText(t, { name: "bastion" })).toBe('apiLinks.route.viaBackground{"name":"bastion"}');
    expect(viaRouteText(t, "旧版文本")).toBe("旧版文本");
    expect(viaRouteText(t, undefined)).toBe("");
    const sessions = [ssh("s1", "prod-bastion")];
    expect(routeDescText(t, { kind: "via", sessionId: "s1" }, sessions)).toBe('api.route.viaName{"name":"prod-bastion"}');
    expect(routeDescText(t, { kind: "via", sessionId: "gone" }, sessions)).toContain("api.route.missing");
    expect(routeDescText(t, { kind: "via", sessionId: "s1", route: { name: "x" } })).toContain("apiLinks.route.viaBackground");
    expect(routeDescText(t, { kind: "pane", paneId: "p", name: "" })).toBe('apiLinks.route.pane{"name":"p"}');
    expect(routeDescText(t, { kind: "pane", paneId: "p", name: "" }, [], [{ paneId: "p", name: "root@h" }])).toBe('apiLinks.route.pane{"name":"root@h"}');
    expect(routeDescText(t, { kind: "proxy", type: "socks5", host: "h", port: 1 })).toBe('api.route.proxy{"kind":"SOCKS5","host":"h:1"}');
    expect(routeDescText(t, { kind: "node", id: "1234567890" })).toBe('api.route.node{"id":"123 456 7890"}');
    expect(routeDescText(t, { kind: "collectionProxy", host: "h", port: 8 })).toBe('apiLinks.route.collectionProxy{"host":"h:8"}');
    expect(routeDescText(t, { kind: "direct" })).toBe("api.route.direct");
  });

  it("reads the timeline's route: JSON from this version, text from older entries", () => {
    const d: ApiRouteDesc = { kind: "jump", host: "j", port: 22 };
    expect(parseRouteDesc(JSON.stringify(d))).toEqual(d);
    expect(parseRouteDesc("直连")).toBeNull();
    expect(parseRouteDesc('{"kind":"other"}')).toBeNull();
    expect(parseRouteDesc("{broken")).toBeNull();
    expect(routeText(t, JSON.stringify(d))).toBe('api.route.jump{"host":"j:22"}');
    expect(routeText(t, "经跳板机 j:22")).toBe("经跳板机 j:22");
    expect(routeText(t, undefined)).toBe("");
  });

  it("says how far the route got", () => {
    const via: ApiRouteDesc = { kind: "via", sessionId: "s1" };
    expect(routeStateText(t, { desc: via, state: "connecting" }, ["s1"])).toBe("apiLinks.state.reusing");
    expect(routeStateText(t, { desc: via, state: "connecting" }, [])).toBe("apiLinks.state.loggingIn");
    expect(routeStateText(t, { desc: { kind: "jump", host: "j", port: 22 }, state: "connecting" })).toBe("apiLinks.state.connecting");
    expect(routeStateText(t, { desc: via, state: "failed", error: "x" })).toBe("apiLinks.state.failed");
    expect(routeStateText(t, { desc: via, state: "idle" })).toBe("");
    expect(routeStateText(t, null)).toBe("");
  });
});

describe("the SSH session a route goes through", () => {
  const saved = [ssh("s1", "prod-bastion", { tunnels: [] })];
  const quick = ssh("quick-1", "", { host: "10.9.9.9" });
  const panes: SshPaneRef[] = [
    { paneId: "p1", name: "prod-bastion", session: saved[0] },
    { paneId: "p2", name: "10.9.9.9", session: quick },
  ];

  it("follows the pane's route over the session's own", () => {
    expect(routeSsh({ kind: "via", sessionId: "s1" }, api(), saved, panes)).toMatchObject({ kind: "session", paneId: "p1", session: { id: "s1" } });
    expect(routeSsh({ kind: "via", sessionId: "s1" }, api(), saved, [])).toEqual({ kind: "session", session: saved[0], paneId: undefined });
    expect(routeSsh({ kind: "session" }, api({ via: "s1" }), saved, panes)).toMatchObject({ kind: "session" });
    expect(routeSsh({ kind: "pane", paneId: "p2" }, api(), saved, panes)).toEqual({ kind: "pane", pane: panes[1] });
    // A pane of a saved session is that session.
    expect(routeSsh({ kind: "pane", paneId: "p1" }, api(), saved, panes)).toMatchObject({ kind: "session", paneId: "p1" });
    expect(routeSsh({ kind: "pane", paneId: "gone" }, api(), saved, panes)).toEqual({ kind: "none", reason: "paneGone" });
    expect(routeSsh({ kind: "via", sessionId: "deleted" }, api(), saved, panes)).toEqual({ kind: "none", reason: "missing" });
    expect(routeSsh({ kind: "direct" }, api({ via: "s1" }), saved, panes)).toEqual({ kind: "none", reason: "direct" });
    expect(routeSsh({ kind: "node", id: "1234567890" }, api(), saved, panes)).toEqual({ kind: "none", reason: "node", node: "1234567890" });
    expect(routeSsh({ kind: "session" }, api({ node: "1234567890" }), saved, panes)).toEqual({ kind: "none", reason: "node", node: "1234567890" });
    const jump = { enabled: true, host: "j", port: 22, username: "u", authType: "password" as const };
    expect(routeSsh({ kind: "session" }, api({ jumpHost: jump }), saved, panes)).toEqual({ kind: "none", reason: "jump" });
    expect(routeSsh({ kind: "session" }, api(), saved, panes)).toEqual({ kind: "none", reason: "direct" });
  });

  it("only saves forward rules to saved SSH sessions", () => {
    expect(ruleBlocker(routeSsh({ kind: "via", sessionId: "s1" }, api(), saved, panes))).toBeNull();
    expect(ruleBlocker(routeSsh({ kind: "pane", paneId: "p2" }, api(), saved, panes))).toBe("saveFirst");
    expect(ruleBlocker(routeSsh({ kind: "direct" }, api(), saved, panes))).toBe("direct");
    // Every reason has a message.
    for (const r of ["saveFirst", "direct", "node", "jump", "proxy", "missing", "paneGone"]) {
      expect(apiLinkResources["zh-CN"].apiLinks.forward.blocked).toHaveProperty(r);
      expect(apiLinkResources["en-US"].apiLinks.forward.blocked).toHaveProperty(r);
    }
  });

  it("finds the target of a request URL", () => {
    expect(urlTarget("http://localhost:3000/x?y=1")).toBe("localhost:3000");
    expect(urlTarget("https://api.example.com/v1")).toBe("api.example.com:443");
    expect(urlTarget("wss://h/s")).toBe("h:443");
    expect(urlTarget("grpc://10.0.0.5:50051")).toBe("10.0.0.5:50051");
    expect(urlTarget("grpcs://g")).toBe("g:443");
    expect(urlTarget("10.0.0.5:50051")).toBe("10.0.0.5:50051");
    expect(urlTarget("http://[::1]:8080/")).toBe("[::1]:8080");
    expect(urlTarget("{{base}}/x")).toBeNull();
    expect(urlTarget("ftp://h/")).toBeNull();
  });

  it("makes a local forward rule for a target", () => {
    expect(splitTarget("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
    expect(splitTarget("db.internal:5432")).toEqual({ host: "db.internal", port: 5432 });
    expect(splitTarget("nohost")).toBeNull();
    expect(splitTarget("h:0")).toBeNull();
    const rule = forwardRule("localhost:3000", "web")!;
    expect(rule).toEqual({ name: "web", kind: "local", listenHost: "127.0.0.1", listenPort: 3000, targetHost: "localhost", targetPort: 3000, enabled: true });
    expect(hasForwardRule([{ ...rule, listenPort: 13000 }], rule)).toBe(true);
    expect(hasForwardRule([{ ...rule, kind: "remote" }], rule)).toBe(false);
    expect(hasForwardRule(undefined, rule)).toBe(false);
  });
});

describe("run in terminal", () => {
  const saved = ssh("s1", "prod-bastion", { tunnels: [{ name: "", kind: "local", listenHost: "127.0.0.1", listenPort: 80, targetHost: "x", targetPort: 80, enabled: true }], startupCommand: "tmux a" });

  it("runs where the route leads", () => {
    expect(terminalPlan({ kind: "session", session: saved, paneId: "p1" })).toEqual({ where: "pane", paneId: "p1", session: saved, shell: "posix" });
    expect(terminalPlan({ kind: "session", session: saved })).toEqual({ where: "session", session: saved, shell: "posix" });
    expect(terminalPlan({ kind: "none", reason: "node", node: "1" }, () => "windows")).toEqual({ where: "node", node: "1", shell: "cmd" });
    expect(terminalPlan({ kind: "none", reason: "node", node: "1" }, () => "linux")).toEqual({ where: "node", node: "1", shell: "posix" });
    expect(terminalPlan({ kind: "none", reason: "jump" })).toEqual({ where: "local", shell: "cmd", note: "jump" });
    expect(terminalPlan({ kind: "none", reason: "direct" })).toEqual({ where: "local", shell: "cmd" });
  });

  it("opens a copy of the SSH session without its forwards, or a local / node shell", () => {
    const s = terminalSession({ where: "pane", paneId: "p1", session: saved, shell: "posix" }, "curl x", "t1", "Get");
    expect(s).toMatchObject({ id: "t1", label: "Get", protocol: "ssh", host: "10.0.0.1", startupCommand: "curl x", tunnels: [] });
    expect(terminalSession({ where: "node", node: "1", shell: "posix" }, "c", "t2", "n")).toMatchObject({ protocol: "custom", node: "1", startupCommand: "c" });
    expect(terminalSession({ where: "node", node: "1", shell: "cmd" }, "c", "t3", "n")).toMatchObject({ protocol: "cmd", node: "1" });
    expect(terminalSession({ where: "local", shell: "cmd" }, "c", "t4", "n")).toMatchObject({ protocol: "cmd", startupCommand: "c" });
  });

  it("writes one-line commands for each shell", () => {
    expect(compactJson('{\n  "a": 1\n}')).toBe('{"a":1}');
    expect(compactJson("not\njson")).toBe("not\njson");
    const req = { method: "POST", url: "http://h/x", headers: [{ name: "Content-Type", value: "application/json" }], body: { kind: "text" as const, text: '{\n  "a": "it\'s"\n}' } };
    const posix = httpCommand(req, "posix");
    expect(posix).not.toContain("\n");
    expect(posix).toContain(`--data-raw '{"a":"it'\\''s"}'`);
    const cmd = httpCommand(req, "cmd");
    expect(cmd).not.toContain("\n");
    expect(cmd.startsWith("curl ^\"http://h/x^\"")).toBe(true);

    const grpc = { url: "grpc://10.0.0.5:50051", method: "/pkg.Svc/Get", metadata: [{ name: "x-id", value: "1" }], messages: ['{\n "id": 1\n}', "{}"], protoFiles: ["C:\\p\\a.proto"], importPaths: [], plaintext: true, insecure: false };
    expect(grpcCommand(grpc, "posix", false)).toBe(`grpcurl -plaintext -H 'x-id: 1' -d '{"id":1} {}' 10.0.0.5:50051 pkg.Svc/Get`);
    const local = grpcCommand(grpc, "cmd", true);
    expect(local).toContain('-proto ^"C:\\p\\a.proto^"');
    expect(local).toContain('^"10.0.0.5:50051^" ^"pkg.Svc/Get^"');
    expect(local.startsWith("grpcurl -plaintext")).toBe(true);

    const ws = { url: "wss://h/s", headers: [{ name: "Authorization", value: "Bearer t" }], messages: ["hello"] };
    expect(websocketCommand(ws, "posix")).toBe("websocat -H 'Authorization: Bearer t' wss://h/s");
    expect(websocketCommand(ws, "cmd")).toBe('websocat -H ^"Authorization: Bearer t^" ^"wss://h/s^"');
  });
});

describe("new API session through a session", () => {
  it("is prefilled with the session to go through, in its group", () => {
    expect(apiSessionVia("api-1", ssh("s1", "prod-bastion"))).toMatchObject({ id: "api-1", label: "API · prod-bastion", group: "g", protocol: "api", via: "s1", api: {} });
  });
});

describe("i18n", () => {
  it("has every Chinese string in English", () => {
    const keys = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(apiLinkResources["en-US"].apiLinks)).toEqual(keys(apiLinkResources["zh-CN"].apiLinks));
  });
});
