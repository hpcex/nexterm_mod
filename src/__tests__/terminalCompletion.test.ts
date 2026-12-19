import { afterEach, describe, expect, it, vi } from "vitest";
import { backend } from "../services/backend";
import { commandHistory } from "../utils/commandHistory";
import { paneCwd } from "../utils/paneCwd";
import { installTerminalFeatures, type FeatureContext, type SuggestionState } from "../utils/terminalFeatures";
import { DEFAULT_AUTOCOMPLETE } from "../utils/settingsDefaults";

// Keep real InputTracker, shortcut handling and candidate computation. Only the
// xterm screen and unrelated visual decorations need replacements.
vi.mock("../utils/outputFold", () => ({
  OutputFolder: class { setVisible() {} markCommand() {} dispose() {} },
}));
vi.mock("../utils/screenOverlay", () => ({
  ScreenOverlay: class { update() {} dispose() {} },
}));

const pane = "completion-test";
let dispose: () => void;

function setup(prompt = "$ ") {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const element = {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    getBoundingClientRect: () => ({ width: 800, height: 500, left: 0, top: 0 }),
  };
  vi.stubGlobal("document", { activeElement: element });
  const data: ((s: string) => void)[] = [];
  const writes: (() => void)[] = [];
  let line = prompt;
  const noop = { dispose() {} };
  const buf = {
    type: "normal", cursorY: 0, baseY: 0, get cursorX() { return line.length; },
    getNullCell: () => ({}),
    getLine: (n: number) => n === 0 ? {
      length: line.length,
      translateToString: (_trim: boolean, start?: number, end?: number) => line.slice(start, end),
      getCell: (i: number) => ({ getWidth: () => 1, getChars: () => line[i] }),
    } : undefined,
  };
  const term = {
    cols: 80, rows: 25, options: {}, textarea: element, element: { querySelector: () => element },
    parser: { registerOscHandler: () => noop },
    buffer: { active: buf, onBufferChange: () => noop },
    focus: vi.fn(), onCursorMove: () => noop,
    onData: (fn: (s: string) => void) => { data.push(fn); return noop; },
    onWriteParsed: (fn: () => void) => { writes.push(fn); return noop; },
  };
  let state: SuggestionState | null = null;
  const send = vi.fn();
  const config = { ...DEFAULT_AUTOCOMPLETE };
  const ctx = {
    paneId: pane, scheme: () => "linux", sessionKey: () => "ssh://test", sessionLabel: () => "Demo",
    session: () => ({ protocol: "ssh" }), connected: () => true, sendInput: send, termOptions: () => ({}),
    settings: () => ({ autoComplete: config, onekey: { enabled: false } }), colors: () => ({ fg: "#fff", bg: "#000" }),
    quickCommands: () => [], onekeys: () => [], onSuggestions: (s: SuggestionState | null) => { state = s; },
  } as unknown as FeatureContext;
  const read = vi.spyOn(backend, "directoryCommands").mockResolvedValue(["run", "run me", "bad\rname"]);
  const add = vi.spyOn(commandHistory, "add").mockImplementation(() => {});
  paneCwd.set(pane, "/work");
  const features = installTerminalFeatures(term as never, element as never, {} as never, {} as never, ctx);
  dispose = features.dispose;
  const echo = (text: string) => {
    line += text;
    writes.forEach((fn) => fn());
  };
  const type = async (text: string) => {
    data.forEach((fn) => fn(text));
    echo(text);
    await vi.advanceTimersByTimeAsync(50);
  };
  const key = (key: string) => features.onKey({ key, type: "keydown", preventDefault() {}, stopPropagation() {} } as KeyboardEvent);
  return { type, key, echo, send, add, read, features, config, state: (): SuggestionState | null => state };
}

afterEach(() => {
  dispose?.();
  paneCwd.forget(pane);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("terminal completion interactions", () => {
  it.each(["Tab", "Enter", "click"])("accepts via %s with one suffix and no execution", async (action) => {
    const { type, key, send, read, add, features, state, echo } = setup();
    await type("./r");
    expect(read).toHaveBeenCalledExactlyOnceWith(pane, "/work");
    expect(state()?.selected).toBe(-1);
    expect(send).not.toHaveBeenCalled();
    if (action === "click") features.acceptSuggestion(0);
    else {
      expect(key("ArrowDown")).toBe(false);
      expect(state()?.selected).toBe(0);
      expect(key(action)).toBe(false);
    }
    expect(send).toHaveBeenCalledExactlyOnceWith("un");
    expect(add).not.toHaveBeenCalled();
    echo("un");
    await vi.advanceTimersByTimeAsync(50);
    expect(state()).toBeNull();
    expect(key("Enter")).toBe(true);
    await type("\r");
    expect(add).toHaveBeenCalledExactlyOnceWith("./run", "Demo", "ssh://test", "/work");
  });

  it("preserves shell keys without a selection, Escape, and optional preselection", async () => {
    const { key, type, config, state, send } = setup();
    await type("./");
    expect(key("Tab")).toBe(true);
    await type("r");
    expect(key("ArrowUp")).toBe(true);
    config.preselect = true;
    await type("u");
    expect(state()?.selected).toBe(0);
    expect(key("Escape")).toBe(false);
    expect(state()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["escape", "change cwd", "reconnect", "blur"])("ignores late results after %s", async (reason) => {
    const { read, type, key, features, state } = setup();
    let resolve!: (files: string[]) => void;
    read.mockReturnValue(new Promise<string[]>((r) => { resolve = r; }));
    await type("./");
    expect(read).toHaveBeenCalledOnce();
    if (reason === "escape" && key("Escape")) await type("\x1b");
    if (reason === "change cwd") paneCwd.set(pane, "/away");
    if (reason === "reconnect") features.resetCompletion();
    if (reason === "blur") vi.stubGlobal("document", { activeElement: null });
    resolve(["run.sh"]);
    await vi.advanceTimersByTimeAsync(80);
    expect(state()).toBeNull();
  });

  it("does not read when disabled, below threshold or missing a working directory", async () => {
    const { read, type, config } = setup();
    config.threshold = 4;
    await type("./r");
    config.directory = false;
    await type("u");
    config.directory = true;
    paneCwd.forget(pane);
    await type("n");
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects an old click when the cursor text has changed before the next refresh", async () => {
    const { type, send, echo, features } = setup();
    await type("./r");
    echo("e");
    features.acceptSuggestion(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not list directories just because a pane has a cwd or accepts ordinary commands", async () => {
    const { type, read, state, add } = setup();
    await type("git");
    expect(state()?.items[0].kind).toBe("command");
    await type(" status");
    await type("\r");
    expect(read).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledExactlyOnceWith("git status", "Demo", "ssh://test", "/work");
  });

  it("keeps pasted password answers out of history and the popup", async () => {
    const { type, read, state, add } = setup("[sudo] password for me: ");
    await type("./r");
    await type("un\r");
    expect(read).not.toHaveBeenCalled();
    expect(state()).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });

  it("does not split a multi-line credential into separate suggestions", async () => {
    const { type, add } = setup();
    await type("\x1b[200~-----BEGIN PRIVATE KEY-----\rabc\r-----END PRIVATE KEY-----\r\x1b[201~");
    expect(add).not.toHaveBeenCalled();
  });
});
