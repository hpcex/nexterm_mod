import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { apiPerfResources } from "../i18n.apiPerf";
import type { ApiExchange, ApiRunSummary } from "../types/api";
import { HeadersView } from "../components/api/HeadersView";
import { PerfView, PerfWaterfallView } from "../components/api/PerfView";
import { ResponseView } from "../components/api/ResponseView";
import {
  connectWaterfall,
  defaultScope,
  formatClock,
  formatPerfMs,
  headerRows,
  headersJson,
  headersText,
  isEncoded,
  isTunnel,
  mainHops,
  nextSort,
  pairsOf,
  perfTraffic,
  perfWaterfall,
  protocolText,
  validScope,
} from "../utils/apiPerf";
import { connectRows } from "../utils/apiGrpc";

const exchange = (over: Partial<ApiExchange> = {}): ApiExchange => ({
  method: "GET",
  url: "https://api.example.com/items",
  httpVersion: "HTTP/1.1",
  requestHeaders: [["Host", "api.example.com"]],
  requestBodySize: 0,
  status: 200,
  statusText: "OK",
  responseHeaders: [["content-type", "application/json"]],
  remoteAddr: "10.0.0.5:443",
  route: '{"kind":"direct"}',
  reusedConnection: false,
  timings: { dnsMs: 3, connectMs: 22, tlsMs: 54, sendMs: 1, waitMs: 33, downloadMs: 0, totalMs: 120 },
  startedAt: 1_800_000_000_000,
  startMs: 0.2,
  requestHeaderBytes: 164,
  responseHeaderBytes: 247,
  responseBodyBytes: 651,
  sentBytes: 192,
  receivedBytes: 898,
  ...over,
});

const summary = (over: Partial<ApiRunSummary> = {}): ApiRunSummary => ({
  requestId: "0123456789abcdef0123456789abcdef",
  startedAt: 1_800_000_000_000,
  status: 200,
  statusText: "OK",
  httpVersion: "HTTP/1.1",
  headers: [["content-type", "application/json"]],
  timeline: [exchange()],
  totalMs: 137.53,
  bodySize: 651,
  wireSize: 651,
  unresolved: [],
  url: "https://api.example.com/items",
  aborted: false,
  tests: [],
  assertions: [],
  logs: [],
  ...over,
});

describe("performance strings", () => {
  it("keeps Chinese and English in step", () => {
    const keys = (o: unknown, prefix = ""): string[] => (typeof o === "object" && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix]);
    expect(keys(apiPerfResources["en-US"]).sort()).toEqual(keys(apiPerfResources["zh-CN"]).sort());
    for (const lng of ["zh-CN", "en-US"]) {
      for (const p of ["dns", "connect", "connectTunnel", "tls", "handshake", "upgrade", "h2", "send", "wait", "download", "other"]) {
        expect(i18n.exists(`apiPerf.phase.${p}`, { lng })).toBe(true);
        expect(i18n.exists(`apiPerf.phaseHint.${p}`, { lng })).toBe(true);
      }
      expect(i18n.exists("apiHeaders.copyJson", { lng })).toBe(true);
      // Merged next to the timeline's existing strings.
      expect(i18n.exists("api.timeline.followed.redirect", { lng })).toBe(true);
    }
  });
});

describe("waterfall", () => {
  it("lays one hop out one phase after another and leaves the rest as other", () => {
    const wf = perfWaterfall([exchange()], "all", 137.53);
    expect(wf.totalMs).toBe(137.53);
    const bars = wf.groups[0].bars;
    expect(bars.map((b) => b.phase)).toEqual(["dns", "connect", "tls", "send", "wait", "download"]);
    expect(bars.map((b) => b.ms)).toEqual([3, 22, 54, 1, 33, 0]);
    // Each starts where the one before ended (the hop began 0.2 ms in).
    expect(bars[1].left).toBeCloseTo(((0.2 + 3) / 137.53) * 100, 6);
    expect(bars[2].left).toBeCloseTo(((0.2 + 25) / 137.53) * 100, 6);
    expect(bars[2].width).toBeCloseTo((54 / 137.53) * 100, 6);
    expect(wf.other?.ms).toBeCloseTo(24.53, 6);
    expect(wf.other!.left + wf.other!.width).toBeCloseTo(100, 6);
    // A hop on its own: its own total.
    expect(perfWaterfall([exchange()], 0, 999).totalMs).toBe(120);
  });

  it("says reused instead of drawing empty connection phases", () => {
    const ex = exchange({ reusedConnection: true, timings: { sendMs: 1, waitMs: 10, downloadMs: 2, totalMs: 14 } });
    const g = perfWaterfall([ex], 0, 14).groups[0];
    expect(g.reused).toBe(true);
    expect(g.bars.map((b) => b.phase)).toEqual(["send", "wait", "download"]);
    expect(perfWaterfall([ex], 0, 14).other?.ms).toBeCloseTo(1, 6);
  });

  it("marks a tunnel: connected without resolving the name here", () => {
    const tunnel = exchange({ timings: { connectMs: 80, tlsMs: 40, sendMs: 1, waitMs: 20, downloadMs: 1, totalMs: 145 } });
    expect(isTunnel(tunnel)).toBe(true);
    expect(isTunnel(exchange())).toBe(false);
    expect(perfWaterfall([tunnel], 0, 145).groups[0]).toMatchObject({ tunnel: true });
    expect(perfWaterfall([tunnel], 0, 145).groups[0].bars[0].phase).toBe("connect");
  });

  it("puts every hop where it began on the request's clock", () => {
    const first = exchange({ status: 302, followedBy: "redirect", startMs: 0, timings: { dnsMs: 2, connectMs: 3, sendMs: 1, waitMs: 4, downloadMs: 0, totalMs: 10 } });
    const second = exchange({ reusedConnection: true, startMs: 12, timings: { sendMs: 1, waitMs: 6, downloadMs: 1, totalMs: 8 } });
    const wf = perfWaterfall([first, second], "all", 20);
    expect(wf.groups.map((g) => g.hop)).toEqual([0, 1]);
    expect(wf.groups[1].bars[0].left).toBeCloseTo(60, 6);
    expect(wf.other?.ms).toBeCloseTo(20 - 18, 6);
    // Older history entries have no start: one after another.
    const old = [{ ...first, startMs: undefined }, { ...second, startMs: undefined }];
    expect(perfWaterfall(old, "all", 20).groups[1].bars[0].left).toBeCloseTo(50, 6);
    // Phases longer than the stated total widen the axis.
    expect(perfWaterfall([first], "all", 5).totalMs).toBe(10);
  });

  it("keeps token requests out of the request's round trips", () => {
    const token = exchange({ tokenRequest: true, url: "https://auth/token", startMs: 0 });
    const tl = [token, exchange({ status: 302, followedBy: "redirect" }), exchange()];
    expect(mainHops(tl)).toEqual([1, 2]);
    expect(defaultScope(tl)).toBe(2);
    expect(defaultScope([token, exchange()])).toBe("all");
    expect(perfWaterfall(tl, "all", 300).groups.map((g) => g.hop)).toEqual([1, 2]);
    expect(validScope(tl, 0)).toBe(0);
    expect(validScope(tl, 7)).toBe(2);
    expect(validScope(tl, "all")).toBe("all");
    expect(validScope([token], "all")).toBe("all");
    expect(validScope([exchange()], null)).toBe("all");
  });

  it("lays out a WebSocket / gRPC connection", () => {
    const wf = connectWaterfall({ dnsMs: 2, connectMs: 10, tlsMs: 20, handshakeMs: 8 }, 41);
    expect(wf.groups[0].bars.map((b) => [b.phase, b.ms])).toEqual([
      ["dns", 2],
      ["connect", 10],
      ["tls", 20],
      ["handshake", 8],
    ]);
    expect(wf.other?.ms).toBeCloseTo(1, 6);
    expect(connectWaterfall({ connectMs: 5 }).other).toBeNull();
    expect(connectWaterfall({ connectMs: 5 }).groups[0].tunnel).toBe(true);
    expect(connectRows({ timing: { connectMs: 3, handshakeMs: 1 } }).handshakeMs).toBe(1);
  });
});

describe("traffic", () => {
  it("splits upload and download into heads and bodies", () => {
    const tr = perfTraffic(summary({ timeline: [exchange({ requestBodySize: 28 })] }), "all");
    expect(tr.upload).toEqual({ total: 192, header: 164, body: 28 });
    // Not compressed: no compressed size.
    expect(tr.download).toEqual({ total: 898, header: 247, bodyCompressed: undefined, bodyDecoded: 651 });
    expect(tr.total).toBe(1090);
  });

  it("knows compressed and decompressed bodies, and HTTP/2 heads it could not measure", () => {
    const ex = exchange({ httpVersion: "HTTP/2", responseHeaderBytes: undefined, responseHeaders: [["content-encoding", "gzip"]], responseBodyBytes: 300 });
    const tr = perfTraffic(summary({ timeline: [ex], bodySize: 1600, wireSize: 300 }), 0);
    expect(tr.download).toEqual({ total: 898, header: undefined, bodyCompressed: 300, bodyDecoded: 1600 });
    expect(isEncoded([["Content-Encoding", "identity"]])).toBe(false);
    expect(isEncoded([["Content-Encoding", "br"]])).toBe(true);
  });

  it("sums the round trips and says N/A for what older entries lack", () => {
    const first = exchange({ status: 302, followedBy: "redirect", responseBodyBytes: 0, sentBytes: 100, receivedBytes: 120 });
    const tr = perfTraffic(summary({ timeline: [first, exchange()] }), "all");
    expect(tr.upload.total).toBe(292);
    expect(tr.download.bodyDecoded).toBe(651);
    const old = exchange({ sentBytes: undefined, receivedBytes: undefined, requestHeaderBytes: undefined, responseHeaderBytes: undefined, responseBodyBytes: undefined });
    const tr2 = perfTraffic(summary({ timeline: [old], bodySize: 10, wireSize: 10 }), "all");
    expect(tr2).toEqual({ upload: { total: undefined, header: undefined, body: 0 }, download: { total: undefined, header: undefined, bodyCompressed: undefined, bodyDecoded: 10 }, total: undefined });
    // A redirect's body that came compressed was never decoded.
    const gz = exchange({ responseHeaders: [["content-encoding", "gzip"]], responseBodyBytes: 20 });
    expect(perfTraffic(summary({ timeline: [gz, exchange()] }), 0).download.bodyDecoded).toBeUndefined();
  });
});

describe("formatting", () => {
  it("formats durations, clock times and protocols", () => {
    expect(formatPerfMs(3)).toBe("3 ms");
    expect(formatPerfMs(22.4)).toBe("22.4 ms");
    expect(formatPerfMs(137.534)).toBe("137.53 ms");
    expect(formatPerfMs(0)).toBe("0 ms");
    expect(formatPerfMs(1240)).toBe("1.24 s");
    expect(formatPerfMs(2000)).toBe("2 s");
    expect(formatPerfMs(undefined)).toBe("");
    expect(formatClock(new Date(2026, 11, 17, 16, 25, 12, 45).getTime())).toBe("2026-12-17 16:25:12.045");
    expect(formatClock(undefined)).toBe("");
    expect(protocolText({ httpVersion: "HTTP/2", tls: { alpn: "h2", insecure: false } })).toBe("HTTP/2 · TLS (ALPN h2)");
    expect(protocolText({ httpVersion: "HTTP/1.1" })).toBe("HTTP/1.1");
  });
});

describe("headers", () => {
  const headers: [string, string][] = [
    ["Set-Cookie", "b=2"],
    ["content-type", "text/html"],
    ["set-cookie", "a=1"],
    ["X-Id", "7"],
  ];

  it("sorts by name or value, then back to the original order", () => {
    let sort = nextSort({ key: "original", desc: false }, "name");
    expect(sort).toEqual({ key: "name", desc: false });
    expect(headerRows(headers, sort).map((r) => r.index)).toEqual([1, 0, 2, 3]);
    sort = nextSort(sort, "name");
    expect(headerRows(headers, sort).map((r) => r.index)).toEqual([3, 0, 2, 1]);
    sort = nextSort(sort, "name");
    expect(sort.key).toBe("original");
    expect(headerRows(headers, sort).map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(headerRows(headers, nextSort(sort, "value")).map((r) => r.value)).toEqual(["7", "a=1", "b=2", "text/html"]);
    expect(nextSort({ key: "name", desc: true }, "value")).toEqual({ key: "value", desc: false });
  });

  it("filters by name or value, any case", () => {
    expect(headerRows(headers, { key: "original", desc: false }, "COOKIE").map((r) => r.index)).toEqual([0, 2]);
    expect(headerRows(headers, { key: "original", desc: false }, "html").map((r) => r.name)).toEqual(["content-type"]);
  });

  it("copies as text lines and as JSON with repeated names as arrays", () => {
    const rows = headers.map(([name, value]) => ({ name, value }));
    expect(headersText(rows)).toBe("Set-Cookie: b=2\ncontent-type: text/html\nset-cookie: a=1\nX-Id: 7");
    expect(headersJson(rows)).toEqual({ "Set-Cookie": ["b=2", "a=1"], "content-type": "text/html", "X-Id": "7" });
    expect(headersJson([...rows, { name: "SET-COOKIE", value: "c=3" }])["Set-Cookie"]).toEqual(["b=2", "a=1", "c=3"]);
    expect(pairsOf([{ name: "A", value: "1" }])).toEqual([["A", "1"]]);
  });

  it("renders a table with sortable columns, or nothing to show", () => {
    void i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(<HeadersView headers={headers} />);
    expect(html).toContain("api-hdr-grid");
    expect(html).toContain("按名称或值过滤");
    expect(html).toContain("复制全部");
    expect(html).toContain("Set-Cookie");
    const compact = renderToStaticMarkup(<HeadersView headers={headers} compact />);
    expect(compact).not.toContain("api-hdr-filter");
    expect(renderToStaticMarkup(<HeadersView headers={[]} emptyHint="none here" />)).toContain("none here");
  });
});

describe("performance view", () => {
  it("shows the id, time, waterfall and traffic", () => {
    void i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(<PerfView summary={summary({ timeline: [exchange({ requestBodySize: 28 })] })} />);
    for (const s of ["请求 ID", "0123456789abcdef0123456789abcdef", "HTTP/1.1", "137.53 ms", "DNS 解析", "Socket 连接", "SSL/TLS 握手", "数据上传", "等待响应", "数据下载", "其他", "24.53 ms", "上传", "192 B", "164 B", "28 B", "898 B", "N/A", "651 B", "直连"]) {
      expect(html).toContain(s);
    }
    expect(html).toContain(formatClock(1_800_000_000_000));
    // One round trip: no picker.
    expect(html).not.toContain("api-perf-hops");
  });

  it("offers the round trips and notes a reused connection", () => {
    void i18n.changeLanguage("en-US");
    const tl = [exchange({ status: 302, followedBy: "redirect" }), exchange({ reusedConnection: true, timings: { sendMs: 1, waitMs: 5, downloadMs: 1, totalMs: 8 } })];
    const html = renderToStaticMarkup(<PerfView summary={summary({ timeline: tl, requestId: undefined })} requestId="hist1" />);
    expect(html).toContain("All (2)");
    expect(html).toContain("#2");
    expect(html).toContain("Reused connection: no DNS lookup");
    expect(html).toContain("hist1");
    expect(html).toContain("This round trip");
    expect(renderToStaticMarkup(<PerfView summary={summary({ timeline: [] })} />)).toContain("No response");
    const tunnel = renderToStaticMarkup(<PerfWaterfallView wf={connectWaterfall({ connectMs: 5, handshakeMs: 2 })} totalLabel="Total" handshake="upgrade" />);
    expect(tunnel).toContain("HTTP upgrade");
    void i18n.changeLanguage("zh-CN");
  });

  it("is a tab of the response, with time and size pills that open it", () => {
    void i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(<ResponseView result={{ summary: summary(), spilled: false }} sending={false} onCancel={() => undefined} body={new Uint8Array(0)} />);
    expect(html).toContain(">性能<");
    expect(html).toContain("api-pill-time");
    expect(html).toContain("点击查看性能");
    // No timeline (a request that failed before sending): no tab, plain pills.
    const none = renderToStaticMarkup(<ResponseView result={{ summary: summary({ timeline: [] }), spilled: false }} sending={false} onCancel={() => undefined} body={new Uint8Array(0)} />);
    expect(none).not.toContain(">性能<");
    expect(none).not.toContain("点击查看性能");
  });
});
