import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { apiResources } from "../i18n.api";
import { ApiPaneContext, VarIndexContext, type ApiPaneContextValue } from "../components/api/context";
import { ApiTree } from "../components/api/ApiTree";
import { ResponseView } from "../components/api/ResponseView";
import { TimelineView } from "../components/api/TimelineView";
import { PerfView } from "../components/api/PerfView";
import { AuthEditor } from "../components/api/AuthEditor";
import { BodyEditor } from "../components/api/BodyEditor";
import { KvTable } from "../components/api/KvTable";
import { VarInput } from "../components/api/VarInput";
import { editorFor } from "../components/api/editors";
import type { ApiExchange, ApiSendResult, ApiSnapshot } from "../types/api";
import { buildVarIndex } from "../utils/apiVars";
import { AUTH_KINDS, authFields, OAUTH2_FLOWS } from "../utils/apiAuth";
import { BODY_MODES } from "../utils/apiBody";
import { SNIPPET_KINDS } from "../components/api/exportAdapter";
import { VALUE_TYPES } from "../utils/apiDoc";

const snapshot: ApiSnapshot = {
  root: "D:\\api",
  name: "Orders",
  readOnly: false,
  settings: { protectedEnvironments: ["prod"] },
  environments: [{ name: "prod", path: "environments/prod.yml" }],
  tree: {
    kind: "folder",
    path: "",
    name: "Orders",
    children: [
      { kind: "folder", path: "users", name: "Users", children: [] },
      { kind: "http", path: "create.yml", name: "Create order", method: "POST", tags: ["smoke"] },
      { kind: "app", path: "app.yml", name: "Some app" },
      { kind: "unknown", path: "broken.yml", name: "broken", error: "bad yaml" },
    ],
  },
};

function ctx(): ApiPaneContextValue {
  return {
    paneId: "p1",
    root: "D:\\api",
    collectionKey: "path:d:\\api",
    managed: false,
    snapshot,
    settings: snapshot.settings,
    environment: "prod",
    readOnly: false,
    diskVersion: 0,
    toast: vi.fn(),
    ask: vi.fn(),
    refresh: vi.fn(async () => undefined),
    openTab: vi.fn(),
    routeLabel: "直连",
    showCode: vi.fn(),
    updateDraft: vi.fn(),
    layout: "vertical",
    trusted: true,
    openInBrowser: vi.fn(),
    showImport: vi.fn(),
    showExport: vi.fn(),
    copyCommand: vi.fn(),
    runInTerminal: vi.fn(),
    runInTerminalLabel: "Run in terminal",
    saveForwardRule: vi.fn(),
    saveRequest: vi.fn(async () => false),
    newRequest: vi.fn(),
    registerTab: vi.fn(),
  };
}

const render = (el: React.ReactElement) => renderToStaticMarkup(<ApiPaneContext.Provider value={ctx()}>{el}</ApiPaneContext.Provider>);

const exchange: ApiExchange = {
  method: "GET",
  url: "https://api.example.com/orders",
  httpVersion: "HTTP/2",
  requestHeaders: [["accept", "*/*"]],
  requestBodySize: 0,
  status: 200,
  statusText: "OK",
  responseHeaders: [["content-type", "application/json"]],
  remoteAddr: "10.0.0.5:443",
  route: "经 prod-bastion",
  tls: { alpn: "h2", insecure: false, certificate: { subject: "CN=api", issuer: "CN=CA", notBefore: "2026-01-01", notAfter: "2027-01-01", serial: "01", dnsNames: ["api.example.com"], sha256: "ab:cd" } },
  reusedConnection: false,
  timings: { dnsMs: 3, connectMs: 10, tlsMs: 20, sendMs: 1, waitMs: 50, downloadMs: 4, totalMs: 88 },
};

describe("api pane parts", () => {
  it("keeps Chinese and English strings in step", () => {
    const keys = (o: unknown, prefix = ""): string[] =>
      typeof o === "object" && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix];
    expect(keys(apiResources["en-US"]).sort()).toEqual(keys(apiResources["zh-CN"]).sort());
  });

  it("has a string for every dynamic key", () => {
    const missing: string[] = [];
    const need = (key: string) => {
      for (const lng of ["zh-CN", "en-US"]) if (!i18n.exists(key, { lng })) missing.push(`${lng}:${key}`);
    };
    const samples: unknown[] = [...AUTH_KINDS.map((type) => ({ type })), ...OAUTH2_FLOWS.map((flow) => ({ type: "oauth2", flow, pkce: {} })), { type: "oauth1", signatureMethod: "RSA-SHA1" }];
    for (const a of samples) for (const f of authFields(a)) need(`api.auth.f.${f.key}`);
    AUTH_KINDS.forEach((k) => need(`api.auth.k.${k}`));
    OAUTH2_FLOWS.forEach((k) => need(`api.auth.opt.${k}`));
    BODY_MODES.forEach((m) => need(`api.body.mode.${m}`));
    SNIPPET_KINDS.forEach((k) => need(`api.code.kind.${k}`));
    VALUE_TYPES.forEach((k) => need(`api.vars.t.${k}`));
    ["global", "collection", "environment", "folder", "request", "runtime", "processEnv"].forEach((k) => need(`api.scope.${k}`));
    ["dns", "connect", "tls", "send", "wait", "download"].forEach((k) => need(`api.timeline.phase.${k}`));
    ["pretty", "raw", "preview", "hex"].forEach((k) => need(`api.resp.view.${k}`));
    ["overview", "headers", "auth", "vars", "scripts", "certs", "tls", "docs"].forEach((k) => need(`api.collection.s.${k}`));
    ["failed", "folder_missing", "bru_format", "not_collection"].forEach((k) => need(`api.open.${k}`));
    expect(missing).toEqual([]);
  });

  it("renders the tree with methods, tags and unsupported items", () => {
    const html = render(<ApiTree activePath="create.yml" onPathChanged={vi.fn()} onDeleted={vi.fn()} />);
    expect(html).toContain("Create order");
    expect(html).toContain("api-m-post");
    expect(html).toContain("smoke");
    expect(html).toMatch(/api-tree-row active/);
    expect(html).toMatch(/unsupported/);
    expect(html).toContain("Users");
  });

  it("dispatches request kinds to editors", () => {
    expect(editorFor("http")).toBeTruthy();
    expect(editorFor("graphql")).toBeTruthy();
    expect(editorFor("grpc")).toBeTruthy();
    expect(editorFor("websocket")).toBeTruthy();
    expect(editorFor("app")).toBeNull();
  });

  it("shows a response summary with warnings, tests and console", () => {
    const result: ApiSendResult = {
      spilled: false,
      summary: {
        status: 404,
        statusText: "Not Found",
        httpVersion: "HTTP/1.1",
        headers: [["set-cookie", "sid=1; HttpOnly"]],
        timeline: [exchange],
        totalMs: 88,
        bodySize: 10,
        wireSize: 6,
        unresolved: ["token"],
        url: "https://api.example.com/orders",
        tests: [{ name: "status is 200", passed: false, error: "expected 404 to equal 200" }],
        assertions: [{ name: "res.status eq 200", passed: false }],
        logs: [{ level: "log", text: "hello", phase: "after-response" }],
        aborted: false,
      },
    };
    const html = renderToStaticMarkup(<ResponseView result={result} sending={false} onCancel={vi.fn()} />);
    expect(html).toContain("404 Not Found");
    expect(html).toContain("api-status-client");
    expect(html).toContain("token");
    expect(html).toContain(i18n.t("api.resp.tab.tests"));
    expect(html).toContain(i18n.t("api.resp.tab.console"));
    const failed = renderToStaticMarkup(
      <ResponseView result={{ spilled: false, summary: { ...result.summary, status: undefined, error: "connection refused", timeline: [] } }} sending={false} onCancel={vi.fn()} />
    );
    expect(failed).toContain("connection refused");
    expect(renderToStaticMarkup(<ResponseView result={null} sending onCancel={vi.fn()} />)).toContain("spin");
  });

  it("lists the exchanges with their headers and certificate; times and the route are on the Performance tab", () => {
    const html = renderToStaticMarkup(<TimelineView timeline={[exchange]} />);
    expect(html).toContain("https://api.example.com/orders");
    expect(html).toContain("CN=CA");
    expect(html).toContain(i18n.t("api.timeline.requestHeaders"));
    // Not repeated from the Performance tab.
    expect(html).not.toContain("api-tl-wait");
    expect(html).not.toContain("经 prod-bastion");
    expect(html).not.toContain("10.0.0.5:443");
    const perf = renderToStaticMarkup(
      <PerfView
        summary={{ status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [], timeline: [exchange], totalMs: 120, bodySize: 0, wireSize: 0, unresolved: [], url: exchange.url, aborted: false, tests: [], assertions: [], logs: [] }}
      />
    );
    expect(perf).toContain("经 prod-bastion");
    expect(perf).toContain("10.0.0.5:443");
  });

  it("renders auth forms", () => {
    const html = render(<AuthEditor auth={{ type: "oauth2", flow: "authorization_code", pkce: {} }} onChange={vi.fn()} allowInherit />);
    expect(html).toContain(i18n.t("api.auth.f.authorizationUrl"));
    expect(html).toContain(i18n.t("api.auth.f.pkceMethod"));
    const inherit = render(<AuthEditor auth="inherit" onChange={vi.fn()} allowInherit inherited={{ from: "the collection", kind: "bearer" }} />);
    expect(inherit).toContain("the collection");
    expect(render(<AuthEditor auth={undefined} onChange={vi.fn()} allowInherit={false} />)).not.toContain('value="inherit"');
  });

  it("renders form bodies and variants", () => {
    const html = render(
      <BodyEditor
        body={[
          { title: "A", body: { type: "form-urlencoded", data: [{ name: "q", value: "1" }] } },
          { title: "B", selected: true, body: { type: "multipart-form", data: [{ name: "file", type: "file", value: ["files/a.png"] }] } },
        ]}
        onChange={vi.fn()}
      />
    );
    expect(html).toContain("a.png");
    expect(html).toMatch(/api-variant active[^>]*>B/);
  });

  it("colours variables in inputs and keeps path params fixed", () => {
    const index = buildVarIndex([{ scope: "environment", vars: [{ name: "base", value: "https://x", secret: false }] }]);
    const html = renderToStaticMarkup(
      <VarIndexContext.Provider value={index}>
        <VarInput value="{{base}}/users/{{missing}}" onChange={vi.fn()} />
      </VarIndexContext.Provider>
    );
    expect(html).toContain("api-var-defined");
    expect(html).toContain("api-var-unknown");
    const table = renderToStaticMarkup(<KvTable rows={[{ name: "id", value: "1", type: "path" }]} onChange={vi.fn()} fixedNames noToggle />);
    expect(table).toContain("api-kv-fixed");
    expect(table).not.toContain("api-kv-new");
  });
});
