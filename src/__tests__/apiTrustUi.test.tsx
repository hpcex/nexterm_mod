import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { TrustBanner } from "../components/api/TrustPanel";
import { TimelineView } from "../components/api/TimelineView";
import { AuthEditor } from "../components/api/AuthEditor";
import type { ApiExchange, ApiTrustState } from "../types/api";

describe("collection trust UI", () => {
  const state = (over: Partial<ApiTrustState>): ApiTrustState => ({
    trusted: false,
    managed: false,
    hasScripts: false,
    needsTrust: true,
    features: { scripts: false, proxy: "p.corp:3128", insecureTls: true, caCertificate: false, clientCertificates: false, windowsLogon: false, systemEnv: ["HOME"] },
    ...over,
  });

  it("says what trusting turns on", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(<TrustBanner trust={state({})} onTrust={vi.fn()} />);
    expect(html).toContain("Default proxy p.corp:3128");
    expect(html).toContain("Ignore certificate errors");
    expect(html).toContain("environment variables HOME");
    expect(html).toContain("Trust this request folder");
    expect(renderToStaticMarkup(<TrustBanner trust={state({ trusted: true })} onTrust={vi.fn()} />)).toBe("");
    expect(renderToStaticMarkup(<TrustBanner trust={state({ managed: true })} onTrust={vi.fn()} />)).toBe("");
    expect(renderToStaticMarkup(<TrustBanner trust={state({ needsTrust: false })} onTrust={vi.fn()} />)).toBe("");
  });

  it("shows TLS settings an untrusted collection left out", async () => {
    await i18n.changeLanguage("en-US");
    const ex: ApiExchange = {
      method: "GET",
      url: "https://x/",
      httpVersion: "HTTP/1.1",
      requestHeaders: [],
      requestBodySize: 0,
      status: 200,
      statusText: "OK",
      responseHeaders: [],
      route: "direct",
      tls: { insecure: false, ignored: ["insecureTls", "clientCertificates"] },
      reusedConnection: false,
      timings: { sendMs: 0, waitMs: 0, downloadMs: 0, totalMs: 1 },
    };
    const html = renderToStaticMarkup(<TimelineView timeline={[ex]} />);
    expect(html).toContain("These settings are disabled until you trust this folder — Ignore certificate errors, Client certificates");
  });

  it("offers the Windows logon for NTLM", async () => {
    await i18n.changeLanguage("en-US");
    const logon = renderToStaticMarkup(<AuthEditor auth={{ type: "ntlm", username: "", password: "" }} onChange={vi.fn()} allowInherit />);
    expect(logon).toContain("Use the current Windows logon (SSPI)");
    expect(logon).toMatch(/type="checkbox" checked=""/);
    expect(logon).not.toContain("Domain");
    const account = renderToStaticMarkup(<AuthEditor auth={{ type: "ntlm", username: "bob", password: "pw" }} onChange={vi.fn()} allowInherit />);
    expect(account).toContain("Use the current Windows logon (SSPI)");
    expect(account).not.toMatch(/type="checkbox" checked=""/);
  });
});
