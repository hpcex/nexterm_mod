import { describe, expect, it } from "vitest";
import type { Cell, DbColumn, ResultSet } from "../types/db";
import { addInsert, editCount, emptyEdits, setCell, setCells, toggleDelete, toRowEdits } from "../utils/dbEdits";
import { gridClipboard, planGridEdit, selectionTsv, type GridInput, type Selection } from "../utils/dbGrid";

const columns: DbColumn[] = [
  { name: "__rowid__", kind: "number", dbType: "INTEGER" },
  { name: "is_read", kind: "number", dbType: "tinyint unsigned" },
  { name: "active", kind: "bool", dbType: "boolean" },
  { name: "name", kind: "text", dbType: "varchar" },
  { name: "data", kind: "binary", dbType: "blob" },
];
// The display order differs from the result, and rowid is hidden.
const shown = [3, 1, 2, 4].map((i) => ({ c: columns[i], i }));
const sel = (row: number, col: number, endRow = row, endCol = col): Selection => ({
  anchor: { row, col }, focus: { row: endRow, col: endCol },
});
function plan(selection: Selection, input: GridInput, count = 5) {
  const result = planGridEdit(selection, input, count, shown);
  if ("error" in result) throw new Error(result.error);
  return result;
}

describe("selection fill and clipboard matrices", () => {
  it("broadcasts typed and pasted zero over a reverse selection in display order", () => {
    const selection = sel(3, 3, 1, 0);
    const typed = plan(selection, { fill: "0" });
    expect(plan(selection, { paste: "0\r\n" })).toEqual(typed);
    expect(typed.selection).toEqual(selection);
    expect(typed.batch).toEqual({ row: 1, columns: [3, 1, 2, 4], values: Array(3).fill(["0", "0", false, "0"]) });
  });

  it("keeps literal text, explicit NULLs and clearing distinct", () => {
    const s = sel(0, 0, 1, 0);
    expect(plan(s, { fill: "a\tb\nc" }).batch.values).toEqual([["a\tb\nc"], ["a\tb\nc"]]);
    expect(plan(s, { paste: "NULL" }).batch.values).toEqual([["NULL"], ["NULL"]]);
    expect(plan(s, { fill: null }).batch.values).toEqual([[null], [null]]);
    expect(plan(s, { clear: true }).batch.values).toEqual([[""], [""]]);
    expect(plan(s, { paste: " " }).batch.values).toEqual([[" "], [" "]]);
  });

  it("expands a matrix from one cell, or matches a reverse selection without reversing the values", () => {
    const paste = "\uFEFF甲\t9007199254740993\tyes\t0xaB\r\n乙\t2\t0\tff\r\n";
    const block = plan(sel(1, 0), { paste });
    expect(block.selection).toEqual(sel(1, 0, 2, 3));
    expect(block.batch.values).toEqual([
      ["甲", "9007199254740993", true, { $bin: "ab", len: 1 }],
      ["乙", "2", false, { $bin: "ff", len: 1 }],
    ]);
    expect(plan(sel(2, 3, 1, 0), { paste }).batch).toEqual(block.batch);
  });

  it("round trips quoted cells, tabs, carriage returns, newlines and doubled quotes", () => {
    const lines = [['a\t"b"'], ["x\ry"], ["1\r\n2"]];
    const paste = selectionTsv(sel(0, 0, 2), [columns[3]], (i) => lines[i], false);
    expect(plan(sel(0, 0), { paste }).batch.values).toEqual(lines);
    expect(plan(sel(0, 0, 1), { paste: '"a\nb"\n' }).batch.values).toEqual([["a\nb"], ["a\nb"]]);
    expect(plan(sel(0, 0), { paste: 'a\t\n\t""\n' }).batch.values).toEqual([["a", ""], ["", ""]]);
    expect(plan(sel(0, 0), { paste: 'a\n""' }).batch.values).toEqual([["a"], [""]]);
  });

  it("distinguishes a final empty cell from Excel's trailing record separator", () => {
    const values = [["first"], [""]];
    const paste = selectionTsv(sel(0, 0, 1), [columns[3]], (i) => values[i], false);
    expect(plan(sel(0, 0, 1), { paste }).batch.values).toEqual(values);
    expect(plan(sel(0, 0, 1), { paste: "first\r\n" }).batch.values).toEqual([["first"], ["first"]]);
  });

  it.each([
    [sel(0, 0), "", "pasteEmpty"],
    [sel(0, 0), 'a\t"unfinished', "pasteInvalid"],
    [sel(0, 0), '"abc"d', "pasteInvalid"],
    [sel(0, 0), "a\tb\nc", "pasteInvalid"],
    [sel(0, 0, 2), "a\nb", "pasteSize"],
    [sel(0, 0, 0, 1), "a\nb", "pasteSize"],
    [sel(4, 0), "a\nb\n", "pasteBounds"],
    [sel(0, 3), "a\tb", "pasteBounds"],
    [sel(0, 1, 5), "a", "pasteBounds"],
    [sel(0, 4), "a", "pasteBounds"],
  ] as const)("rejects the entire invalid operation %j %j", (selection, paste, error) => {
    expect(planGridEdit(selection, { paste }, 5, shown)).toEqual({ error });
  });
});

describe("SQL grid copy and paste", () => {
  it("preserves SQL NULLs alongside literal NULL and empty strings", () => {
    const data = gridClipboard([columns[3], columns[1]], [[null, "NULL"], ["", null]], false)!;
    expect(data.paste).toBe("NULL\tNULL\r\n\tNULL");
    expect(plan(sel(0, 0), data).batch.values).toEqual([[null, "NULL"], ["", null]]);
    expect(plan(sel(0, 0), { paste: data.paste }).batch.values).toEqual([["NULL", "NULL"], ["", "NULL"]]);
    const scalar = gridClipboard([columns[3]], [[null]], false)!;
    expect(plan(sel(0, 0, 1, 3), scalar).batch.values).toEqual(Array(2).fill([null, null, null, null]));
    expect(plan(sel(0, 0), { paste: "NULL", html: "<table><tr><td>NULL</td></tr></table>" }).batch.values).toEqual([["NULL"]]);
  });

  it("includes headers in the NULL mask and escapes HTML cell content", () => {
    const data = gridClipboard([columns[3]], [["<img> &"], [null]], true)!;
    expect(data.html).toContain("&lt;img&gt; &amp;");
    expect(data.html).not.toContain("<img>");
    expect(plan(sel(1, 0), data).batch.values).toEqual([["name"], ["<img> &"], [null]]);
  });

  it("does not turn other values into NULL when the formats disagree", () => {
    const { html } = gridClipboard([columns[3]], [[null]], false)!;
    for (const paste of ["other", "NULL\nNULL"]) {
      expect(planGridEdit(sel(0, 0), { paste, html }, 5, shown)).toEqual({ error: "pasteInvalid" });
    }
  });

  it("copies an empty string as empty text and avoids quotes for interior blank rows", () => {
    const empty = gridClipboard([columns[3]], [[""]], false)!;
    expect(empty.paste).toBe("");
    expect(plan(sel(0, 0, 1), empty).batch.values).toEqual([[""], [""]]);
    const data = gridClipboard([columns[3]], [["a"], [""], ["b"]], false)!;
    expect(data.paste).toBe("a\r\n\r\nb");
    expect(plan(sel(0, 0), data).batch.values).toEqual([["a"], [""], ["b"]]);
  });

  it("round trips binary values through the target column parser", () => {
    const bin = { $bin: "00abcdff", len: 4 };
    const data = gridClipboard([columns[4]], [[bin], [null]], false)!;
    expect(plan(sel(0, 3), data).batch.values).toEqual([[bin], [null]]);
  });

  it("refuses a whole selection containing even one incomplete text or binary value", () => {
    const cut: Cell[] = [{ $text: "prefix", len: 1048577, cut: true }, { $bin: "00ff", len: 1048577, cut: true }];
    for (const value of cut) {
      expect(gridClipboard([columns[3], columns[4]], [["a", null], ["b", value]], false)).toBeNull();
      expect(gridClipboard([columns[3]], [[value]], true)).toBeNull();
    }
  });
});

describe("applying a batch to pending edits", () => {
  const page: ResultSet = {
    columns, truncated: false,
    rows: [[1, 1, true, "a"], [2, 0, true, "b"], [3, 1, false, "c"], [4, 1, true, "d"]],
  };
  const key = (i: number) => ({ __rowid__: page.rows[i][0] });

  it("uses the page offset, drops reverted changes and preserves unrelated edits without mutation", () => {
    let before = setCell(emptyEdits(), 1, "is_read", "2", 0);
    before = setCell(before, 2, "name", "other", "c");
    const snapshot = structuredClone(before);
    const after = setCells(before, page, 1, plan(sel(2, 1, 0), { paste: "0" }).batch);
    expect(before).toEqual(snapshot);
    expect(editCount(after)).toBe(2);
    expect(toRowEdits(after, key)).toEqual([
      { op: "update", key: { __rowid__: 3 }, set: { name: "other", is_read: "0" } },
      { op: "update", key: { __rowid__: 4 }, set: { is_read: "0" } },
    ]);
  });

  it("skips deleted rows without shifting clipboard values and merges new rows", () => {
    const before = addInsert(toggleDelete(emptyEdits(), [2]), { active: false });
    const batch = plan(sel(1, 0), { paste: "B\t2\nC\t3\nD\t4\nE\t5" }).batch;
    const after = setCells(before, page, 0, batch);
    expect(before.inserts).toEqual([{ active: false }]);
    expect(after.updates.has(2)).toBe(false);
    expect(toRowEdits(after, key)).toEqual([
      { op: "delete", key: { __rowid__: 3 } },
      { op: "update", key: { __rowid__: 2 }, set: { name: "B", is_read: "2" } },
      { op: "update", key: { __rowid__: 4 }, set: { name: "D", is_read: "4" } },
      { op: "insert", values: { active: false, name: "E", is_read: "5" } },
    ]);
  });

  it("does not write a stale range, synthesize inserts or change the hidden rowid", () => {
    const e = emptyEdits();
    const batch = plan(sel(0, 0), { paste: "x\ty" }).batch;
    expect(setCells(e, page, 4, batch)).toBe(e);
    expect(setCells(e, page, 0, { ...batch, columns: [1, 0] })).toBe(e);
  });

  it("can fill a whole page and revert it", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => [i, 1]);
    const s = sel(0, 1, rows.length - 1);
    const data = { ...page, rows };
    const edited = setCells(emptyEdits(), data, 0, plan(s, { fill: "0" }, rows.length).batch);
    expect(editCount(edited)).toBe(rows.length);
    expect(editCount(setCells(edited, data, 0, plan(s, { fill: "1" }, rows.length).batch))).toBe(0);
  });
});
