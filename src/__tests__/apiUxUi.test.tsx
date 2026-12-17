import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ApiPaneContext, type ApiPaneContextValue } from "../components/api/context";
import { SaveRequestDialog } from "../components/api/SaveRequestDialog";
import { HttpEditor } from "../components/api/HttpEditor";
import { WebSocketEditor } from "../components/api/WebSocketEditor";
import type { ApiSnapshot } from "../types/api";
import { makeDraft } from "../utils/apiUx";

const snapshot: ApiSnapshot = {
  root: "D:\\api",
  name: "Orders",
  readOnly: false,
  settings: {},
  environments: [],
  tree: {
    kind: "folder",
    path: "",
    name: "Orders",
    children: [
      { kind: "folder", path: "users", name: "Users", children: [{ kind: "folder", path: "users/admin", name: "Admin", children: [] }] },
      { kind: "http", path: "create.yml", name: "Create order", method: "POST" },
    ],
  },
};

const ctx = (over: Partial<ApiPaneContextValue> = {}): ApiPaneContextValue => ({
  paneId: "p1",
  root: "D:\\api",
  collectionKey: "path:d:\\api",
  managed: false,
  snapshot,
  settings: {},
  environment: "",
  readOnly: false,
  diskVersion: 0,
  toast: vi.fn(),
  ask: vi.fn(),
  refresh: vi.fn(async () => undefined),
  openTab: vi.fn(),
  routeLabel: "",
  showCode: vi.fn(),
  layout: "horizontal",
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
  updateDraft: vi.fn(),
  registerTab: vi.fn(),
  ...over,
});

const render = (el: React.ReactElement, over?: Partial<ApiPaneContextValue>) => renderToStaticMarkup(<ApiPaneContext.Provider value={ctx(over)}>{el}</ApiPaneContext.Provider>);

describe("save request dialog", () => {
  it("offers a name, this collection's folders and other collections", async () => {
    await i18n.changeLanguage("en-US");
    const html = render(<SaveRequestDialog mode="save" path="users/New Request.yml" unsaved defaultName="New Request" defaultParent="users" drafts={false} onDone={vi.fn()} />);
    expect(html).toContain("Save request");
    expect(html).toContain('value="New Request"');
    expect(html).toContain("This collection (Orders)");
    expect(html).toContain("Orders (collection root)");
    expect(html).toContain("Users");
    expect(html).toContain("Admin");
    // The folder the request was made in is picked.
    expect(html).toMatch(/api-save-folder active[^>]*title="users"/);
    expect(html).toContain("only kept on this computer");
  });

  it("is titled as save as", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(<SaveRequestDialog mode="saveAs" path="create.yml" unsaved={false} defaultName="Create order 副本" defaultParent="" drafts={false} onDone={vi.fn()} />);
    expect(html).toContain("另存为新请求");
    expect(html).toContain("Create order 副本");
    expect(html).not.toContain("只保存在本机");
  });
});

describe("unsaved request editors", () => {
  it("edit a draft in memory, side by side, with save and save as", async () => {
    await i18n.changeLanguage("en-US");
    const draft = makeDraft("d1", "http", "users", "New Request", []);
    const doc = { ...draft.doc, http: { method: "POST", url: "https://x/{{id}}", auth: "inherit" } };
    const html = render(<HttpEditor tabId="t1" path={draft.path} kind="http" visible onDirty={vi.fn()} draft={{ ...draft, doc }} onDraftChange={vi.fn()} />);
    expect(html).toContain("https://x/");
    expect(html).toContain("api-split horizontal");
    expect(html).toContain("Save to collection… (Ctrl+S)");
    expect(html).toContain("Save as… (Ctrl+Shift+S)");
    expect(html).toContain("Send (Ctrl+Enter)");
    const ws = makeDraft("d2", "websocket", "", "Socket", []);
    const wsHtml = render(<WebSocketEditor tabId="t2" path={ws.path} kind="websocket" visible onDirty={vi.fn()} draft={ws} />);
    expect(wsHtml).toContain("Save to collection… (Ctrl+S)");
    expect(wsHtml).toContain("api-split horizontal");
  });

  it("stacks request and response when chosen", async () => {
    await i18n.changeLanguage("en-US");
    const draft = makeDraft("d1", "http", "", "New Request", []);
    const html = render(<HttpEditor tabId="t1" path={draft.path} kind="http" visible onDirty={vi.fn()} draft={draft} />, { layout: "vertical" });
    expect(html).toContain("api-split vertical");
  });
});
