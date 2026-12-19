import { describe, expect, it } from "vitest";
import { columnIndexes, headHeight, loadHeaderNotes, noteLine, saveHeaderNotes, NOTE_HEAD_HEIGHT, ROW_HEIGHT } from "../utils/dbGrid";

describe("grid header comments", () => {
  it("makes the header taller only when comments are on and a column has one", () => {
    expect(headHeight(true, ["审批阶段", undefined])).toBe(NOTE_HEAD_HEIGHT);
    expect(headHeight(false, ["审批阶段"])).toBe(ROW_HEIGHT);
    expect(headHeight(true, [undefined, "", "  "])).toBe(ROW_HEIGHT);
    expect(headHeight(true, [])).toBe(ROW_HEIGHT);
  });

  it("puts a comment on one line", () => {
    expect(noteLine("  审批阶段，\n1待提交\r\n2审批中\t ")).toBe("审批阶段， 1待提交 2审批中");
  });

  it("lists a column's indexes, primary first", () => {
    const indexes = [
      { name: "idx_ab", columns: ["a", "b"], unique: false, primary: false },
      { name: "uk_a", columns: ["a"], unique: true, primary: false },
      { name: "PRIMARY", columns: ["a"], unique: true, primary: true },
      { name: "idx_c", columns: ["c"], unique: false, primary: false },
    ];
    expect(columnIndexes("a", indexes)).toEqual([
      { name: "PRIMARY", role: "primary", columns: ["a"] },
      { name: "uk_a", role: "unique", columns: ["a"] },
      { name: "idx_ab", role: "index", columns: ["a", "b"] },
    ]);
    expect(columnIndexes("z", indexes)).toEqual([]);
  });

  it("remembers the switch, on by default", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadHeaderNotes(storage)).toBe(true);
    saveHeaderNotes(false, storage);
    expect(loadHeaderNotes(storage)).toBe(false);
    saveHeaderNotes(true, storage);
    expect(loadHeaderNotes(storage)).toBe(true);
    const broken = { getItem: () => { throw new Error("blocked"); } };
    expect(loadHeaderNotes(broken)).toBe(true);
  });
});
