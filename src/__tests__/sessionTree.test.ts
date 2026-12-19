import { describe, expect, it } from "vitest";
import {
  dissolveGroupSessions,
  dissolveTargets,
  filterGroupOptions,
  groupExists,
  groupNameError,
  groupOptions,
  moveGroupSessions,
  movedGroupPath,
  remapCollapsedPaths,
  remapGroupPath,
  remapTargets,
  removeGroupSessions,
  removeTargets,
  renamedGroupPath,
} from "../utils/sessionTree";

describe("collapsed session folders", () => {
  it("moves the whole subtree and deduplicates folds on merge", () => {
    expect(remapCollapsedPaths(["A", "A>B", "AA", "C>D"], "A", "C>D")).toEqual(["C>D", "C>D>B", "AA"]);
  });

  it("lifts descendants without folding the parent when dissolving a folder", () => {
    expect(remapCollapsedPaths(["A>B", "A>B>C"], "A>B", "A")).toEqual(["A>C"]);
    expect(remapCollapsedPaths(["A", "A>B"], "A", "")).toEqual(["B"]);
  });
});

describe("group options of the session form", () => {
  it("offers every group and its parent folders once", () => {
    expect(groupOptions(["生产>华东", "生产 > 华北", "", "测试", "生产>华东"])).toEqual(["测试", "生产", "生产>华北", "生产>华东"]);
  });

  it("shows all options for an empty or already chosen value and filters while typing", () => {
    const options = ["Dev", "Prod", "Prod>East", "Staging>Prod mirror"];
    expect(filterGroupOptions(options, "")).toEqual(options);
    expect(filterGroupOptions(options, "prod")).toEqual(options);
    expect(filterGroupOptions(options, "pro")).toEqual(["Prod", "Prod>East", "Staging>Prod mirror"]);
    expect(filterGroupOptions(options, "east")).toEqual(["Prod>East"]);
    expect(filterGroupOptions(options, "new")).toEqual([]);
  });
});

describe("group editing", () => {
  const sessions = [
    { id: "a", group: "生产>华东" },
    { id: "b", group: "生产 > 华东 > 网关" },
    { id: "c", group: "生产>华北" },
    { id: "d", group: "生产华东" },
    { id: "e", group: "" },
  ];

  it("remaps a group and its subgroups only", () => {
    expect(remapGroupPath("生产>华东>网关", "生产>华东", "生产>East")).toBe("生产>East>网关");
    expect(remapGroupPath("生产>华东", "生产>华东", "")).toBe("");
    expect(remapGroupPath("生产>华东二", "生产>华东", "X")).toBe("生产>华东二");
    expect(remapGroupPath("", "生产", "X")).toBe("");
  });

  it("renames in place and refuses moving a group into itself", () => {
    expect(renamedGroupPath("生产>华东", " East ")).toBe("生产>East");
    expect(renamedGroupPath("生产", "Prod")).toBe("Prod");
    expect(movedGroupPath("生产>华东", "")).toBe("华东");
    expect(movedGroupPath("生产>华东", "测试")).toBe("测试>华东");
    expect(movedGroupPath("生产>华东", "生产>华东>网关")).toBeNull();
    expect(movedGroupPath("生产>华东", "生产>华东")).toBeNull();
    expect(groupNameError(" ")).toBe("empty");
    expect(groupNameError("a>b")).toBe("separator");
    expect(groupNameError("ok")).toBeNull();
  });

  it("moves, dissolves and removes the sessions of a group", () => {
    expect(moveGroupSessions(sessions, "生产>华东", "生产>East").map((s) => s.group)).toEqual([
      "生产>East",
      "生产>East>网关",
      "生产>华北",
      "生产华东",
      "",
    ]);
    expect(moveGroupSessions(sessions, "无", "X")).toBe(sessions);
    expect(dissolveGroupSessions(sessions, "生产>华东").map((s) => s.group)).toEqual(["生产", "生产>网关", "生产>华北", "生产华东", ""]);
    expect(dissolveGroupSessions(sessions, "生产").map((s) => s.group)).toEqual(["华东", "华东>网关", "华北", "生产华东", ""]);
    expect(removeGroupSessions(sessions, "生产>华东").map((s) => s.id)).toEqual(["c", "d", "e"]);
    expect(groupExists(sessions, "生产>华北")).toBe(true);
    expect(groupExists(sessions, "生产>华东", "生产>华东")).toBe(false);
    expect(groupExists(sessions, "生产", "生产>华东")).toBe(true);
  });

  it("keeps OneKey targets on the same sessions", () => {
    expect(remapTargets({ sessions: [], groups: ["生产>华东", "测试"] }, "生产", "Prod")).toEqual({ sessions: [], groups: ["Prod>华东", "测试"] });
    expect(remapTargets({ sessions: [], groups: ["测试"] }, "生产", "Prod")).toBeNull();
    expect(dissolveTargets({ sessions: ["x"], groups: ["生产>华东", "测试"] }, sessions, "生产>华东")).toEqual({
      sessions: ["x", "a", "b"],
      groups: ["测试"],
    });
    expect(dissolveTargets({ sessions: [], groups: ["生产>华东>网关"] }, sessions, "生产>华东")).toEqual({ sessions: [], groups: ["生产>网关"] });
    expect(dissolveTargets({ sessions: [], groups: ["测试"] }, sessions, "生产")).toBeNull();
    expect(removeTargets({ sessions: ["a", "c"], groups: ["生产>华东", "生产"] }, new Set(["a", "b"]), "生产>华东")).toEqual({
      sessions: ["c"],
      groups: ["生产"],
    });
    expect(removeTargets({ sessions: ["c"], groups: ["生产"] }, new Set(["a"]), "生产>华东")).toBeNull();
  });
});
