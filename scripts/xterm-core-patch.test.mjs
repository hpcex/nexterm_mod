import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PATCH_MARKER, patchXtermCore, XTERM_CORE_FILE } from "./xterm-core-patch.mjs";

const require = createRequire(import.meta.url);
const corePath = require.resolve("@xterm/xterm");
const original = readFileSync(corePath, "utf8");

/** The bundle's Terminal, run headless (never opened: no DOM needed). */
function load(source) {
  const mod = { exports: {} };
  new Function("module", "exports", "self", source)(mod, mod.exports, globalThis);
  return mod.exports.Terminal;
}

/** Decorations xterm still holds after `scenario` ran on a terminal with 10 decorated rows. */
async function leftOver(Terminal, scenario) {
  const term = new Terminal({ cols: 40, rows: 10, scrollback: 20, allowProposedApi: true });
  const write = (s) => new Promise((resolve) => term.write(s, resolve));
  await write(Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\r\n"));
  const decorations = [];
  for (let i = 0; i < 10; i++) {
    const marker = term.registerMarker(-i);
    decorations.push(term.registerDecoration({ marker, x: 0, width: 4 }));
  }
  await scenario(write);
  const held = [...term._core._decorationService.decorations];
  term.dispose();
  return { held: held.length, disposed: decorations.filter((d) => d.isDisposed).length };
}

const clear = (write) => write("\x1b[H\x1b[2J\x1b[3J");
const scrollAway = (write) => write("\r\n".repeat(100));

describe("xterm decoration leak patch", () => {
  it("matches the installed core path", () => {
    expect(XTERM_CORE_FILE.test(corePath)).toBe(true);
    expect(XTERM_CORE_FILE.test("C:\\x\\node_modules\\@xterm\\xterm\\lib\\xterm.js")).toBe(true);
    expect(XTERM_CORE_FILE.test("/x/node_modules/@xterm/addon-webgl/lib/addon-webgl.js")).toBe(false);
  });

  it("applies to the installed bundle and is idempotent", () => {
    const patched = patchXtermCore(original);
    expect(patched.startsWith(PATCH_MARKER)).toBe(true);
    expect(patched).toContain("this._array.indexOf(e)");
    expect(patchXtermCore(patched)).toBe(patched);
  });

  it("the unpatched bundle leaks (if this fails, xterm.js fixed it: drop the patch)", async () => {
    const Terminal = load(original);
    // Trimming the scrollback happens to work (it disposes the lowest line first, where a
    // lookup for -1 lands); clearing the screen does not.
    expect((await leftOver(Terminal, clear)).held).toBeGreaterThan(0);
  });

  it("drops decorations whose markers xterm disposes", async () => {
    const Terminal = load(patchXtermCore(original));
    expect(await leftOver(Terminal, clear)).toEqual({ held: 0, disposed: 10 });
    expect(await leftOver(Terminal, scrollAway)).toEqual({ held: 0, disposed: 10 });
    // Untouched rows keep theirs.
    expect(await leftOver(Terminal, async () => {})).toEqual({ held: 10, disposed: 0 });
  });
});

describe("full-screen scroll-up patch", () => {
  const Patched = load(patchXtermCore(original));
  const Unpatched = load(original);
  const allRows = (term) => Array.from({ length: term.buffer.active.length }, (_, i) => term.buffer.active.getLine(i).translateToString(true));
  const write = (term, text) => new Promise((done) => term.write(text, done));
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/rdp-conpty-17763.json", import.meta.url), "utf8"));

  async function remoteReplay(Terminal) {
    const term = new Terminal({ cols: 119, rows: 42, scrollback: 1000, allowProposedApi: true });
    try {
      for (const name of ["start", "rows", "wrapped"]) await write(term, Buffer.from(fixture.frames[name], "base64"));
      return Array.from({ length: 80 }, (_, i) => `ROOT27-${String(i + 1).padStart(3, "0")}`).filter((row) => !allRows(term).includes(row));
    } finally { term.dispose(); }
  }

  it("reproduces the two lost rows from a real Windows 17763 ConPTY stream", async () => {
    expect(await remoteReplay(Unpatched)).toEqual(["ROOT27-040", "ROOT27-041"]);
    expect(await remoteReplay(Patched)).toEqual([]);
  });

  it.each(["\x1b[S", "\x1b[0S", "\x1b[1S", "\x1b[2S"])("retains history for %j without moving the cursor", async (sequence) => {
    const term = new Patched({ cols: 8, rows: 3, scrollback: 10, allowProposedApi: true });
    try {
      await write(term, "one\r\ntwo\r\nthree\x1b[2;3H\x1b[44m");
      const count = sequence === "\x1b[2S" ? 2 : 1;
      await write(term, sequence);
      expect(allRows(term).slice(0, 3)).toEqual(["one", "two", "three"]);
      expect(term.buffer.active.baseY).toBe(count);
      expect(term.buffer.active.cursorY).toBe(1);
      expect(term.buffer.active.cursorX).toBe(2);
      expect(term.buffer.active.getLine(term.buffer.active.length - 1).getCell(0).getBgColor()).toBe(4);
    } finally { term.dispose(); }
  });

  it("respects scrollback limits, marker movement and a manually scrolled viewport", async () => {
    const term = new Patched({ cols: 8, rows: 3, scrollback: 2, allowProposedApi: true });
    try {
      await write(term, "one\r\ntwo\r\nthree");
      const marker = term.registerMarker(-2);
      await write(term, "\x1b[S\x1b[S");
      // Public browser scrolling needs an opened DOM viewport. Drive the same
      // buffer service directly in this headless test.
      term._core._bufferService.scrollLines(-term.buffer.active.baseY);
      await write(term, "\x1b[S");
      expect(allRows(term)).toEqual(["two", "three", "", "", ""]);
      expect(term.buffer.active.length).toBe(5);
      expect(marker.isDisposed).toBe(true);
      expect(term.buffer.active.viewportY).toBe(0);
      term._core._bufferService.scrollLines(term.buffer.active.baseY);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally { term.dispose(); }
  });

  it("keeps restricted scroll regions and alternate screen behavior unchanged", async () => {
    for (const sequence of ["\x1b[2;3r\x1b[S", "\x1b[1;2r\x1b[S", "\x1b[?1049hAAA\r\nBBB\r\nCCC\x1b[S"]) {
      const results = [];
      for (const Terminal of [Unpatched, Patched]) {
        const term = new Terminal({ cols: 8, rows: 3, scrollback: 10, allowProposedApi: true });
        try {
          await write(term, "one\r\ntwo\r\nthree");
          await write(term, sequence);
          results.push({ rows: allRows(term), base: term.buffer.active.baseY, x: term.buffer.active.cursorX, y: term.buffer.active.cursorY });
        } finally { term.dispose(); }
      }
      expect(results[1]).toEqual(results[0]);
    }
  });
});
