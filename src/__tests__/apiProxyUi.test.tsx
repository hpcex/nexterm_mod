import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ApiPaneContext, type ApiPaneContextValue } from "../components/api/context";
import { RequestProxyMark, RequestProxySettings } from "../components/api/RequestProxySettings";
import { TrustBanner } from "../components/api/TrustPanel";
import { TimelineView } from "../components/api/TimelineView";
import type { ApiExchange, ApiNextermSettings } from "../types/api";

const pane = (settings: ApiNextermSettings, over: Partial<ApiPaneContextValue> = {}) =>
  ({ paneId: "p1", root: "C:/c", settings, readOnly: false, trusted: true, routeLabel: "", diskVersion: 0, toast: vi.fn(), refresh: vi.fn(), ...over }) as unknown as ApiPaneContextValue;

const render = (settings: ApiNextermSettings, path: string, over: Partial<ApiPaneContextValue> = {}) =>
  renderToStaticMarkup(
    <ApiPaneContext.Provider value={pane(settings, over)}>
      <RequestProxySettings path={path} />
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

  it("explains inherit and no proxy, and waits for an unsaved request", async () => {
    await i18n.changeLanguage("en-US");
    expect(render({}, "b.yml")).toContain('<option value="inherit" selected="">Inherit</option>');
    expect(render({}, "b.yml")).toContain("Currently:");
    const direct = render({ requestProxies: { "b.yml": { mode: "direct" } } }, "b.yml");
    expect(direct).toContain('<option value="direct" selected="">No proxy</option>');
    expect(direct).toContain("The collection proxy is not used");
    const unsaved = render({}, "");
    expect(unsaved).toContain("Save the request to set its proxy.");
    expect(unsaved).toMatch(/<select[^>]*disabled=""/);
  });

  it("marks requests that have a setting of their own", async () => {
    await i18n.changeLanguage("en-US");
    expect(renderToStaticMarkup(<RequestProxyMark settings={custom} path="a.yml" />)).toContain("This request has its own proxy: p.corp:1080");
    expect(renderToStaticMarkup(<RequestProxyMark settings={{ requestProxies: { "b.yml": { mode: "direct" } } }} path="b.yml" />)).toContain("This request uses no proxy");
    expect(renderToStaticMarkup(<RequestProxyMark settings={custom} path="other.yml" />)).toBe("");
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
    expect(renderToStaticMarkup(<TimelineView timeline={[ex]} />)).toContain("Via request proxy HTTP p:3128 (");
  });
});
