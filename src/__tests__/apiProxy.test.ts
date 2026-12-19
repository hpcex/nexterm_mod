import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import type { ApiCommandProxy, ApiExchange, ApiRouteDesc } from "../types/api";
import {
  connectionForm,
  connectionFromForm,
  connectionProblems,
  curlNoProxy,
  plainPassword,
  requestProxyMode,
  requestProxyOf,
  withCommandProxy,
  withRequestProxy,
} from "../utils/apiProxy";
import { parseRouteDesc, routeDescText, routeText } from "../utils/apiRoute";
import { trustFeatures } from "../utils/apiTrust";
import { sendEntries, PLAIN_WORDS } from "../utils/apiConsole";
import { cmdQuote, toCurl, toGrpcurl, toWebsocat } from "../utils/apiExport/snippets";
import { grpcCommand, httpCommand, websocketCommand } from "../utils/apiTerminal";
import { apiProxyResources } from "../i18n.apiProxy";

const t = ((key: string, o?: Record<string, unknown>) => `${key}${o ? JSON.stringify(o) : ""}`) as unknown as TFunction;

describe("a request's own proxy in nexterm.json", () => {
  it("reads the setting of a path", () => {
    const map = { "a.yml": { mode: "direct" }, "f/b.yml": { mode: "custom", config: { hostname: "p", port: 8080 } }, "c.yml": { mode: "weird" }, "d.yml": 1 };
    expect(requestProxyOf(map, "a.yml")).toEqual({ mode: "direct" });
    expect(requestProxyOf(map, "f/b.yml")).toEqual({ mode: "custom", config: { hostname: "p", port: 8080 } });
    expect(requestProxyOf(map, "c.yml")).toBeNull();
    expect(requestProxyOf(map, "d.yml")).toBeNull();
    expect(requestProxyOf(undefined, "a.yml")).toBeNull();
    expect(requestProxyMode(map, "f/b.yml")).toBe("custom");
    expect(requestProxyMode(map, "x.yml")).toBe("inherit");
  });

  it("changes one path and drops the map once empty", () => {
    const one = withRequestProxy(undefined, "a.yml", { mode: "direct" });
    expect(one).toEqual({ "a.yml": { mode: "direct" } });
    const two = withRequestProxy(one, "b.yml", { mode: "custom", config: { hostname: "p" } });
    expect(Object.keys(two!)).toEqual(["a.yml", "b.yml"]);
    expect(withRequestProxy(two, "a.yml", null)).toEqual({ "b.yml": { mode: "custom", config: { hostname: "p" } } });
    expect(withRequestProxy({ "a.yml": { mode: "direct" }, junk: 3 }, "a.yml", null)).toBeUndefined();
  });
});

describe("the custom proxy form", () => {
  it("round-trips Bruno's connection config, variables included", () => {
    const config = { protocol: "socks5", hostname: "{{proxyHost}}", port: "{{proxyPort}}", auth: { username: "u", password: "{{proxyPassword}}" }, bypassProxy: "localhost, *.corp" };
    const f = connectionForm(config);
    expect(f).toEqual({ protocol: "socks5", hostname: "{{proxyHost}}", port: "{{proxyPort}}", authOn: true, username: "u", password: "{{proxyPassword}}", bypassProxy: "localhost, *.corp" });
    expect(connectionFromForm(f)).toEqual(config);
    // A numeric port is written as a number (the schema's type); host trimmed.
    expect(connectionFromForm({ ...f, hostname: " p ", port: " 8080 " })).toMatchObject({ hostname: "p", port: 8080 });
    expect(connectionFromForm({ ...f, port: "" }).port).toBeUndefined();
  });

  it("keeps authentication on or off as chosen", () => {
    const empty = connectionForm(undefined);
    expect(empty).toMatchObject({ protocol: "http", authOn: false });
    // Turned on with nothing typed yet: still on when read back.
    expect(connectionForm(connectionFromForm({ ...empty, authOn: true })).authOn).toBe(true);
    const off = connectionFromForm({ ...empty, authOn: false, username: "u", password: "p" });
    expect(off.auth).toEqual({ username: "u", password: "p", disabled: true });
    expect(connectionForm(off).authOn).toBe(false);
  });

  it("warns about a password typed as is and about missing fields", () => {
    const f = connectionForm({ hostname: "p", port: 1080, auth: { username: "u", password: "secret" } });
    expect(plainPassword(f)).toBe(true);
    expect(plainPassword({ ...f, password: " {{proxyPassword}} " })).toBe(false);
    expect(plainPassword({ ...f, authOn: false })).toBe(false);
    expect(connectionProblems(f)).toEqual([]);
    expect(connectionProblems({ ...f, hostname: " ", port: "70000" })).toEqual(["host", "port"]);
    expect(connectionProblems({ ...f, port: "{{port}}" })).toEqual([]);
    expect(connectionProblems({ ...f, port: "" })).toEqual(["port"]);
  });
});

describe("commands with the request's proxy", () => {
  const custom = (protocol: string, extra: Partial<Extract<ApiCommandProxy, { mode: "custom" }>> = {}): ApiCommandProxy => ({
    mode: "custom",
    url: `${protocol === "socks5" ? "socks5h" : protocol === "socks4" ? "socks4a" : protocol}://u:p%40ss@p.corp:3128`,
    protocol,
    host: "p.corp",
    port: 3128,
    username: "u",
    password: "p@ss",
    bypass: [],
    ...extra,
  });
  const req = { method: "GET", url: "http://h/x", headers: [{ name: "Accept", value: "*/*" }], body: { kind: "none" as const } };

  it("maps bypass lists to curl's --noproxy", () => {
    expect(curlNoProxy(["localhost", "*.corp", ".lan", "127.*", "<local>", ""])).toBe("localhost,corp,lan");
    expect(curlNoProxy(["*"])).toBe("*");
  });

  it("gives curl --proxy / --noproxy", () => {
    const copied = withCommandProxy(toCurl(req), "curl", "posix", custom("socks5", { bypass: ["localhost", "*.corp"] }));
    expect(copied.text.split("\n")[0]).toBe("curl --proxy socks5h://u:p%40ss@p.corp:3128 --noproxy localhost,corp http://h/x \\");
    expect(copied.note).toBeUndefined();
    expect(withCommandProxy(httpCommand(req, "posix"), "curl", "posix", { mode: "direct" }).text).toBe("curl --noproxy '*' http://h/x -H 'Accept: */*'");
    const cmd = withCommandProxy(httpCommand(req, "cmd"), "curl", "cmd", custom("http"));
    expect(cmd.text.startsWith(`curl --proxy ${cmdQuote("http://u:p%40ss@p.corp:3128")} ^"http://h/x^"`)).toBe(true);
    // No setting: as it was.
    expect(withCommandProxy("curl x", "curl", "posix", undefined)).toEqual({ text: "curl x" });
    // A body piped in: the proxy still goes after `curl`.
    expect(withCommandProxy("echo AA== | base64 -d | curl x", "curl", "posix", { mode: "direct" }).text).toBe("echo AA== | base64 -d | curl --noproxy '*' x");
  });

  it("gives grpcurl HTTPS_PROXY, and says it cannot use SOCKS", () => {
    const grpc = { url: "grpc://10.0.0.5:50051", method: "/pkg.Svc/Get", metadata: [], messages: [], protoFiles: [], importPaths: [], plaintext: true, insecure: false };
    expect(withCommandProxy(grpcCommand(grpc, "posix", false), "grpcurl", "posix", custom("http", { bypass: [".lan"] })).text).toBe(
      "HTTPS_PROXY=http://u:p%40ss@p.corp:3128 NO_PROXY=lan grpcurl -plaintext 10.0.0.5:50051 pkg.Svc/Get"
    );
    expect(withCommandProxy(grpcCommand(grpc, "cmd", true), "grpcurl", "cmd", custom("https")).text.startsWith('set "HTTPS_PROXY=https://u:p%40ss@p.corp:3128" && grpcurl ')).toBe(true);
    expect(withCommandProxy(toGrpcurl(grpc), "grpcurl", "posix", { mode: "direct" }).text.startsWith("NO_PROXY='*' grpcurl")).toBe(true);
    const socks = withCommandProxy("grpcurl x", "grpcurl", "posix", custom("socks5"));
    expect(socks).toEqual({ text: "grpcurl x", note: "grpcurlSocks" });
  });

  it("gives websocat --socks5, and says it cannot use other proxies", () => {
    const ws = { url: "wss://h/s", headers: [], messages: ["hi"] };
    expect(withCommandProxy(toWebsocat(ws, { multiline: false }), "websocat", "posix", custom("socks5")).text).toBe("echo hi | websocat --socks5 p.corp:3128 --socks5-user-pass u:p@ss wss://h/s");
    expect(withCommandProxy(websocketCommand(ws, "cmd"), "websocat", "cmd", custom("socks5", { username: undefined, password: undefined })).text).toBe('websocat --socks5 ^"p.corp:3128^" ^"wss://h/s^"');
    expect(withCommandProxy("websocat x", "websocat", "posix", custom("http"))).toEqual({ text: "websocat x", note: "websocatProxy" });
    expect(withCommandProxy("websocat x", "websocat", "posix", { mode: "direct" })).toEqual({ text: "websocat x" });
  });
});

describe("proxy routes in the timeline and console", () => {
  const jump: ApiRouteDesc = { kind: "jump", host: "j", port: 22 };

  it("say which proxy a request used, or that it went around one", () => {
    expect(routeDescText(t, { kind: "requestProxy", type: "socks5", host: "p", port: 1080 })).toBe('apiProxy.route.request{"kind":"SOCKS5","host":"p:1080","over":"api.route.direct"}');
    expect(routeDescText(t, { kind: "requestProxy", type: "http", host: "p", port: 3128, over: jump })).toBe('apiProxy.route.requestOver{"kind":"HTTP","host":"p:3128","over":"api.route.jump{\\"host\\":\\"j:22\\"}"}');
    expect(routeDescText(t, { kind: "requestProxy", type: "http", host: "p", port: 3128, bypassed: true, over: jump })).toContain("apiProxy.route.requestBypassed");
    expect(routeDescText(t, { kind: "noProxy" })).toBe('apiProxy.route.noProxy{"over":"api.route.direct"}');
    expect(routeDescText(t, { kind: "proxyIgnored", over: jump })).toContain("apiProxy.route.ignored");
    expect(routeDescText(t, { kind: "collectionProxy", host: "p", port: 1, bypassed: true })).toBe('apiProxy.route.collectionBypassed{"over":"api.route.direct"}');
    expect(routeDescText(t, { kind: "collectionProxy", host: "p", port: 1, type: "http" })).toBe('apiLinks.route.collectionProxy{"host":"p:1"}');
    for (const kind of ["requestProxy", "noProxy", "proxyIgnored"]) expect(parseRouteDesc(JSON.stringify({ kind, type: "http", host: "h", port: 1 }))?.kind).toBe(kind);
  });

  it("renders the route of a console entry", () => {
    const route = JSON.stringify({ kind: "noProxy" });
    const x: ApiExchange = {
      method: "GET",
      url: "http://h/",
      httpVersion: "HTTP/1.1",
      requestHeaders: [],
      requestBodySize: 0,
      status: 200,
      statusText: "OK",
      responseHeaders: [],
      route,
      reusedConnection: false,
      timings: { sendMs: 1, waitMs: 1, downloadMs: 1, totalMs: 3 },
    };
    const summary = { status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [], timeline: [x], totalMs: 3, bodySize: 0, wireSize: 0, unresolved: [], url: "http://h/", aborted: false, tests: [], assertions: [], logs: [] };
    const plain = sendEntries({ request: "r", summary: summary as never });
    expect(plain[0].detail).toContain(route);
    const shown = sendEntries({ request: "r", summary: summary as never, words: { ...PLAIN_WORDS, route: (raw) => routeText(t, raw) } });
    expect(shown[0].detail).toContain("apiProxy.route.noProxy");
  });
});

describe("trust and strings", () => {
  it("names requests' own proxies among what trust turns on", () => {
    const f = trustFeatures({ scripts: false, insecureTls: false, caCertificate: false, clientCertificates: false, windowsLogon: false, systemEnv: [], requestProxies: ["p.corp:1080", "{{proxy}}:3128"] });
    expect(f).toEqual([{ key: "requestProxies", detail: "p.corp:1080, {{proxy}}:3128" }]);
  });

  it("has every Chinese string in English", () => {
    const keys = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(apiProxyResources["en-US"])).toEqual(keys(apiProxyResources["zh-CN"]));
  });
});
