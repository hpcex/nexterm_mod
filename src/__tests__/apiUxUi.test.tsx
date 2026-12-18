import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ApiPaneContext, type ApiPaneContextValue } from "../components/api/context";
import { ApiSessionFields } from "../components/ApiSessionFields";
import { ExportDialog } from "../components/api/ExportDialog";
import { ViaSessionPicker } from "../components/ViaSessionPicker";
import { ImportDialog } from "../components/api/ImportDialog";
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

describe("API session storage", () => {
  it("only offers managed storage or a local folder", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(<ApiSessionFields sessionId="a" label="Orders" cfg={{}} onCfg={vi.fn()} />);
    expect(html).toContain("Nexterm 数据目录");
    expect(html).toContain("本机文件夹");
    expect(html).not.toContain("集合");
    expect(html).not.toContain("草稿");
    expect(html).not.toContain("<select");
    const local = render(<ApiSessionFields sessionId="a" label="Orders" cfg={{ folder: "" }} onCfg={vi.fn()} />);
    expect(local).toContain("浏览");
    expect(local).toContain("required");
  });

  it("offers Reqable export and keeps SSH routing details in the tooltip", async () => {
    for (const language of ["zh-CN", "en-US"]) {
      await i18n.changeLanguage(language);
      const html = render(<ExportDialog onClose={vi.fn()} />);
      expect(html).toContain("Reqable Collection APIs v3.0");
      expect(html).toContain(".reqable_collection.json");
      const picker = render(<ViaSessionPicker sessions={[]} value="saved" onChange={vi.fn()} />);
      expect(picker).not.toContain("adv-hint");
      expect(picker).toContain("localhost");
    }
  });

  it("imports into folders in the open session", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(<ImportDialog parent="users" onClose={vi.fn()} />);
    expect(html).toContain("Reqable");
    expect(html).toContain("会话根目录");
    expect(html).toContain('value="users" selected');
    expect(html).not.toContain("新集合");
    expect(html).not.toContain("Nexterm 数据目录");
  });
});

const destination = { id: "other-api", label: "Inventory", group: "Warehouse" };
describe("save request dialog", () => {
  it("saves directly into this session on first save", async () => {
    await i18n.changeLanguage("en-US");
    const html = render(<SaveRequestDialog mode="save" path="users/New Request.yml" unsaved defaultName="New Request" defaultParent="users" drafts={false} sessionName="Orders" destinations={[destination]} onDone={vi.fn()} />);
    expect(html).toContain("Save request");
    expect(html).toContain('value="New Request"');
    expect(html).not.toContain("Inventory");
    expect(html).toContain("Orders (root)");
    expect(html).toContain("Users");
    expect(html).toContain("Admin");
    // The folder the request was made in is picked.
    expect(html).toMatch(/api-save-folder active[^>]*title="users"/);
    expect(html).not.toContain("api-save-note");
  });

  it("is titled as save as", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(<SaveRequestDialog mode="saveAs" path="create.yml" unsaved={false} defaultName="Create order 副本" defaultParent="" drafts={false} sessionName="Orders" destinations={[destination]} onDone={vi.fn()} />);
    expect(html).toContain("另存为新请求");
    expect(html).toContain("当前会话（Orders）");
    expect(html).toContain("Warehouse › Inventory");
    expect(html).not.toContain("集合");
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
    expect(html).toContain("Save request… (Ctrl+S)");
    expect(html).toContain("Save as… (Ctrl+Shift+S)");
    expect(html).toContain("Send (Ctrl+Enter)");
    const ws = makeDraft("d2", "websocket", "", "Socket", []);
    const wsHtml = render(<WebSocketEditor tabId="t2" path={ws.path} kind="websocket" visible onDirty={vi.fn()} draft={ws} />);
    expect(wsHtml).toContain("Save request… (Ctrl+S)");
    expect(wsHtml).toContain("api-split horizontal");
  });

  it("stacks request and response when chosen", async () => {
    await i18n.changeLanguage("en-US");
    const draft = makeDraft("d1", "http", "", "New Request", []);
    const html = render(<HttpEditor tabId="t1" path={draft.path} kind="http" visible onDirty={vi.fn()} draft={draft} />, { layout: "vertical" });
    expect(html).toContain("api-split vertical");
  });
});
