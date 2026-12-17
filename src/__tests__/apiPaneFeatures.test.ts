import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import type { ApiHistoryDetail, ApiRunnerItem, ApiTreeNode } from "../types/api";
import { applySendEvent, eventJson, eventNames, eventsToText, filterEvents, filterLogs, liveSnapshot, liveStart, testCounts } from "../utils/apiLive";
import {
  base64Bytes,
  collectionData,
  countRequests,
  draftName,
  draftRequestJson,
  filterHistory,
  filterRunnerItems,
  folderPaths,
  forwardLocalUrl,
  historyToHar,
  parseTags,
  runnableRequests,
  runnerItemHasDetail,
  runnerStats,
  runnerStatusText,
} from "../utils/apiPaneOps";
import { oauth2CacheKey, resolveTemplate, tokenFacts } from "../utils/apiAuth";

const tree: ApiTreeNode = {
  kind: "folder",
  path: "",
  name: "shop",
  children: [
    {
      kind: "folder",
      path: "users",
      name: "Users",
      tags: ["smoke"],
      children: [
        { kind: "http", path: "users/list.yml", name: "List", method: "GET" },
        { kind: "http", path: "users/create.yml", name: "Create", method: "POST", tags: ["slow"] },
        { kind: "grpc", path: "users/rpc.yml", name: "Rpc" },
      ],
    },
    { kind: "graphql", path: "gql.yml", name: "GQL" },
    { kind: "script", path: "lib.js", name: "lib" },
  ],
};

describe("live responses", () => {
  it("folds send events and caps the event list", () => {
    const s = liveStart(1000);
    applySendEvent(s, { type: "start", status: 200, headers: [["content-type", "text/event-stream"]], sse: true }, 1001);
    for (let i = 0; i < 30; i++) applySendEvent(s, { type: "sse", event: { event: i % 2 ? "delta" : "", data: `{"n":${i}}`, id: String(i) } }, 1002 + i, 10);
    applySendEvent(s, { type: "progress", received: 4096 }, 1100);
    applySendEvent(s, { type: "progress", received: 10 }, 1101);
    expect(s.status).toBe(200);
    expect(s.sse).toBe(true);
    expect(s.received).toBe(4096);
    const snap = liveSnapshot(s, 10);
    expect(snap.events).toHaveLength(10);
    expect(snap.dropped).toBe(20);
    expect(snap.events[9].data).toBe('{"n":29}');
    expect(snap.events[0].event).toBe("message");
    expect(eventNames(snap.events)).toEqual(["message", "delta"]);
    expect(filterEvents(snap.events, "", "message")).toHaveLength(5);
    expect(filterEvents(snap.events, "n\":29")).toHaveLength(1);
    expect(eventJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(eventJson("[DONE]")).toEqual({ ok: false });
    expect(eventsToText([{ at: 0, event: "message", data: "a\nb" }, { at: 0, event: "x", data: "c", id: "7" }])).toBe("data: a\ndata: b\n\nevent: x\nid: 7\ndata: c");
  });

  it("counts tests and filters console output", () => {
    expect(testCounts({ tests: [{ name: "a", passed: true }], assertions: [{ name: "res.status eq 200", passed: false }] })).toEqual({ total: 2, failed: 1 });
    expect(testCounts(undefined)).toEqual({ total: 0, failed: 0 });
    const logs = [
      { level: "log" as const, text: "a", phase: "before-request" as const },
      { level: "warn" as const, text: "b", phase: "tests" as const },
    ];
    expect(filterLogs(logs, "tests")).toEqual([logs[1]]);
    expect(filterLogs(logs, "", ["log"])).toEqual([logs[0]]);
  });
});

describe("drafts and forwards", () => {
  const created = { info: { name: "users", type: "http", seq: 3 }, http: { method: "GET", url: "", auth: "inherit" } };

  it("fills a new request from a draft", () => {
    expect(draftRequestJson(created, { url: "http://10.0.0.5:8080/users?page=2", method: "post" }, "http")).toEqual({
      info: { name: "users", type: "http", seq: 3 },
      http: { method: "POST", url: "http://10.0.0.5:8080/users?page=2", auth: "inherit", params: [{ name: "page", value: "2", type: "query" }] },
    });
    expect(draftRequestJson({ info: { name: "x", seq: 1 }, websocket: { url: "" } }, { url: "ws://h/live" }, "websocket")).toEqual({ info: { name: "x", seq: 1 }, websocket: { url: "ws://h/live" } });
    const item = { info: { name: "from curl", type: "http" }, http: { method: "PUT", url: "https://a" } };
    expect(draftRequestJson(created, { item }, "http")).toEqual({ info: { name: "users", type: "http", seq: 3 }, http: { method: "PUT", url: "https://a" } });
    expect(draftName({ url: "http://10.0.0.5:8080/api/users/" }, "new")).toBe("/api/users");
    expect(draftName({ url: "http://10.0.0.5:8080" }, "new")).toBe("10.0.0.5:8080");
    expect(draftName({ name: " Mine " }, "new")).toBe("Mine");
    expect(draftName({}, "new")).toBe("new");
  });

  it("maps a URL to its local forward", () => {
    expect(forwardLocalUrl("http://10.0.0.5:8080/a/b?c=1#x", 51234)).toBe("http://127.0.0.1:51234/a/b?c=1#x");
    expect(forwardLocalUrl("https://internal.example.com", 4000)).toBe("https://127.0.0.1:4000/");
    expect(forwardLocalUrl("nonsense", 1)).toBe("http://127.0.0.1:1/");
  });
});

describe("history", () => {
  const entries = [
    { id: "1", time: 1, collection: "c", root: "r", path: "a.yml", name: "Login", method: "POST", url: "https://h/login", status: 200, totalMs: 5, bodySize: 1 },
    { id: "2", time: 2, collection: "c", root: "r", path: "b.yml", name: "List", method: "GET", url: "https://h/items", status: 404, totalMs: 5, bodySize: 1 },
  ];

  it("filters and converts to HAR", () => {
    expect(filterHistory(entries, "login").map((e) => e.id)).toEqual(["1"]);
    expect(filterHistory(entries, "404").map((e) => e.id)).toEqual(["2"]);
    expect(filterHistory(entries, "get").map((e) => e.id)).toEqual(["2"]);
    const detail: ApiHistoryDetail = {
      entry: entries[0],
      bodyTruncated: false,
      body: btoa("ok"),
      summary: {
        request: { method: "POST", url: "https://h/login", headers: [], body: { kind: "none" } },
        status: 200,
        statusText: "OK",
        httpVersion: "HTTP/1.1",
        headers: [["content-type", "text/plain"]],
        timeline: [],
        totalMs: 12,
        bodySize: 2,
        wireSize: 2,
        unresolved: [],
        url: "https://h/login",
        aborted: false,
        tests: [],
        assertions: [],
        logs: [],
      },
    };
    const har = historyToHar(detail)!;
    expect(har.response?.status).toBe(200);
    expect(har.response?.headers).toEqual([{ name: "content-type", value: "text/plain" }]);
    expect(har.response?.startedAt).toBe(new Date(1).toISOString());
    expect(historyToHar({ ...detail, summary: { ...detail.summary, request: undefined } })).toBeNull();
    expect(Array.from(base64Bytes(btoa("ok")))).toEqual([111, 107]);
  });
});

describe("runner", () => {
  it("plans like the backend and summarises results", () => {
    // gRPC and WebSocket requests run too (until the stream limits).
    expect(runnableRequests(tree, "").map((n) => n.path)).toEqual(["users/list.yml", "users/create.yml", "users/rpc.yml", "gql.yml"]);
    expect(runnableRequests(tree, "users").map((n) => n.path)).toEqual(["users/list.yml", "users/create.yml", "users/rpc.yml"]);
    expect(runnableRequests(tree, "", ["smoke"]).map((n) => n.path)).toEqual(["users/list.yml", "users/create.yml", "users/rpc.yml"]);
    expect(runnableRequests(tree, "", [], ["slow"]).map((n) => n.path)).toEqual(["users/list.yml", "users/rpc.yml", "gql.yml"]);
    expect(parseTags("a, b  c,,a")).toEqual(["a", "b", "c"]);
    const item = (passed: boolean, ms: number, iteration = 1): ApiRunnerItem => ({
      iteration,
      path: "p",
      name: "n",
      method: "GET",
      url: "u",
      status: 200,
      ms,
      tests: [{ name: "t", passed }],
      passed,
    });
    const items = [item(true, 10), item(false, 30), item(true, 20, 2)];
    expect(runnerStats(items)).toEqual({ requests: 3, passed: 2, failed: 1, skipped: 0, tests: 3, testsFailed: 1, assertions: 0, assertionsFailed: 0, totalMs: 60, avgMs: 20 });
    expect(filterRunnerItems(items, "failed")).toEqual([items[1]]);
    expect(filterRunnerItems(items, "all", 2)).toEqual([items[2]]);
    // Assertions count separately; skipped requests are neither passed nor failed.
    const asserted: ApiRunnerItem = { ...item(false, 5), tests: [], assertions: [{ name: "res.status eq 200", passed: false }, { name: "res.body", passed: true }] };
    const skipped: ApiRunnerItem = { ...item(true, 0), tests: [], skipped: true };
    const s = runnerStats([...items, asserted, skipped]);
    expect([s.passed, s.failed, s.skipped, s.assertions, s.assertionsFailed]).toEqual([2, 2, 1, 2, 1]);
    expect(filterRunnerItems([asserted, skipped], "failed")).toEqual([asserted]);
    expect(runnerItemHasDetail({ ...item(true, 1), tests: [] })).toBe(false);
    expect(runnerItemHasDetail({ ...item(true, 1), tests: [], messages: 3 })).toBe(true);
    expect(runnerStatusText({ ...item(true, 1), kind: "grpc", status: 0, statusText: "OK" })).toBe("0 OK");
    expect(runnerStatusText({ ...item(true, 1), status: 404 })).toBe("404");
    expect(runnerStatusText({ ...item(true, 1), status: undefined })).toBeUndefined();
  });
});

describe("collection export", () => {
  it("lists folders and reads the collection back", async () => {
    expect(folderPaths(tree)).toEqual([{ path: "users", name: "Users", depth: 0 }]);
    expect(countRequests(tree)).toBe(4);
    const files: Record<string, unknown> = {
      "opencollection.yml": { info: { name: "shop" } },
      "users/list.yml": { http: { url: "/l" } },
      "users/create.yml": { http: { url: "/c" } },
      "users/rpc.yml": { grpc: {} },
      "gql.yml": { graphql: {} },
      "environments/dev.yml": { variables: [] },
    };
    const { data, skipped } = await collectionData("shop", tree, [{ name: "dev", path: "environments/dev.yml" }, { name: "gone", path: "environments/gone.yml" }], async (p) => {
      if (p === "environments/gone.yml") throw new Error("missing");
      return (files[p] as Record<string, unknown>) ?? null;
    });
    expect(skipped).toEqual(["environments/gone.yml"]);
    expect(data.root).toEqual({ info: { name: "shop" } });
    expect(data.environments).toEqual([{ name: "dev", json: { variables: [] } }]);
    expect(data.items.map((i) => i.name)).toEqual(["Users", "GQL"]);
    const users = data.items[0];
    expect(users.kind === "folder" && users.items.map((i) => i.name)).toEqual(["List", "Create", "Rpc"]);
  });
});

describe("oauth 2", () => {
  const lookup = (n: string) => (n === "base" ? { status: "defined", value: "https://idp" } : n === "secret" ? { status: "secret" } : { status: "unknown" });

  it("finds where the token is cached", () => {
    expect(resolveTemplate("{{base}}/token", lookup)).toBe("https://idp/token");
    expect(resolveTemplate("{{secret}}/token", lookup)).toBeNull();
    expect(oauth2CacheKey({ flow: "client_credentials", accessTokenUrl: " {{base}}/token " }, lookup)).toEqual({ url: "https://idp/token", credentialsId: "credentials" });
    expect(oauth2CacheKey({ flow: "implicit", authorizationUrl: "{{base}}/auth", tokenConfig: { id: "mine" } }, lookup)).toEqual({ url: "https://idp/auth", credentialsId: "mine" });
    const f = tokenFacts({ access_token: "abc", token_type: "Bearer", expires_in: 60, created_at: 1_700_000_000_000, refresh_token: "r" });
    expect(f).toMatchObject({ accessToken: "abc", tokenType: "Bearer", refresh: true, expiresAt: 1_700_000_060_000 });
  });
});

describe("api strings", () => {
  it("has every new string in both languages", () => {
    const keys = [
      "api.resp.tab.events",
      "api.resp.tab.assertions",
      "api.resp.stop",
      "api.sse.filter",
      "api.security.banner",
      "api.forward.note",
      "api.history.note",
      "api.runner.start",
      "api.import.f.postman-v3",
      "api.export.f.har",
      "api.oauth.fetch",
      "api.toolbar.runner",
      "api.tree.runFolder",
      "api.draft.failed",
    ];
    for (const lng of ["zh-CN", "en-US"]) for (const k of keys) expect(i18n.exists(k, { lng }), `${lng} ${k}`).toBe(true);
  });
});
