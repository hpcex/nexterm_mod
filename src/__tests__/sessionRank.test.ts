import { describe, expect, it } from "vitest";
import { frequentSessions, rankSessionsByUse, setSessionFrequent, type SessionUsage } from "../utils/sessionTree";

const sessions = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

const usage: SessionUsage = {
  a: { count: 3, lastUsed: 100 },
  b: { count: 9, lastUsed: 10 },
  c: { count: 3, lastUsed: 500 },
  d: { count: 1, lastUsed: 50 },
};

describe("Frequent section", () => {
  const saved = [...sessions, { id: "new" }];

  it("uses the existing two-open threshold by default and ranks pins first without duplicates", () => {
    expect(frequentSessions(saved, usage, {}).rows.map((s) => s.id)).toEqual(["b", "c", "a"]);
    const sections = setSessionFrequent(setSessionFrequent({}, "a", true), "new", true);
    expect(frequentSessions(saved, usage, sections).rows.map((s) => s.id)).toEqual(["new", "a", "b", "c"]);
  });

  it("keeps removed sessions out of the ranking until explicitly added again", () => {
    const removed = setSessionFrequent({ pinned: ["a"], showRecent: false }, "a", false);
    const sections = setSessionFrequent(removed, "b", false);
    expect(frequentSessions(saved, usage, sections).rows.map((s) => s.id)).toEqual(["c"]);
    const added = setSessionFrequent(sections, "b", true);
    expect(added).toEqual({ pinned: ["b"], excluded: ["a"], showRecent: false });
    expect(frequentSessions(saved, usage, added).rows.map((s) => s.id)).toEqual(["b", "c"]);
    expect(rankSessionsByUse(saved, usage, "recent")).toEqual(["c", "a", "d", "b"]);
  });

  it("fills five slots after filtering and shows every pin even when there are more than five", () => {
    const all = Array.from("abcdefgh", (id) => ({ id }));
    const counts = Object.fromEntries(all.map(({ id }, i) => [id, { count: 10 - i, lastUsed: i }]));
    const prefs = { pinned: ["gone", "h", "h"], excluded: ["a", "b"] };
    expect(frequentSessions(all, counts, prefs).rows.map((s) => s.id)).toEqual(["h", "c", "d", "e", "f"]);
    const pinned = ["h", "g", "f", "e", "d", "c"];
    expect(frequentSessions(all, counts, { pinned }).rows.map((s) => s.id)).toEqual(pinned);
  });
});

describe("sidebar use ranking", () => {
  it("ranks by how often sessions were opened", () => {
    expect(rankSessionsByUse(sessions, usage, "frequent")).toEqual(["b", "c", "a", "d"]);
  });

  it("ranks by last use", () => {
    expect(rankSessionsByUse(sessions, usage, "recent")).toEqual(["c", "a", "d", "b"]);
  });

  it("leaves out deleted sessions, sessions never used, and rows below the threshold", () => {
    expect(rankSessionsByUse(sessions, { ...usage, gone: { count: 7, lastUsed: 9 } }, "frequent")).toEqual([
      "b",
      "c",
      "a",
      "d",
    ]);
    expect(rankSessionsByUse(sessions, usage, "frequent", 3, 3)).toEqual(["b", "c", "a"]);
    expect(rankSessionsByUse(sessions, { d: { count: 0, lastUsed: 0 } }, "recent")).toEqual([]);
  });

  it("limits the list and keeps a stable order for ties", () => {
    expect(rankSessionsByUse(sessions, usage, "frequent", 2)).toEqual(["b", "c"]);
    const tie: SessionUsage = {
      a: { count: 2, lastUsed: 5 },
      b: { count: 2, lastUsed: 5 },
    };
    expect(rankSessionsByUse(sessions, tie, "frequent")).toEqual(["a", "b"]);
  });
});
