import { describe, expect, it } from "vitest";
import { apiUxResources } from "../i18n.apiUx";
import { actionForCombo, requestTabShortcut, resolveKeymap } from "../utils/actions";
import type { ApiTreeNode } from "../types/api";
import {
  activeAfterClose,
  ClosedRequests,
  clampSplit,
  cleanRequestSettings,
  draftChanged,
  draftsOf,
  effectiveLayout,
  layoutPref,
  makeDraft,
  MAX_DRAFT_BYTES,
  MAX_DRAFTS_PER_COLLECTION,
  newRequestDoc,
  parseSplits,
  parseUnsavedStore,
  putDraft,
  removeDraft,
  requestDisplayName,
  requestIdsToClose,
  requestSettingsArg,
  restoreTabs,
  rootKey,
  sanitizeFileName,
  shortcutOf,
  SIDE_BY_SIDE_MIN,
  virtualRequestPath,
  withDraftProxy,
  withDraftTls,
  type UnsavedStore,
} from "../utils/apiUx";

const keys = (o: unknown, prefix = ""): string[] => (typeof o === "object" && o ? Object.entries(o).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix]);

describe("unsaved requests", () => {
  it("starts from the backend's skeleton of each kind", () => {
    expect(newRequestDoc("http", "New Request")).toEqual({
      info: { name: "New Request", type: "http", seq: 1 },
      http: { method: "GET", url: "", auth: "inherit" },
      settings: { encodeUrl: true, timeout: 0, followRedirects: true, maxRedirects: 5, forwardAuthorizationHeader: true },
    });
    expect(newRequestDoc("graphql", "q").graphql).toEqual({ method: "POST", url: "", auth: "inherit" });
    expect(newRequestDoc("grpc", "g")).toEqual({ info: { name: "g", type: "grpc", seq: 1 }, grpc: { url: "", method: "", methodType: "unary", auth: "inherit" } });
    expect(newRequestDoc("websocket", "w").settings).toEqual({ timeout: 0, keepAliveInterval: 0 });
  });

  it("names files like Bruno and finds a path that is free", () => {
    expect(sanitizeFileName("Who am I?")).toBe("Who am I-");
    expect(sanitizeFileName("  -lead. ")).toBe("lead");
    expect(sanitizeFileName("a/b\\c:d")).toBe("a-b-c-d");
    expect(sanitizeFileName("")).toBe("untitled");
    expect(sanitizeFileName("con")).toBe("con_");
    expect(sanitizeFileName("LPT1")).toBe("LPT1_");
    expect(virtualRequestPath("", "New Request", [])).toBe("New Request.yml");
    expect(virtualRequestPath("users/", "New Request", ["users/new request.yml"])).toBe("users/New Request (2).yml");
    expect(virtualRequestPath("users", "New Request", ["users/New Request.yml", "users/New Request (2).yml"])).toBe("users/New Request (3).yml");
  });

  it("tells changed drafts", () => {
    const d = makeDraft("d1", "http", "users", "New Request", ["users/New Request.yml"], undefined, 5);
    expect(d).toMatchObject({ id: "d1", kind: "http", parent: "users", name: "New Request", path: "users/New Request (2).yml", updatedAt: 5 });
    expect(draftChanged(d)).toBe(false);
    expect(draftChanged({ ...d, doc: { ...d.doc, http: { method: "POST", url: "", auth: "inherit" } } })).toBe(true);
    const handed = makeDraft("d2", "websocket", "", "ws", [], { info: { name: "ws" }, websocket: { url: "wss://x" } });
    expect(draftChanged(handed)).toBe(true);
  });

  it("keeps drafts per collection root, within limits", () => {
    const a = makeDraft("a", "http", "", "A", [], undefined, 2);
    const b = makeDraft("b", "grpc", "f", "B", [], undefined, 1);
    let store: UnsavedStore = {};
    store = putDraft(store, "D:\\Api\\", a).store;
    store = putDraft(store, "d:/api", b).store;
    expect(Object.keys(store)).toEqual([rootKey("D:\\api")]);
    expect(draftsOf(store, "D:\\API").map((d) => d.id)).toEqual(["b", "a"]);
    expect(draftsOf(store, "E:\\other")).toEqual([]);
    // Round trip through local storage text; broken entries are dropped.
    const text = JSON.stringify({ ...store, x: { bad: { id: "bad", path: 1 } }, y: 3 });
    expect(parseUnsavedStore(text)).toEqual(store);
    expect(parseUnsavedStore("not json")).toEqual({});
    expect(parseUnsavedStore(null)).toEqual({});
    // Too large: not kept, the store stays as it was.
    const big = { ...a, id: "big", doc: { ...a.doc, docs: "x".repeat(MAX_DRAFT_BYTES) } };
    const r = putDraft(store, "D:\\api", big);
    expect(r.kept).toBe(false);
    expect(r.store).toBe(store);
    // Too many drafts: new ones are not kept, existing ones still update.
    let many: UnsavedStore = {};
    for (let i = 0; i < MAX_DRAFTS_PER_COLLECTION; i++) many = putDraft(many, "r", makeDraft(`d${i}`, "http", "", `n${i}`, [])).store;
    expect(putDraft(many, "r", makeDraft("one-more", "http", "", "x", [])).kept).toBe(false);
    expect(putDraft(many, "r", { ...makeDraft("d0", "http", "", "n0", []), name: "renamed" }).kept).toBe(true);
    // Removing the last draft of a collection removes its entry.
    store = removeDraft(removeDraft(store, "D:\\api", "a"), "D:\\api", "b");
    expect(store).toEqual({});
    expect(removeDraft(store, "D:\\api", "gone")).toBe(store);
  });

  it("keeps a draft's own proxy and certificate check with it", () => {
    const d = makeDraft("d1", "http", "", "New Request", [], undefined, 1);
    expect(d.settings).toBeUndefined();
    const custom = { mode: "custom" as const, config: { protocol: "socks5", hostname: "p.corp", port: 1080, auth: { username: "u", password: "{{pw}}" } } };
    const withProxy = withDraftTls(withDraftProxy(d, custom), true);
    expect(withProxy.settings).toEqual({ proxy: custom, insecureTls: true });
    // Only its settings count as a change too: closing the tab asks.
    expect(draftChanged(withProxy)).toBe(true);
    // Back to inherit: nothing of its own is left.
    expect(withDraftTls(withDraftProxy(withProxy, null), undefined).settings).toBeUndefined();
    expect(withDraftProxy(d, { mode: "direct" }).settings).toEqual({ proxy: { mode: "direct" } });
    expect(withDraftTls(d, false).settings).toEqual({ insecureTls: false });

    // Round trip through local storage; broken settings are dropped, the draft stays.
    let store: UnsavedStore = putDraft({}, "D:\\api", withProxy).store;
    store = putDraft(store, "D:\\api", { ...makeDraft("d2", "grpc", "", "G", [], undefined, 2), settings: { proxy: { mode: "inherit" }, insecureTls: "yes" } as never }).store;
    const back = parseUnsavedStore(JSON.stringify(store));
    expect(draftsOf(back, "D:\\api").map((x) => [x.id, x.settings])).toEqual([
      ["d1", { proxy: custom, insecureTls: true }],
      ["d2", undefined],
    ]);
    expect(cleanRequestSettings({ proxy: { mode: "custom" } })).toEqual({ proxy: { mode: "custom", config: {} } });
    expect(cleanRequestSettings("x")).toBeUndefined();
  });

  it("sends a draft's own settings with its commands, and none for saved requests", () => {
    const d = makeDraft("d1", "http", "", "New Request", []);
    // A draft always gives its settings, even none (its virtual path must not take nexterm.json's).
    expect(requestSettingsArg(d)).toEqual({});
    expect(requestSettingsArg(withDraftProxy(d, { mode: "direct" }))).toEqual({ proxy: { mode: "direct" } });
    expect(requestSettingsArg(withDraftTls(d, true))).toEqual({ insecureTls: true });
    // A saved request: the backend reads nexterm.json by its path.
    expect(requestSettingsArg(undefined)).toBeUndefined();
    expect(requestSettingsArg(null)).toBeUndefined();
  });

  it("restores saved tabs and every kept draft", () => {
    const a = makeDraft("a", "http", "", "A", []);
    const b = makeDraft("b", "http", "", "B", []);
    const saved = [
      { kind: "request", path: "orders.yml", itemKind: "http" },
      { kind: "request", path: "A.yml", itemKind: "http", draft: "a" },
      { kind: "request", path: "gone.yml", itemKind: "http" },
      { kind: "request", path: "x.yml", itemKind: "http", draft: "lost" },
      { kind: "environments" },
      { kind: "folder", path: "users" },
    ];
    const out = restoreTabs(saved, [a, b], (p) => p === "orders.yml" || p === "users");
    expect(out).toEqual([saved[0], { kind: "draft", draft: a }, saved[4], saved[5], { kind: "draft", draft: b }]);
    expect(restoreTabs([], [b], () => true)).toEqual([{ kind: "draft", draft: b }]);
  });

  it("names requests for the console", () => {
    const tree: ApiTreeNode = { kind: "folder", path: "", name: "c", children: [{ kind: "http", path: "a.yml", name: "Get A" }] };
    expect(requestDisplayName(tree, "a.yml")).toBe("Get A");
    expect(requestDisplayName(tree, "users/New Request.yml", { info: { name: "Mine" } })).toBe("Mine");
    expect(requestDisplayName(null, "users/New Request.yml")).toBe("New Request");
  });
});

describe("pane shortcuts", () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
  it("maps Ctrl+Enter, Ctrl+S and Ctrl+Shift+S", () => {
    expect(shortcutOf(key("Enter", { ctrlKey: true }))).toBe("send");
    expect(shortcutOf(key("Enter", { metaKey: true }))).toBe("send");
    expect(shortcutOf(key("s", { ctrlKey: true }))).toBe("save");
    expect(shortcutOf(key("S", { ctrlKey: true, shiftKey: true }))).toBe("saveAs");
    expect(shortcutOf(key("Enter"))).toBeNull();
    expect(shortcutOf(key("s"))).toBeNull();
    expect(shortcutOf(key("s", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(shortcutOf(key("Enter", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(shortcutOf(key("a", { ctrlKey: true }))).toBeNull();
  });

  it("gives request shortcuts priority over the two global defaults in API panes", () => {
    const keymap = resolveKeymap(undefined);
    expect(actionForCombo(keymap, "Ctrl+Shift+W")).toBe("tab.close");
    expect(actionForCombo(keymap, "Ctrl+Shift+T")).toBe("tab.newShell");
    expect(shortcutOf(key("w", { ctrlKey: true }))).toBe("close");
    expect(shortcutOf(key("W", { ctrlKey: true }))).toBe("close");
    expect(shortcutOf(key("w", { metaKey: true }))).toBe("close");
    for (const [k, action] of [["W", "closeRequests"], ["t", "reopenRequest"]]) {
      const event = key(k, { ctrlKey: true, shiftKey: true });
      expect(requestTabShortcut(event)).toBe(action);
      expect(shortcutOf(event)).toBe(action);
      expect(shortcutOf({ ...event, altKey: true })).toBeNull();
      expect(shortcutOf({ ...event, ctrlKey: false })).toBeNull();
    }
    expect(shortcutOf({ ...key("Ц", { ctrlKey: true, shiftKey: true }), code: "KeyW" })).toBe("closeRequests");
    expect(shortcutOf(key("w", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(shortcutOf(key("w"))).toBeNull();
  });

  it("creates an HTTP request with Ctrl+T and reserves Shift for reopening", () => {
    const create = key("t", { ctrlKey: true });
    expect(requestTabShortcut(create)).toBe("newRequest");
    expect(shortcutOf(create)).toBe("newRequest");
    expect(shortcutOf({ ...create, key: "T" })).toBe("newRequest");
    expect(shortcutOf({ ...create, shiftKey: true })).toBe("reopenRequest");
    expect(shortcutOf({ ...create, altKey: true })).toBeNull();
    expect(shortcutOf(key("t"))).toBeNull();
  });
});

describe("request tab closing and reopening", () => {
  const tree: ApiTreeNode = { kind: "folder", path: "", name: "api", children: [
    { kind: "http", path: "one.yml", name: "One" },
    { kind: "websocket", path: "two.yml", name: "Two" },
  ] };

  it("closes only requests, even with tools open", () => {
    const tools = [{ id: "env", kind: "environments" }, { id: "h", kind: "history" }];
    expect(requestIdsToClose([{ id: "a", kind: "request" }, ...tools, { id: "b", kind: "request" }])).toEqual(["a", "b"]);
    expect(requestIdsToClose(tools)).toEqual([]);
    expect(requestIdsToClose([])).toEqual([]);
  });

  it("restores the newest tab first, skips stale and open files, and keeps each pane separate", () => {
    const closed = new ClosedRequests();
    closed.remember("one.yml", 0);
    closed.remember("two.yml", 1);
    closed.remember("gone.yml", 2);
    expect(new ClosedRequests().take(tree, new Set())).toBeNull();
    expect(closed.take(tree, new Set())).toMatchObject({ index: 1, node: { kind: "websocket", path: "two.yml" } });
    expect(closed.take(tree, new Set(["one.yml"]))).toBeNull();
    expect(closed.empty).toBe(true);
  });

  it("follows moves, forgets deleted paths, and only keeps the last close per file", () => {
    const closed = new ClosedRequests();
    closed.remember("old/one.yml", 0);
    closed.move("old/one.yml", "one.yml");
    closed.remember("two.yml", 1);
    closed.remember("two.yml", 2);
    expect(closed.take(tree, new Set())?.index).toBe(2);
    expect(closed.take(tree, new Set())?.node?.path).toBe("one.yml");
    closed.remember("one.yml", 1);
    closed.remove("one.yml");
    expect(closed.take(tree, new Set())).toBeNull();
  });

  it("keeps a draft distinct from a file with the same name and follows its parent", () => {
    const closed = new ClosedRequests();
    const d = makeDraft("draft", "graphql", "old", "one", [], { graphql: { url: "https://example.com" } });
    closed.remember(d.path, 1, d);
    closed.move("old", "new");
    const back = closed.take(tree, new Set([d.path]));
    expect(back?.draft).toEqual({ ...d, parent: "new" });
    expect(closed.empty).toBe(true);
  });
});

describe("request / response layout", () => {
  it("is side by side unless chosen stacked, and stacks when narrow", () => {
    expect(layoutPref(null)).toBe("horizontal");
    expect(layoutPref("horizontal")).toBe("horizontal");
    expect(layoutPref("vertical")).toBe("vertical");
    expect(effectiveLayout("horizontal", SIDE_BY_SIDE_MIN - 1)).toBe("vertical");
    expect(effectiveLayout("horizontal", SIDE_BY_SIDE_MIN)).toBe("horizontal");
    // Not measured yet (hidden tab): the preference.
    expect(effectiveLayout("horizontal", 0)).toBe("horizontal");
    expect(effectiveLayout("vertical", 2000)).toBe("vertical");
  });

  it("keeps both sides at their minimum size", () => {
    expect(clampSplit(0.5, 1000, 300, 260)).toBe(0.5);
    expect(clampSplit(0.1, 1000, 300, 260)).toBe(0.3);
    expect(clampSplit(0.95, 1000, 300, 260)).toBeCloseTo(0.74);
    // Too small for both: in proportion.
    expect(clampSplit(0.9, 400, 300, 260)).toBeCloseTo(300 / 560);
    expect(clampSplit(0.9, 0, 300, 260)).toBe(0.85);
    expect(clampSplit(Number.NaN, 1000, 300, 260)).toBe(0.5);
  });

  it("reads the kept ratios", () => {
    expect(parseSplits(null)).toEqual({ horizontal: 0.5, vertical: 0.5 });
    expect(parseSplits('{"horizontal":0.4,"vertical":2}')).toEqual({ horizontal: 0.4, vertical: 0.5 });
    expect(parseSplits("{")).toEqual({ horizontal: 0.5, vertical: 0.5 });
  });
});

describe("strings", () => {
  it("keeps Chinese and English in step", () => {
    expect(keys(apiUxResources["en-US"]).sort()).toEqual(keys(apiUxResources["zh-CN"]).sort());
  });
});

describe("closing API tabs", () => {
  const tabs = ["a", "b", "c", "d"].map((id) => ({ id }));

  it("keeps the current tab when closing other tabs", () => {
    expect(activeAfterClose(tabs, "b", new Set(["a", "c", "d"]))).toBe("b");
    expect(activeAfterClose(tabs, "d", new Set(["b"]))).toBe("d");
  });

  it("selects the next available neighbor or clears the active tab", () => {
    expect(activeAfterClose(tabs, "b", new Set(["b", "c"]))).toBe("d");
    expect(activeAfterClose(tabs, "d", new Set(["d"]))).toBe("c");
    expect(activeAfterClose(tabs, "b", new Set(["a", "b", "c", "d"]))).toBe("");
  });
});
