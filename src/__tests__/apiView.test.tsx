import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { apiViewResources } from "../i18n.apiView";
import type { ApiExchange, ApiRunSummary, ApiWsConnectInfo } from "../types/api";
import { MessageLog } from "../components/api/MessageLog";
import { ResponseView } from "../components/api/ResponseView";
import {
  appendConsole,
  consoleCounts,
  consoleToText,
  createConsoleStore,
  EMPTY_CONSOLE,
  filterConsole,
  requestBodyText,
  sendEntries,
  wsClosedEntry,
  wsFailedEntry,
  wsOpenEntry,
} from "../utils/apiConsole";
import { createAcker, unpackBatch } from "../utils/apiFlow";
import { applySendEvent, liveLog, liveReconnect, liveSnapshot, liveStart } from "../utils/apiLive";
import { appendLog, EMPTY_LOG, entryNames, filterLog, logEntry, logToJsonLines, logToText, newerThan, utf8Length } from "../utils/apiMessages";
import { reconnectDelay, shouldReconnect, SSE_DEFAULT_RETRY, SSE_MAX_DELAY, withLastEventId } from "../utils/apiSse";

const exchange = (over: Partial<ApiExchange> = {}): ApiExchange => ({
  method: "POST",
  url: "https://api.example.com/orders",
  httpVersion: "HTTP/1.1",
  requestHeaders: [["content-type", "application/json"]],
  requestBodySize: 9,
  status: 201,
  statusText: "Created",
  responseHeaders: [["content-type", "application/json"]],
  remoteAddr: "10.0.0.5:443",
  route: "direct",
  reusedConnection: false,
  timings: { dnsMs: 1, connectMs: 2, tlsMs: 3, sendMs: 1, waitMs: 40, downloadMs: 2, totalMs: 49 },
  ...over,
});

const summary = (over: Partial<ApiRunSummary> = {}): ApiRunSummary => ({
  request: { method: "POST", url: "https://api.example.com/orders", headers: [{ name: "content-type", value: "application/json" }], body: { kind: "text", text: '{"a":1}' } },
  status: 201,
  statusText: "Created",
  httpVersion: "HTTP/1.1",
  headers: [["content-type", "application/json"]],
  timeline: [exchange()],
  totalMs: 49,
  bodySize: 8,
  wireSize: 8,
  unresolved: [],
  url: "https://api.example.com/orders",
  aborted: false,
  tests: [],
  assertions: [],
  logs: [
    { level: "log", text: "before", phase: "before-request" },
    { level: "warn", text: "after", phase: "after-response" },
  ],
  ...over,
});

describe("view strings", () => {
  it("keeps Chinese and English in step", () => {
    const keys = (o: unknown, prefix = ""): string[] => (typeof o === "object" && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix]);
    expect(keys(apiViewResources["en-US"]).sort()).toEqual(keys(apiViewResources["zh-CN"]).sort());
    for (const lng of ["zh-CN", "en-US"]) {
      for (const k of ["skipped", "reconnect", "complete"]) expect(i18n.exists(`api.view.marker.${k}`, { lng })).toBe(true);
      for (const k of ["error", "warn", "info", "log", "debug"]) expect(i18n.exists(`api.paneConsole.level.${k}`, { lng })).toBe(true);
      for (const k of ["bom", "header", "document", "guess"]) expect(i18n.exists(`api.view.charset.source.${k}`, { lng })).toBe(true);
      // Merged next to the strings the message log already had.
      expect(i18n.exists("api.msg.log.pause", { lng })).toBe(true);
      expect(i18n.exists("api.msg.log.filter", { lng })).toBe(true);
    }
  });
});

describe("message log additions", () => {
  it("names, markers, pause counts and exports", () => {
    const a = logEntry({ at: Date.UTC(2026, 0, 1), kind: "received", text: '{"x":1}', size: 7, name: "delta", eventId: "4" });
    const b = logEntry({ at: Date.UTC(2026, 0, 1), kind: "info", text: "", marker: { key: "skipped", count: 12 } });
    const c = logEntry({ at: Date.UTC(2026, 0, 1), kind: "received", format: "binary", text: "AAE=", size: 2, name: "message" });
    const log = appendLog(EMPTY_LOG, [a, b, c]);
    expect(log.received).toBe(2);
    expect(entryNames(log.entries)).toEqual(["delta", "message"]);
    // The name filter keeps markers; the search looks at names and ids.
    expect(filterLog(log.entries, "", "all", "delta").map((e) => e.id)).toEqual([b.id, a.id]);
    expect(filterLog(log.entries, "#4".slice(1), "all").map((e) => e.id)).toEqual([b.id, a.id]);
    expect(newerThan(log.entries, [a])).toBe(1);
    expect(newerThan(log.entries, [])).toBe(2);
    const lines = logToJsonLines(log.entries).split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ kind: "received", direction: "in", name: "delta", id: "4", size: 7, text: '{"x":1}' });
    expect(lines[0].time).toBe("2026-01-01T00:00:00.000Z");
    expect(lines[1]).toMatchObject({ marker: { key: "skipped", count: 12 } });
    expect(lines[2]).toMatchObject({ base64: "AAE=" });
    const text = logToText(log.entries, (k) => k, (m) => `skipped ${m.count}`);
    expect(text).toContain("[received delta#4] {\"x\":1}");
    expect(text).toContain("-- skipped 12 --");
    expect(utf8Length("aé中😀")).toBe(1 + 2 + 3 + 4);
  });

  it("renders markers, names and the pause / export tools", () => {
    const log = appendLog(EMPTY_LOG, [
      logEntry({ kind: "received", text: "hi", name: "ping" }),
      logEntry({ kind: "received", text: "yo", name: "pong" }),
      logEntry({ kind: "info", text: "", marker: { key: "skipped", count: 3 } }),
    ]);
    const html = renderToStaticMarkup(<MessageLog log={log} onClear={vi.fn()} emptyHint="none" receiveOnly />);
    expect(html).toContain("api-msg-marker-skipped");
    expect(html).toContain(i18n.t("api.view.marker.skipped", { count: 3 }));
    expect(html).toContain(i18n.t("api.msg.log.allNames"));
    expect(html).toContain("api-msg-name");
    expect(html).toContain(i18n.t("api.msg.log.export"));
    // Streams that only receive have no sent / received filter.
    expect(html).not.toContain("api-seg");
  });
});

describe("live responses", () => {
  it("folds batches with skipped events, body text and reconnects", () => {
    const s = liveStart(0);
    applySendEvent(s, { type: "start", status: 200, headers: [], sse: true }, 1);
    applySendEvent(s, { type: "sse", seq: 2, events: [{ event: "", data: "a", id: "1" }, { type: "skipped", count: 5 }, { event: "x", data: "b" }], lastId: "1", retry: 1500 }, 2);
    expect(s.events.map((e) => e.marker?.key ?? e.name)).toEqual(["message", "skipped", "x"]);
    expect(s.eventCount).toBe(7);
    expect([s.seq, s.lastId, s.retryMs]).toEqual([2, "1", 1500]);
    // An older batch number does not go back.
    applySendEvent(s, { type: "sse", seq: 1, events: [] }, 3);
    expect(s.seq).toBe(2);
    liveReconnect(s, 1, 4);
    expect(s.status).toBeUndefined();
    expect(s.sse).toBe(true);
    expect(s.attemptSse).toBeUndefined();
    expect(s.events[s.events.length - 1].marker).toEqual({ key: "reconnect", attempt: 1, lastId: "1" });
    applySendEvent(s, { type: "start", status: 200, headers: [], sse: false }, 5);
    expect(s.sse).toBe(true);
    expect(s.attemptSse).toBe(false);
    expect(s.reconnecting).toBeUndefined();
    expect(liveLog(liveSnapshot(s)).received).toBe(7);

    const t = liveStart(0);
    applySendEvent(t, { type: "start", status: 200, headers: [["content-type", "text/plain"]], sse: false }, 1);
    applySendEvent(t, { type: "body", text: "hello " }, 2);
    applySendEvent(t, { type: "body", text: "world", cut: true }, 3);
    expect([t.text, t.textCut]).toEqual(["hello world", true]);
  });

  it("shows text as it arrives and an event stream in the message log", () => {
    const live = liveStart(0);
    applySendEvent(live, { type: "start", status: 200, headers: [["content-type", "text/plain"]], sse: false }, 1);
    const html = renderToStaticMarkup(<ResponseView result={null} sending onCancel={vi.fn()} live={live} />);
    expect(html).toContain(i18n.t("api.view.live.waiting"));
    expect(html).toContain(i18n.t("api.view.live.headers"));
    const sse = liveStart(0);
    applySendEvent(sse, { type: "start", status: 200, headers: [], sse: true }, 1);
    applySendEvent(sse, { type: "sse", seq: 1, events: [{ event: "tick", data: '{"n":1}' }] }, 2);
    const controls = { auto: true, setAuto: vi.fn(), pending: null, gaveUp: 0, reconnectNow: vi.fn(), cancel: vi.fn() };
    const streaming = renderToStaticMarkup(<ResponseView result={null} sending onCancel={vi.fn()} live={sse} sse={controls} />);
    expect(streaming).toContain("api-msg-log");
    expect(streaming).toContain("tick");
    expect(streaming).toContain(i18n.t("api.view.sse.autoReconnect"));
  });

  it("shows the detected charset and a pending reconnect", () => {
    const sse = liveStart(0);
    applySendEvent(sse, { type: "start", status: 200, headers: [], sse: true }, 1);
    applySendEvent(sse, { type: "sse", seq: 1, events: [{ event: "tick", data: "1" }] }, 2);
    const result = { spilled: false, charset: { name: "GBK", source: "guess" as const }, summary: summary({ headers: [["content-type", "text/event-stream"]] }) };
    const pending = { auto: true, setAuto: vi.fn(), pending: { at: Date.now() + 3000, attempt: 2 }, gaveUp: 0, reconnectNow: vi.fn(), cancel: vi.fn() };
    const html = renderToStaticMarkup(<ResponseView result={result} sending={false} onCancel={vi.fn()} live={sse} sse={pending} />);
    expect(html).toContain(i18n.t("api.view.sse.reconnectNow"));
    expect(html).toContain(i18n.t("api.view.sse.reconnectIn", { seconds: 3, attempt: 2 }));
    const gaveUp = renderToStaticMarkup(<ResponseView result={result} sending={false} onCancel={vi.fn()} live={sse} sse={{ ...pending, pending: null, gaveUp: 10 }} />);
    expect(gaveUp).toContain(i18n.t("api.view.sse.gaveUp", { count: 10 }));
  });
});

describe("event stream reconnecting", () => {
  it("decides, waits and sets Last-Event-ID", () => {
    const base = { stopped: false, wasStream: true, stream: true, responded: true };
    expect(shouldReconnect(base)).toBe(true);
    expect(shouldReconnect({ ...base, stopped: true })).toBe(false);
    // A network error while reconnecting: try again; an error page: stop.
    expect(shouldReconnect({ ...base, stream: false, responded: false })).toBe(true);
    expect(shouldReconnect({ ...base, stream: false, responded: true })).toBe(false);
    expect(shouldReconnect({ ...base, wasStream: false, stream: false, responded: false })).toBe(false);
    expect(reconnectDelay(undefined, 0)).toBe(SSE_DEFAULT_RETRY);
    expect(reconnectDelay(1000, 2)).toBe(4000);
    expect(reconnectDelay(5000, 10)).toBe(SSE_MAX_DELAY);
    expect(reconnectDelay(0, 3)).toBe(0);
    const item = { info: { name: "s" }, http: { method: "GET", url: "u", headers: [{ name: "last-event-id", value: "old" }, { name: "Accept", value: "text/event-stream" }] } };
    expect(withLastEventId(item, "42")).toEqual({
      info: { name: "s" },
      http: { method: "GET", url: "u", headers: [{ name: "Accept", value: "text/event-stream" }, { name: "Last-Event-ID", value: "42" }] },
    });
    expect(withLastEventId(item, "")).toBe(item);
    expect((withLastEventId({ graphql: { url: "u" } }, "7").graphql as { headers: unknown[] }).headers).toEqual([{ name: "Last-Event-ID", value: "7" }]);
  });
});

describe("stream flow control", () => {
  it("unpacks batches and acknowledges once bound", () => {
    const got: unknown[] = [];
    const skipped: number[] = [];
    const seq = unpackBatch({ type: "batch", seq: 9, events: [{ type: "message", n: 1 }, { type: "skipped", count: 4 }, { type: "closed" }] }, (e) => got.push(e), (n) => skipped.push(n));
    expect(seq).toBe(9);
    expect(got).toEqual([{ type: "message", n: 1 }, { type: "closed" }]);
    expect(skipped).toEqual([4]);
    // A single event (older backends) passes through without a seq.
    expect(unpackBatch({ type: "ping" }, (e) => got.push(e))).toBeUndefined();

    const acks: [string, number][] = [];
    const queue: (() => void)[] = [];
    const acker = createAcker((id, n) => acks.push([id, n]), (fn) => queue.push(fn));
    acker.saw(3);
    acker.saw(5);
    expect(queue).toHaveLength(1);
    queue.shift()!();
    expect(acks).toEqual([]);
    acker.bind("s1");
    expect(acks).toEqual([["s1", 5]]);
    acker.saw(4);
    queue.shift()!();
    expect(acks).toEqual([["s1", 5]]);
    acker.saw(8);
    queue.shift()!();
    expect(acks).toEqual([
      ["s1", 5],
      ["s1", 8],
    ]);
  });
});

describe("pane console", () => {
  it("records a send in order with the raw exchange", () => {
    const entries = sendEntries({ request: "Create order", summary: summary(), responseBody: '{"id":7}', at: 1 });
    expect(entries.map((e) => [e.source, e.level, e.title])).toEqual([
      ["script", "log", "before"],
      ["network", "info", "POST https://api.example.com/orders → 201 Created · 49 ms"],
      ["script", "warn", "after"],
    ]);
    const detail = entries[1].detail!;
    expect(detail.split("\n").slice(0, 2)).toEqual(["POST https://api.example.com/orders HTTP/1.1", "content-type: application/json"]);
    expect(detail).toContain('{"a":1}');
    expect(detail).toContain("HTTP/1.1 201 Created");
    expect(detail).toContain('{"id":7}');
    expect(detail).toContain("direct · 10.0.0.5:443 · DNS 1 ms");
    // Redirect hops: each exchange, the request body only on the first, the response body on the last.
    const hops = sendEntries({ request: "r", summary: summary({ timeline: [exchange({ status: 302, statusText: "Found" }), exchange({ status: 404, statusText: "Not Found" })] }), responseBody: "gone" });
    const net = hops.filter((e) => e.source === "network");
    expect(net.map((e) => e.level)).toEqual(["info", "warn"]);
    expect(net[0].detail).toContain('{"a":1}');
    expect(net[0].detail).not.toContain("gone");
    expect(net[1].detail).not.toContain('{"a":1}');
    // A request that failed before any response; script errors.
    const failed = sendEntries({ request: "r", summary: summary({ timeline: [], status: undefined, error: "connection refused\nmore", scriptErrors: ["boom"], logs: [] }) });
    expect(failed.map((e) => [e.level, e.title])).toEqual([
      ["error", "POST https://api.example.com/orders ✕ connection refused"],
      ["error", "boom"],
    ]);
    expect(failed[0].detail).toContain("content-type: application/json");
    // Event streams report the number of events instead of a body.
    expect(sendEntries({ request: "r", summary: summary({ logs: [] }), events: 12 })[0].detail).toContain("<12 server-sent events>");
  });

  it("describes request bodies", () => {
    expect(requestBodyText({ kind: "none" })).toBe("");
    expect(requestBodyText({ kind: "base64", data: "AAAA" })).toBe("<binary, 3 B>");
    expect(requestBodyText({ kind: "form", fields: [{ name: "q", value: "a b" }] })).toBe("q=a%20b");
    expect(requestBodyText({ kind: "file", filePath: "f.bin" })).toBe("<file f.bin>");
    expect(requestBodyText({ kind: "text", text: "x".repeat(5000) })).toContain("(904 more characters)");
  });

  it("caps, filters, counts and copies", () => {
    const store = createConsoleStore(3);
    const seen: number[] = [];
    const un = store.subscribe(() => seen.push(store.get().entries.length));
    const all = sendEntries({ request: "Create order", summary: summary(), at: 0 });
    store.push(all);
    store.push(sendEntries({ request: "Other", summary: summary({ logs: [{ level: "error", text: "bad", phase: "tests" }] }), at: 0 }));
    expect(store.get().entries).toHaveLength(3);
    expect(store.get().dropped).toBe(2);
    expect(seen).toEqual([3, 3]);
    const entries = store.get().entries;
    expect(filterConsole(entries, { source: "script", levels: [], query: "" }).map((e) => e.title)).toEqual(["after", "bad"]);
    expect(filterConsole(entries, { source: "", levels: ["error"], query: "" })).toHaveLength(1);
    expect(filterConsole(entries, { source: "", levels: [], query: "orders" })).toHaveLength(1);
    expect(consoleCounts(entries)).toEqual({ error: 1, warn: 1 });
    expect(consoleToText(entries.slice(1, 2))).toMatch(/^\d\d:\d\d:\d\d\.\d{3} \[info\] \(Other\) POST https/);
    expect(consoleToText(entries.slice(1, 2))).toContain("\n    content-type: application/json");
    store.clear();
    expect(store.get()).toBe(EMPTY_CONSOLE);
    un();
    expect(appendConsole(EMPTY_CONSOLE, [])).toBe(EMPTY_CONSOLE);
  });

  it("records WebSocket connections", () => {
    const info: ApiWsConnectInfo = { url: "wss://h/live", status: 101, requestHeaders: [["Upgrade", "websocket"]], responseHeaders: [["Connection", "Upgrade"]], route: "direct", connectMs: 12, subprotocol: "graphql-transport-ws" };
    const open = wsOpenEntry("Live", info, "connect");
    expect(open.title).toBe("WS wss://h/live → 101 · 12 ms");
    expect(open.detail).toContain("HTTP/1.1 101");
    expect(open.detail).toContain("Sec-WebSocket-Protocol: graphql-transport-ws");
    expect(wsFailedEntry("Live", "wss://h/live", "refused\nx").title).toBe("WS wss://h/live ✕ refused");
    expect(wsClosedEntry("Live", "wss://h/live", "1006 · Abnormal Closure", "closed", false).level).toBe("warn");
  });
});
