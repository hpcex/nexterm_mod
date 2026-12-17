import { describe, expect, it } from "vitest";
import {
  addMessage,
  appendLog,
  base64ToBytes,
  base64ToHexText,
  binaryToBase64,
  bytesToBase64,
  convertMessageData,
  EMPTY_LOG,
  entryCopyText,
  entryDirection,
  filterLog,
  formatClock,
  hexToBytes,
  jsonProblem,
  logEntry,
  logToText,
  parseJsonText,
  previewText,
  removeMessage,
  renameMessage,
  selectedIndex,
  selectMessage,
  updateSelected,
  utf8Size,
  type MessageVariant,
} from "../utils/apiMessages";
import { wsCloseName, wsEventEntry, wsPayload, wsVariantsFromFile, wsVariantsToFile } from "../utils/apiWs";
import {
  addScriptEvent,
  clientStreams,
  connectRows,
  EMPTY_SCRIPT_RESULTS,
  exampleText,
  filterMethods,
  findGrpcMethod,
  grpcEventEntry,
  GRPC_HOOKS,
  grpcHookOf,
  grpcScriptCount,
  grpcStatusClass,
  grpcStatusName,
  grpcVariantsFromFile,
  grpcVariantsToFile,
  isBlankMessage,
  methodCount,
  methodKey,
  scriptCounts,
  shortMethod,
} from "../utils/apiGrpc";
import { withScript } from "../utils/apiDoc";
import type { ApiGrpcDescription } from "../types/api";
import { apiStreamResources } from "../i18n.apiStreams";
import { apiResources } from "../i18n.api";

const v = (title: string, data: string, selected = false, type: MessageVariant["type"] = "text"): MessageVariant => ({ title, data, selected, type });

describe("saved messages", () => {
  it("edits the selected message and creates the first one on the first edit", () => {
    expect(updateSelected([], { data: "hi" }, "json")).toEqual([{ title: "", selected: true, type: "json", data: "hi" }]);
    const vs = [v("a", "1"), v("b", "2", true)];
    expect(selectedIndex(vs)).toBe(1);
    expect(updateSelected(vs, { data: "x" }, "text")).toEqual([v("a", "1"), v("b", "x", true)]);
    expect(selectedIndex([v("a", "1"), v("b", "2")])).toBe(0);
    expect(selectMessage(vs, 0).map((m) => m.selected)).toEqual([true, false]);
  });

  it("adds a copy of the composer's message, naming the untitled first one", () => {
    const title = (n: number) => `M${n}`;
    expect(addMessage([v("", "hello", true, "json")], title, "text")).toEqual([v("M1", "hello", false, "json"), v("M2", "hello", true, "json")]);
    expect(addMessage([], title, "json")).toEqual([v("M1", "", false, "json"), v("M2", "", true, "json")]);
    expect(addMessage([v("a", "1"), v("b", "2", true)], title, "text").map((m) => [m.title, m.data, m.selected])).toEqual([
      ["a", "1", false],
      ["b", "2", false],
      ["M3", "2", true],
    ]);
  });

  it("removes and renames messages", () => {
    const vs = [v("a", "1"), v("b", "2", true), v("c", "3")];
    expect(removeMessage(vs, 1).map((m) => [m.title, m.selected])).toEqual([
      ["a", true],
      ["c", false],
    ]);
    expect(removeMessage(vs, 2).map((m) => m.selected)).toEqual([false, true]);
    expect(removeMessage([v("a", "1", true)], 0)).toEqual([]);
    expect(renameMessage(vs, 0, "  new ")[0].title).toBe("new");
    expect(renameMessage(vs, 0, "  ")).toBe(vs);
  });
});

describe("binary payloads", () => {
  it("converts between Base64, hex and bytes", () => {
    expect(bytesToBase64(new Uint8Array([1, 2, 3]))).toBe("AQID");
    expect(Array.from(base64ToBytes("AQID") ?? [])).toEqual([1, 2, 3]);
    expect(Array.from(base64ToBytes(" AQ ID ") ?? [])).toEqual([1, 2, 3]);
    expect(Array.from(base64ToBytes("_-8") ?? [])).toEqual([0xff, 0xef]);
    expect(base64ToBytes("A")).toBeNull();
    expect(base64ToBytes("not base64!")).toBeNull();
    expect(base64ToBytes("")?.length).toBe(0);
    const h = hexToBytes("0xde 0xad:BE-ef");
    expect(h.ok && Array.from(h.bytes)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(hexToBytes("abc")).toEqual({ ok: false, error: "hexOdd" });
    expect(hexToBytes("zz")).toEqual({ ok: false, error: "hexChar" });
    expect(binaryToBase64("01 02 03", "hex")).toEqual({ ok: true, base64: "AQID", size: 3 });
    expect(binaryToBase64("AQI D", "base64")).toEqual({ ok: true, base64: "AQID", size: 3 });
    expect(binaryToBase64("@@", "base64")).toEqual({ ok: false, error: "base64" });
    expect(base64ToHexText("AQID")).toBe("01 02 03");
    expect(base64ToHexText("%")).toBeNull();
    // Large inputs do not overflow the argument list.
    const big = new Uint8Array(200_000).fill(7);
    expect(base64ToBytes(bytesToBase64(big))?.length).toBe(200_000);
  });

  it("keeps the bytes when a message changes between text and binary", () => {
    expect(convertMessageData({ type: "text", data: "Hi" }, "binary")).toBe("SGk=");
    expect(convertMessageData({ type: "binary", data: "SGk=" }, "json")).toBe("Hi");
    // Not UTF-8: the Base64 stays.
    expect(convertMessageData({ type: "binary", data: "/w==" }, "text")).toBe("/w==");
    expect(convertMessageData({ type: "json", data: "{}" }, "xml")).toBe("{}");
    expect(convertMessageData({ type: "text", data: "" }, "binary")).toBe("");
  });

  it("measures and checks text", () => {
    expect(utf8Size("中a")).toBe(4);
    expect(jsonProblem('{"a":1}')).toBeNull();
    expect(jsonProblem("")).toBeNull();
    expect(jsonProblem('{"a": {{n}}}')).toBeNull();
    expect(jsonProblem("{a:1}")).toBeTruthy();
    expect(parseJsonText(' {"a":1} ')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonText("42")).toEqual({ ok: false });
    expect(parseJsonText("{bad}")).toEqual({ ok: false });
  });
});

describe("message log", () => {
  it("keeps the newest entries and counts messages", () => {
    let log = EMPTY_LOG;
    for (let i = 0; i < 5; i++) log = appendLog(log, [logEntry({ kind: i % 2 ? "received" : "sent", text: String(i) })], 3);
    expect(log.entries.map((e) => e.text)).toEqual(["2", "3", "4"]);
    expect(log.dropped).toBe(2);
    expect([log.sent, log.received]).toEqual([3, 2]);
    expect(appendLog(log, [])).toBe(log);
    const many = appendLog(EMPTY_LOG, Array.from({ length: 10 }, (_, i) => logEntry({ kind: "received", text: String(i) })), 4);
    expect(many.entries.length).toBe(4);
    expect(many.dropped).toBe(6);
    expect(many.received).toBe(10);
  });

  it("filters by direction and text, newest first", () => {
    const entries = [
      logEntry({ kind: "open", text: "connected" }),
      logEntry({ kind: "sent", text: "hello world" }),
      logEntry({ kind: "received", text: "HELLO back" }),
      logEntry({ kind: "ping", text: "" }),
      logEntry({ kind: "pong", text: "", incoming: true }),
      logEntry({ kind: "headers", text: "", pairs: [["content-type", "application/grpc"]] }),
    ];
    expect(filterLog(entries, "", "all").map((e) => e.kind)).toEqual(["headers", "pong", "ping", "received", "sent", "open"]);
    expect(filterLog(entries, "", "sent").map((e) => e.kind)).toEqual(["ping", "sent"]);
    expect(filterLog(entries, "", "received").map((e) => e.kind)).toEqual(["headers", "pong", "received"]);
    expect(filterLog(entries, "hello", "all").map((e) => e.kind)).toEqual(["received", "sent"]);
    expect(filterLog(entries, "GRPC", "all").map((e) => e.kind)).toEqual(["headers"]);
    expect(entryDirection(logEntry({ kind: "ping", text: "", incoming: true }))).toBe("in");
    expect(entryDirection(logEntry({ kind: "error", text: "x" }))).toBe("event");
  });

  it("copies entries as text", () => {
    expect(entryCopyText(logEntry({ kind: "received", text: '{"a":1}' }))).toBe('{\n  "a": 1\n}');
    expect(entryCopyText(logEntry({ kind: "received", text: "AQID", format: "binary" }))).toBe("AQID");
    expect(entryCopyText(logEntry({ kind: "received", text: "{}", json: { b: [1] } }))).toBe('{\n  "b": [\n    1\n  ]\n}');
    expect(entryCopyText(logEntry({ kind: "headers", text: "", pairs: [["a", "1"]] }))).toBe("a: 1");
    expect(entryCopyText(logEntry({ kind: "trailers", text: "", status: { code: 5, name: "NOT_FOUND", message: "nope" }, pairs: [["x", "y"]] }))).toBe("5 NOT_FOUND: nope\nx: y");
    const at = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
    expect(formatClock(at)).toBe("03:04:05.006");
    const text = logToText([logEntry({ at, kind: "sent", text: "hi" }), logEntry({ at, kind: "error", text: "boom" })], (k) => k.toUpperCase());
    expect(text).toBe("03:04:05.006 ↑ [SENT] hi\n03:04:05.006 ! [ERROR] boom");
    expect(previewText("a\n  b", 10)).toBe("a b");
    expect(previewText("x".repeat(20), 5)).toBe("xxxxx…");
  });
});

describe("websocket requests", () => {
  it("reads both message shapes of the file", () => {
    expect(wsVariantsFromFile(undefined)).toEqual([]);
    expect(wsVariantsFromFile({ type: "json", data: "{}" })).toEqual([v("", "{}", true, "json")]);
    expect(
      wsVariantsFromFile([
        { title: "a", selected: false, message: { type: "text", data: "1" } },
        { title: "b", selected: true, message: { type: "binary", data: "AQID" } },
      ])
    ).toEqual([v("a", "1"), v("b", "AQID", true, "binary")]);
    // No selection marked: the first is selected; unknown types read as text.
    expect(wsVariantsFromFile([{ title: "a", message: { type: "weird", data: "1" } }, { title: "b", message: { data: "2" } }]).map((m) => [m.type, m.selected])).toEqual([
      ["text", true],
      ["text", false],
    ]);
  });

  it("writes the short form for one untitled message and the list otherwise", () => {
    expect(wsVariantsToFile([])).toBeUndefined();
    expect(wsVariantsToFile([v("", "", true)])).toBeUndefined();
    expect(wsVariantsToFile([v("", "", true, "json")])).toEqual({ type: "json", data: "" });
    expect(wsVariantsToFile([v("", "hi", true)])).toEqual({ type: "text", data: "hi" });
    expect(wsVariantsToFile([v("a", "1", true)])).toEqual([{ title: "a", selected: true, message: { type: "text", data: "1" } }]);
    const file = [
      { title: "a", selected: false, message: { type: "text", data: "1" } },
      { title: "b", selected: true, message: { type: "xml", data: "<x/>" } },
    ];
    expect(wsVariantsToFile(wsVariantsFromFile(file))).toEqual(file);
    expect(wsVariantsToFile(wsVariantsFromFile({ type: "json", data: "{}" }))).toEqual({ type: "json", data: "{}" });
  });

  it("turns messages into what the backend sends", () => {
    expect(wsPayload({ type: "json", data: '{"a":"中"}' })).toEqual({ ok: true, kind: "json", data: '{"a":"中"}', size: 11 });
    expect(wsPayload({ type: "binary", data: "AQID" })).toEqual({ ok: true, kind: "binary", data: "AQID", size: 3 });
    expect(wsPayload({ type: "binary", data: "01 02" }, "hex")).toEqual({ ok: true, kind: "binary", data: "AQI=", size: 2 });
    expect(wsPayload({ type: "binary", data: "!!" })).toEqual({ ok: false, error: "base64" });
  });

  it("logs connection events", () => {
    const m = wsEventEntry({ type: "message", kind: "binary", data: "AQID", size: 3, at: 5 });
    expect([m.kind, m.format, m.text, m.size, m.at]).toEqual(["received", "binary", "AQID", 3, 5]);
    const ping = wsEventEntry({ type: "ping", at: 1 });
    expect([ping.kind, ping.incoming]).toEqual(["ping", true]);
    expect(wsEventEntry({ type: "closed", code: 1000, reason: "bye", at: 1 }).text).toBe("1000 · Normal Closure · bye");
    expect(wsEventEntry({ type: "closed", code: 4001, reason: "", at: 1 }).text).toBe("4001 · Application");
    expect(wsEventEntry({ type: "error", message: "reset", at: 1 }).kind).toBe("error");
    expect(wsCloseName(1006)).toBe("Abnormal Closure");
    expect(wsCloseName(2000)).toBe("");
  });
});

describe("grpc requests", () => {
  const desc: ApiGrpcDescription = {
    source: "reflection",
    warnings: [],
    services: [
      {
        name: "hello.HelloService",
        methods: [
          { name: "SayHello", fullName: "hello.HelloService.SayHello", path: "/hello.HelloService/SayHello", kind: "unary", inputType: "hello.HelloRequest", outputType: "hello.HelloResponse" },
          { name: "LotsOfGreetings", fullName: "hello.HelloService.LotsOfGreetings", path: "/hello.HelloService/LotsOfGreetings", kind: "client-streaming", inputType: "hello.HelloRequest", outputType: "hello.HelloResponse" },
        ],
      },
      { name: "grpc.health.v1.Health", methods: [{ name: "Check", fullName: "grpc.health.v1.Health.Check", path: "/grpc.health.v1.Health/Check", kind: "unary", inputType: "a", outputType: "b" }] },
    ],
  };

  it("reads and writes the message field", () => {
    expect(grpcVariantsFromFile(undefined)).toEqual([]);
    expect(grpcVariantsFromFile('{"a":1}')).toEqual([v("", '{"a":1}', true, "json")]);
    expect(grpcVariantsFromFile([{ title: "m1", message: "{}" }, { title: "m2", message: "{}" }]).map((m) => m.selected)).toEqual([true, false]);
    expect(grpcVariantsFromFile([{ title: "m1", message: "1" }, { title: "m2", selected: true, message: "2" }]).map((m) => m.selected)).toEqual([false, true]);
    expect(grpcVariantsToFile([])).toBeUndefined();
    expect(grpcVariantsToFile([v("", "", true, "json")])).toBeUndefined();
    expect(grpcVariantsToFile([v("", "{}", true, "json")])).toBe("{}");
    expect(grpcVariantsToFile([v("m1", "{}", true, "json")])).toEqual([{ title: "m1", message: "{}" }]);
    expect(grpcVariantsToFile([v("m1", "1", false, "json"), v("m2", "2", true, "json")])).toEqual([
      { title: "m1", message: "1" },
      { title: "m2", selected: true, message: "2" },
    ]);
    // A Bruno list without `selected` comes back unchanged.
    const bruno = [
      { title: "message 1", message: "{}" },
      { title: "message 2", message: '{"x":1}' },
    ];
    expect(grpcVariantsToFile(grpcVariantsFromFile(bruno))).toEqual(bruno);
    expect(grpcVariantsToFile(selectMessage(grpcVariantsFromFile(bruno), 0))).toEqual(bruno);
  });

  it("finds and filters methods", () => {
    expect(methodKey("/a.B/C")).toBe("a.B/C");
    expect(methodKey("a.B.C")).toBe("a.B/C");
    expect(findGrpcMethod(desc, "hello.HelloService.SayHello")?.kind).toBe("unary");
    expect(findGrpcMethod(desc, "/hello.HelloService/LotsOfGreetings")?.kind).toBe("client-streaming");
    expect(findGrpcMethod(desc, "/x.Y/Z")).toBeUndefined();
    expect(findGrpcMethod(null, "/a.B/C")).toBeUndefined();
    expect(methodCount(desc)).toBe(3);
    expect(filterMethods(desc, "").length).toBe(2);
    expect(filterMethods(desc, "lots").map((g) => [g.name, g.methods.map((m) => m.name)])).toEqual([["hello.HelloService", ["LotsOfGreetings"]]]);
    expect(filterMethods(desc, "health").map((g) => g.methods.length)).toEqual([1]);
    expect(shortMethod("/hello.HelloService/SayHello")).toBe("HelloService/SayHello");
    expect(clientStreams("bidi-streaming")).toBe(true);
    expect(clientStreams("server-streaming")).toBe(false);
  });

  it("names and colours status codes", () => {
    expect(grpcStatusName(0)).toBe("OK");
    expect(grpcStatusName(16)).toBe("UNAUTHENTICATED");
    expect(grpcStatusName(99)).toBe("UNKNOWN");
    expect(grpcStatusClass(0)).toBe("ok");
    expect(grpcStatusClass(3)).toBe("client");
    expect(grpcStatusClass(14)).toBe("server");
    expect(grpcStatusClass(undefined)).toBe("none");
  });

  it("handles templates and call events", () => {
    expect(isBlankMessage(" { } ")).toBe(true);
    expect(isBlankMessage('{"a":1}')).toBe(false);
    expect(exampleText({ name: "" })).toBe('{\n  "name": ""\n}');
    expect(exampleText(undefined)).toBe("{}");
    const msg = grpcEventEntry({ type: "message", json: { a: 1 }, size: 2 });
    expect([msg.kind, msg.text, msg.size, msg.json]).toEqual(["received", '{"a":1}', 2, { a: 1 }]);
    const tr = grpcEventEntry({ type: "trailers", code: 5, name: "", message: "no", metadata: [["k", "v"]] });
    expect(tr.status).toEqual({ code: 5, name: "NOT_FOUND", message: "no", details: undefined });
    expect(tr.pairs).toEqual([["k", "v"]]);
    const conn = grpcEventEntry({ type: "connected", route: "直连", remoteAddr: "1.2.3.4:50051", timing: { connectMs: 3 } });
    expect([conn.kind, conn.text]).toEqual(["open", "直连 · 1.2.3.4:50051"]);
    expect(connectRows({ route: "r", timing: { dnsMs: 1, connectMs: 2 } })).toEqual({ route: "r", remote: undefined, dnsMs: 1, connectMs: 2, tlsMs: undefined, tls: undefined });
    expect(grpcEventEntry({ type: "headers", metadata: [["a", "b"]] }).kind).toBe("headers");
    expect(grpcEventEntry({ type: "error", message: "x" }).text).toBe("x");
  });
});

describe("grpc hooks", () => {
  it("names the hooks of a request", () => {
    expect(GRPC_HOOKS).toEqual(["before-call-start", "before-message-send", "after-message-receive", "after-call-end"]);
    expect(grpcHookOf("grpc:after-call-end")).toBe("after-call-end");
    expect(grpcHookOf("tests")).toBeUndefined();
    const scripts = [
      { type: "before-request", code: "x" },
      { type: "grpc:before-call-start", code: "bru.grpc.request.metadata.upsert('a', 'b')" },
      { type: "grpc:after-call-end", code: "  " },
    ];
    expect(grpcScriptCount(scripts)).toBe(1);
    expect(grpcScriptCount(undefined)).toBe(0);
  });

  it("edits hooks in Bruno's order without touching other scripts", () => {
    let s = withScript([{ type: "hooks", code: "h" }, { type: "tests", code: "t" }], "grpc:after-call-end", "ace");
    s = withScript(s, "grpc:before-call-start", "bcs");
    s = withScript(s, "before-request", "pre");
    expect(s.map((x) => x.type)).toEqual(["before-request", "grpc:before-call-start", "grpc:after-call-end", "hooks", "tests"]);
    s = withScript(s, "grpc:before-call-start", "bcs2");
    expect(s[1]).toEqual({ type: "grpc:before-call-start", code: "bcs2" });
    expect(withScript(s, "grpc:after-call-end", "").map((x) => x.type)).toEqual(["before-request", "grpc:before-call-start", "hooks", "tests"]);
  });

  it("collects the results of hook runs", () => {
    let r = addScriptEvent(EMPTY_SCRIPT_RESULTS, {
      type: "script",
      hook: "after-message-receive",
      tests: [{ name: "a", passed: true }, { name: "b", passed: false, error: "expected 1 to equal 2" }],
      logs: [{ level: "log", text: "hi", phase: "after-message-receive" }],
      error: null,
    });
    r = addScriptEvent(r, { type: "script", hook: "after-call-end", tests: [], logs: [], error: "TypeError: x" });
    expect(r.tests.map((t) => [t.name, t.passed, t.hook])).toEqual([
      ["a", true, "after-message-receive"],
      ["b", false, "after-message-receive"],
    ]);
    expect(r.errors).toEqual([{ hook: "after-call-end", message: "TypeError: x" }]);
    expect(r.logs).toHaveLength(1);
    expect(scriptCounts(r)).toEqual({ total: 2, failed: 1, errors: 1 });
    expect(EMPTY_SCRIPT_RESULTS.tests).toHaveLength(0);
    // Over the limit: counted, not kept.
    const many = { type: "script" as const, hook: "after-message-receive" as const, tests: [1, 2, 3].map((n) => ({ name: `t${n}`, passed: true })), logs: [] };
    const capped = addScriptEvent(addScriptEvent(EMPTY_SCRIPT_RESULTS, many, 4), many, 4);
    expect(capped.tests).toHaveLength(4);
    expect(capped.dropped).toBe(2);
  });
});

describe("stream editor strings", () => {
  const keys = (o: unknown, prefix = ""): string[] =>
    o && typeof o === "object" ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix.slice(0, -1)];

  it("has every string in both languages", () => {
    expect(keys(apiStreamResources["en-US"]).sort()).toEqual(keys(apiStreamResources["zh-CN"]).sort());
  });

  it("does not overwrite strings of i18n.api.ts", () => {
    const ours = new Set(keys(apiStreamResources["zh-CN"]));
    expect(keys(apiResources["zh-CN"]).filter((k) => ours.has(k))).toEqual([]);
    expect(Object.keys(apiResources["zh-CN"].api).filter((k) => ["ws", "grpc", "msg"].includes(k))).toEqual([]);
  });
});
