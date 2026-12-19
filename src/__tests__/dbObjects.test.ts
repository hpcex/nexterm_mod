import { describe, expect, it } from "vitest";
import { filterObjects, objectColumns, objectCounts, sortObjects, type DbObjectRow } from "../utils/dbObjects";

const rows: DbObjectRow[] = [
  { name: "orders", kind: "table", engine: "InnoDB", rows_estimate: 3, total_size: 100, comment: "订单" },
  { name: "users", kind: "table", engine: "InnoDB", rows_estimate: 20, total_size: null as unknown as number },
  { name: "v_open", kind: "view", engine: null as unknown as string, comment: "open orders" },
];

describe("db objects", () => {
  it("orders known columns, comment last, and drops the schema of one schema", () => {
    expect(objectColumns([{ name: "t", kind: "table", schema: "public", comment: "c", rows_estimate: 1 }])).toEqual(["name", "rows_estimate", "comment"]);
    expect(objectColumns(rows)).toEqual(["name", "engine", "rows_estimate", "total_size", "comment"]);
  });

  it("keeps the schema column when rows span schemas", () => {
    const list = objectColumns([
      { name: "a", kind: "table", schema: "public" },
      { name: "b", kind: "table", schema: "audit" },
    ]);
    expect(list.slice(0, 2)).toEqual(["name", "schema"]);
  });

  it("sorts numbers numerically with empties last, and text by locale", () => {
    expect(sortObjects(rows, "rows_estimate", false).map((r) => r.name)).toEqual(["orders", "users", "v_open"]);
    expect(sortObjects(rows, "rows_estimate", true).map((r) => r.name)).toEqual(["users", "orders", "v_open"]);
    expect(sortObjects(rows, "name", false).map((r) => r.name)).toEqual(["orders", "users", "v_open"]);
  });

  it("filters by name and comment, and counts kinds", () => {
    expect(filterObjects(rows, "ORDER").map((r) => r.name)).toEqual(["orders", "v_open"]);
    expect(filterObjects(rows, "  ")).toHaveLength(3);
    expect(objectCounts(rows)).toEqual({ tables: 2, views: 1, collections: 0 });
  });
});
