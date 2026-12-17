import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ApiPaneContext, type ApiPaneContextValue } from "../components/api/context";
import { RequestProxyMark, RequestProxySettings } from "../components/api/RequestProxySettings";
import { TrustBanner } from "../components/api/TrustPanel";
import { PerfView } from "../components/api/PerfView";
import type { ApiExchange, ApiNextermSettings } from "../types/api";
import { requestProxyOf } from "../utils/apiProxy";
import { makeDraft, withDraftProxy, type UnsavedDraft } from "../utils/apiUx";

const pane = (settings: ApiNextermSettings, over: Partial<ApiPaneContextValue> = {}) =>
  ({ paneId: "p1", root: "C:/c", settings, readOnly: false, trusted: true, routeLabel: "", diskVersion: 0, toast: vi.fn(), refresh: vi.fn(), updateDraft: vi.fn(), ...over }) as unknown as ApiPaneContextValue;

const render = (settings: ApiNextermSettings, path: string, over: Partial<ApiPaneContextValue> = {}, draft?: UnsavedDraft) =>
  renderToStaticMarkup(
    <ApiPaneContext.Provider value={pane(settings, over)}>
      <RequestProxySettings path={path} draft={draft} />
    </ApiPaneContext.Provider>
  );

describe("request proxy settings", () => {
  const custom: ApiNextermSettings = {
    requestProxies: { "a.yml": { mode: "custom", config: { protocol: "socks5", hostname: "p.corp", port: 1080, auth: { username: "u", password: "secret" }, bypassProxy: "localhost" } } },
  };

  it("shows a request's own proxy, in both languages", async () => {
    await i18n.changeLanguage("en-US");
    const html = render(custom, "a.yml");
    expect(html).toContain('<option value="custom" selected="">Custom</option>');
    expect(html).toContain('value="p.corp"');
    expect(html).toContain('value="1080"');
    expect(html).toContain('value="localhost"');
    // A password typed as is: hidden, with the advice to use a secret variable.
    expect(html).toContain('type="password"');
    expect(html).toContain("in clear text");
    expect(html).toContain("{{proxyPassword}}");
    expect(html).not.toContain("not trusted");
    await i18n.changeLanguage("zh-CN");
    const zh = render(custom, "a.yml", { trusted: false });
    expect(zh).toContain("自定义");
    expect(zh).toContain("集合未受信任");
  });

  it("explains inherit and no proxy", async () => {
    await i18n.changeLanguage("en-US");
    expect(render({}, "b.yml")).toContain('<option value="inherit" selected="">Inherit</option>');
    expect(render({}, "b.yml")).toContain("Currently:");
    const direct = render({ requestProxies: { "b.yml": { mode: "direct" } } }, "b.yml");
    expect(direct).toContain('<option value="direct" selected="">No proxy</option>');
    expect(direct).toContain("The collection proxy is not used");
    expect(direct).toContain("kept in the collection&#x27;s nexterm.json");
  });

  it("edits an unsaved request's own proxy, kept with its draft", async () => {
    await i18n.changeLanguage("en-US");
    const draft = makeDraft("d1", "http", "", "New Request", []);
    // nexterm.json has an entry at the same path (a saved request there): the draft's own counts.
    const taken: ApiNextermSettings = { requestProxies: { [draft.path]: { mode: "direct" } } };
    const inherit = render(taken, draft.path, {}, draft);
    expect(inherit).toContain('<option value="inherit" selected="">Inherit</option>');
    expect(inherit).toContain("Currently:");
    expect(inherit).not.toMatch(/<select[^>]*disabled=""/);
    expect(inherit).toContain("Kept with this unsaved request");
    expect(inherit).not.toContain("Save the request");
    const own = withDraftProxy(draft, custom.requestProxies!["a.yml"]);
    const html = render(taken, draft.path, { trusted: false }, own);
    expect(html).toContain('<option value="custom" selected="">Custom</option>');
    expect(html).toContain('value="p.corp"');
    // The same trust rule as saved requests.
    expect(html).toContain("not trusted");
    // Read-only collections keep it read-only.
    expect(render({}, draft.path, { readOnly: true }, own)).toMatch(/<select[^>]*disabled=""/);
    await i18n.changeLanguage("zh-CN");
    expect(render({}, draft.path, {}, draft)).toContain("随这个未保存的请求保留在本机");
  });

  it("marks requests that have a setting of their own", async () => {
    await i18n.changeLanguage("en-US");
    expect(renderToStaticMarkup(<RequestProxyMark proxy={requestProxyOf(custom.requestProxies, "a.yml")} />)).toContain("This request has its own proxy: p.corp:1080");
    expect(renderToStaticMarkup(<RequestProxyMark proxy={{ mode: "direct" }} />)).toContain("This request uses no proxy");
    expect(renderToStaticMarkup(<RequestProxyMark proxy={requestProxyOf(custom.requestProxies, "other.yml")} />)).toBe("");
    // An unsaved request's own.
    expect(renderToStaticMarkup(<RequestProxyMark proxy={withDraftProxy(makeDraft("d", "http", "", "N", []), { mode: "direct" }).settings?.proxy} />)).toContain("This request uses no proxy");
    expect(renderToStaticMarkup(<RequestProxyMark proxy={undefined} />)).toBe("");
  });

  it("names requests' own proxies among what trust turns on, and the proxy a request used", async () => {
    await i18n.changeLanguage("en-US");
    const features = { scripts: false, insecureTls: false, caCertificate: false, clientCertificates: false, windowsLogon: false, systemEnv: [], requestProxies: ["p.corp:1080"] };
    expect(renderToStaticMarkup(<TrustBanner trust={{ trusted: false, managed: false, hasScripts: false, needsTrust: true, features }} onTrust={vi.fn()} />)).toContain("Requests&#x27; own proxies p.corp:1080");
    const ex: ApiExchange = {
      method: "GET",
      url: "http://x/",
      httpVersion: "HTTP/1.1",
      requestHeaders: [],
      requestBodySize: 0,
      status: 200,
      statusText: "OK",
      responseHeaders: [],
      route: JSON.stringify({ kind: "requestProxy", type: "http", host: "p", port: 3128, over: { kind: "jump", host: "j", port: 22 } }),
      reusedConnection: false,
      timings: { sendMs: 0, waitMs: 0, downloadMs: 0, totalMs: 1 },
    };
    const summary = { status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [], timeline: [ex], totalMs: 1, bodySize: 0, wireSize: 0, unresolved: [], url: ex.url, aborted: false, tests: [], assertions: [], logs: [] };
    expect(renderToStaticMarkup(<PerfView summary={summary} />)).toContain("Via request proxy HTTP p:3128 (");
  });
});
