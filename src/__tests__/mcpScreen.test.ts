import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";

const replies = vi.hoisted(() => ({
  onRead: null as null | ((request: { requestId: string; instanceId: string; scrollback: number }) => void),
  reply: vi.fn(),
}));
vi.mock("../services/backend", () => ({
  backend: {
    onMcpReadScreen: (read: typeof replies.onRead) => { replies.onRead = read; return Promise.resolve(() => {}); },
    onMcpCommand: () => Promise.resolve(() => {}),
    mcpScreenReply: replies.reply,
  },
}));
import { registerMcpScreen, screenSnapshot } from "../services/mcpScreen";

function fakeTerm(rows: string[], opts: { viewportY: number; baseY: number; cursorX: number; cursorY: number; height: number; wrapped?: number[] }) {
  return {
    cols: 20,
    rows: opts.height,
    buffer: {
      active: {
        type: "normal",
        viewportY: opts.viewportY,
        baseY: opts.baseY,
        cursorX: opts.cursorX,
        cursorY: opts.cursorY,
        getLine: (y: number) =>
          y < rows.length ? { translateToString: () => rows[y], isWrapped: opts.wrapped?.includes(y) ?? false } : undefined,
      },
    },
  } as unknown as Terminal;
}

describe("screenSnapshot", () => {
  it("returns the visible rows, joins wrapped lines, drops trailing blanks", () => {
    const term = fakeTerm(["old", "$ echo aaaa", "aaaaaaaaaaaaaaaaaaaa", "bbb", "$", "", ""], {
      viewportY: 1,
      baseY: 1,
      cursorX: 2,
      cursorY: 3,
      height: 6,
      wrapped: [3],
    });
    const s = screenSnapshot(term, 0);
    expect(s.text).toBe("$ echo aaaa\naaaaaaaaaaaaaaaaaaaabbb\n$");
    expect(s.cursorY).toBe(3);
    expect(s.alternate).toBe(false);
  });

  it("adds scrollback rows above the screen", () => {
    const term = fakeTerm(["a", "b", "c", "d"], { viewportY: 2, baseY: 2, cursorX: 0, cursorY: 1, height: 2 });
    expect(screenSnapshot(term, 1).text).toBe("b\nc\nd");
    expect(screenSnapshot(term, 99).text).toBe("a\nb\nc\nd");
  });

  it("reads the active screen while the UI viewport is far behind", () => {
    const term = fakeTerm(["old", "older", "new", "latest"], {
      viewportY: 0, baseY: 2, cursorX: 3, cursorY: 1, height: 2,
    });
    expect(screenSnapshot(term, 0)).toMatchObject({ text: "new\nlatest", cursorY: 1 });
    expect(screenSnapshot(term, 1).text).toBe("older\nnew\nlatest");
    expect(term.buffer.active.viewportY).toBe(0);
  });

  it("does not move a manually scrolled viewport or report a cursor outside the screen", () => {
    const term = fakeTerm(Array.from({ length: 240 }, (_, i) => String(i)), {
      viewportY: 2, baseY: 198, cursorX: 20, cursorY: 41, height: 42,
    });
    const screen = screenSnapshot(term, 0);
    expect(screen.text.split("\n")).toEqual(Array.from({ length: 42 }, (_, i) => String(198 + i)));
    expect(screen.cursorY).toBe(41);
    expect(screen.cursorX).toBe(19);
    expect(term.buffer.active.viewportY).toBe(2);
  });
});

describe("MCP screen replies", () => {
  it("waits for queued bytes, reads the active screen and ignores a moved pane", async () => {
    const term = new Terminal({ cols: 20, rows: 2, allowProposedApi: true });
    const unregister = registerMcpScreen("live-screen", term, () => {});
    try {
      await new Promise<void>((done) => term.write("old\r\nq1:", done));
      replies.reply.mockClear();
      term.write(" yes\r\nanswer=yes\r\nPS> ");
      replies.onRead!({ requestId: "fresh", instanceId: "live-screen", scrollback: 0 });
      expect(replies.reply).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(replies.reply).toHaveBeenCalledTimes(1));
      expect(replies.reply).toHaveBeenCalledWith("fresh", expect.objectContaining({ text: "answer=yes\nPS> ", cursorY: 1 }));

      replies.reply.mockClear();
      replies.onRead!({ requestId: "moved", instanceId: "live-screen", scrollback: 0 });
      unregister();
      await new Promise<void>((done) => term.write("", done));
      expect(replies.reply).not.toHaveBeenCalled();
    } finally {
      unregister();
      term.dispose();
    }
  });
});
