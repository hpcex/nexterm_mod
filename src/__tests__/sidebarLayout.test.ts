import { describe, expect, it } from "vitest";
import {
  addPanels, availableLayout, zoomLayout, defaultSidebarLayout, findPanel, hidePanel, isPanelVisible, movePanel,
  resizeGroups, restoreSidebarLayout, swapGroups, togglePinned, setSideWidth, showPanel, toggleGroup, togglePanel, toggleSide,
  type SidebarLayout,
} from "../utils/sidebarLayout";

const all = (layout: SidebarLayout) => [...layout.left.groups, ...layout.right.groups].flatMap((g) => g.panels);
const builtins = all(defaultSidebarLayout());
const plugin = "plugin:example:hosts";

it("restores an Agent stack on the left and reveals it from a hidden icon without resetting neighbors",()=>{
  const initial=defaultSidebarLayout();
  const split=movePanel(initial,"agent","left","left","after");
  const [sessions,agent]=split.left.groups;
  const sized=resizeGroups(split,"left",sessions.id,agent.id,0.65);
  const saved=restoreSidebarLayout(JSON.parse(JSON.stringify(hidePanel(sized,"agent"))));
  expect(isPanelVisible(saved,"agent")).toBe(false);
  const shown=showPanel(saved,"agent");
  expect(findPanel(shown,"agent")?.side).toBe("left");
  expect(isPanelVisible(shown,"agent")).toBe(true);
  expect(isPanelVisible(shown,"sessions")).toBe(true);
  expect(shown.left.groups.map(g=>g.weight)).toEqual(sized.left.groups.map(g=>g.weight));
  expect(all(shown).filter(id=>id==="agent")).toHaveLength(1);
  expect(isPanelVisible(zoomLayout(shown,{left:agent.id}),"sessions")).toBe(false);
});

describe("sidebar layout", () => {
  it("switches tabs without changing either side's width and reopens the last active tab", () => {
    const start = defaultSidebarLayout();
    const adjusted = setSideWidth(start, "left", 347.6);
    const shown = togglePanel(adjusted, "history");
    expect(isPanelVisible(shown, "history")).toBe(true);
    expect(isPanelVisible(shown, "sessions")).toBe(false);
    expect(shown.left.width).toBe(348);
    expect(shown.right).toBe(start.right);
    const closed = togglePanel(shown, "history");
    expect(closed.left.open).toBe(false);
    expect(toggleSide(closed, "left")).toEqual(shown);
    expect(setSideWidth(shown, "left", -100).left.width).toBe(220);
    expect(start).toEqual(defaultSidebarLayout());
  });

  it("moves icons to gaps counted in the original array and preserves the selected tab", () => {
    const start = defaultSidebarLayout();
    const down = movePanel(start, "files", "right", "right", "inside", 3);
    const stack = down.right.groups[0];
    expect(stack.panels.slice(0, 3)).toEqual(["monitor", "sender", "files"]);
    expect(stack.active).toBe("files");
    expect(down.right.open).toBe(false);
    expect(movePanel(down, "files", "right", "right", "inside", 3)).toBe(down);
    expect(movePanel(down, "files", "right", "right", "inside", 0)).toEqual(start);
    expect(movePanel(down, "sender", "right", "right", "inside").right.groups[0].panels.slice(-1)).toEqual(["sender"]);
  });

  it("moves content across docks, closing and recreating an emptied side", () => {
    const moved = movePanel(defaultSidebarLayout(), "sessions", "right", "right", "inside", 1);
    expect(moved.right.groups[0].panels[1]).toBe("sessions");
    expect(isPanelVisible(moved, "sessions")).toBe(true);
    expect(isPanelVisible(moved, "history")).toBe(true);
    const empty = movePanel(moved, "history", "right", "right", "inside");
    expect(empty.left).toMatchObject({ open: false, groups: [] });
    const back = movePanel(empty, "files", "left", null, "inside");
    expect(isPanelVisible(back, "files")).toBe(true);
    expect(findPanel(back, "files")?.side).toBe("left");
    expect(all(back).sort()).toEqual([...builtins].sort());
    expect(restoreSidebarLayout(empty)).toEqual(empty);
  });

  it("splits above and below, reorders a single-panel group and joins it into another stack", () => {
    const start = defaultSidebarLayout();
    const split = movePanel(start, "files", "right", "right", "before");
    const top = split.right.groups[0];
    expect(split.right.groups.map((g) => g.active)).toEqual(["files", "monitor"]);
    expect(split.right.groups.map((g) => g.weight)).toEqual([0.5, 0.5]);
    expect(movePanel(split, "files", "right", top.id, "after")).toBe(split);
    const below = movePanel(split, "files", "right", "right", "after");
    expect(below.right.groups[1]).toEqual(top);
    expect(below.right.groups.map((g) => g.active)).toEqual(["monitor", "files"]);
    const joined = movePanel(below, "files", "right", "right", "inside");
    expect(joined.right.groups).toHaveLength(1);
    expect(isPanelVisible(joined, "files")).toBe(true);
    expect(all(joined).sort()).toEqual([...builtins].sort());
  });

  it("resizes a pair independently, folds one group at a time and persists the result", () => {
    const split = movePanel(defaultSidebarLayout(), "files", "left", "left", "after");
    const three = movePanel(split, "monitor", "left", "left", "before");
    const [a, b, c] = three.left.groups;
    const resized = resizeGroups(three, "left", a.id, b.id, 0.75);
    expect(resized.left.groups.map((g) => g.weight)).toEqual([0.375, 0.125, 0.5]);
    expect(resized.left.groups[2]).toBe(c);
    const folded = togglePanel(resized, "monitor");
    expect(isPanelVisible(folded, "monitor")).toBe(false);
    expect(isPanelVisible(folded, "sessions")).toBe(true);
    expect(isPanelVisible(folded, "files")).toBe(true);
    expect(resizeGroups(folded, "left", a.id, b.id, 0.1)).toBe(folded);
    expect(toggleGroup(folded, "left", a.id)).toEqual(resized);
    expect(restoreSidebarLayout(JSON.parse(JSON.stringify(folded)))).toEqual(folded);
  });

  it("returns space on group removal so repeated splits do not shrink unaffected groups", () => {
    let layout = movePanel(defaultSidebarLayout(), "files", "left", "left", "after");
    for (let i = 0; i < 3; i++) {
      layout = movePanel(layout, "sessions", "left", "left", "before");
      layout = movePanel(layout, "sessions", "left", "left", "inside");
      expect(layout.left.groups.map((g) => g.weight)).toEqual([0.5, 0.5]);
    }
    layout = movePanel(layout, "files", "right", "right", "inside");
    expect(layout.left.groups[0].weight).toBe(1);
  });

  it("keeps a fully hidden group stable and reveals newly registered tabs without showing hidden ones", () => {
    const hidden = hidePanel(hidePanel(defaultSidebarLayout(), "sessions"), "history");
    expect(restoreSidebarLayout(hidden)).toEqual(hidden);
    const added = addPanels(hidden, [plugin]);
    expect(isPanelVisible(toggleSide(added, "left"), plugin)).toBe(true);
    expect(added.hidden).toEqual(["sessions", "history"]);
  });

  it("hides icons without losing assigned groups, including hidden singletons", () => {
    const split = movePanel(defaultSidebarLayout(), "files", "left", "left", "before");
    const hidden = hidePanel(hidePanel(split, "sessions"), "files");
    expect(isPanelVisible(hidden, "history")).toBe(true);
    expect(availableLayout(hidden, builtins).left.groups.map((g) => g.panels)).toEqual([["history"]]);
    expect(findPanel(hidden, "files")?.group.id).toBe(split.left.groups[0].id);
    const allHidden = hidePanel(hidden, "history");
    expect(allHidden.left.open).toBe(false);
    const restored = showPanel(restoreSidebarLayout(allHidden), "files");
    expect(isPanelVisible(restored, "files")).toBe(true);
    expect(restored.left.groups[0].panels).toEqual(["files"]);
  });

  it("keeps the location of missing plugin views while exposing an available tab", () => {
    const registered = addPanels(defaultSidebarLayout(), [plugin, plugin, "unknown"]);
    expect(addPanels(registered, [plugin])).toBe(registered);
    const saved = movePanel(registered, plugin, "right", "right", "inside", 0);
    const offline = availableLayout(saved, builtins);
    expect(isPanelVisible(offline, "files")).toBe(true);
    expect(findPanel(offline, plugin)).toBeUndefined();
    const available = availableLayout(restoreSidebarLayout(saved), [...builtins, plugin]);
    expect(isPanelVisible(available, plugin)).toBe(true);
    expect(available.right.groups[0].panels[0]).toBe(plugin);
  });

  it("repairs malformed settings without duplicating panels or losing valid placements", () => {
    const restored = restoreSidebarLayout({
      version: 1,
      left: {
        width: Infinity, open: "yes",
        groups: [null, { id: "a", panels: [null, "monitor", "monitor", "plugin:bad"], active: "missing", weight: -5 }],
      },
      right: {
        width: 10,
        groups: [{ id: "a", panels: ["sessions", plugin, "monitor"], active: "sessions", collapsed: "yes" }],
      },
      hidden: ["sessions", "bogus", "sessions"],
    });
    expect(restored.left.groups[0]).toMatchObject({ id: "a", active: "monitor", weight: 1 });
    expect(restored.right.groups[0].id).not.toBe("a");
    expect(restored.right.groups[0]).toMatchObject({ active: plugin, collapsed: false });
    expect(restored.hidden).toEqual(["sessions"]);
    expect(restored.left.width).toBe(268);
    expect(restored.right.width).toBe(220);
    expect(all(restored).sort()).toEqual([...builtins, plugin].sort());
    expect(restoreSidebarLayout({ version: 55 })).toEqual(defaultSidebarLayout());
  });

  it("returns to the displaced panel after moving an icon out of a stack", () => {
    let layout = showPanel(defaultSidebarLayout(), "monitor");
    layout = movePanel(layout, "sessions", "right", "right", "inside");
    layout = movePanel(restoreSidebarLayout(layout), "sessions", "left", "left", "inside");
    expect(isPanelVisible(layout, "monitor")).toBe(true);
    expect(isPanelVisible(layout, "mirror")).toBe(false);
  });

  it("keeps manually pinned device tools across restarts", () => {
    const layout = togglePinned(hidePanel(defaultSidebarLayout(), "adb"), "adb");
    expect(layout.hidden).not.toContain("adb");
    expect(restoreSidebarLayout(layout).pinned).toEqual(["adb"]);
    expect(togglePinned(layout, "adb").pinned).toEqual([]);
    expect(togglePinned(layout, "sessions")).toBe(layout);
  });

  it("can move a whole group without losing its size, tabs, or folded state", () => {
    const two = movePanel(defaultSidebarLayout(), "files", "left", "left", "after");
    const [a, b] = two.left.groups;
    const sized = toggleGroup(resizeGroups(two, "left", a.id, b.id, 0.7), "left", b.id);
    const moved = swapGroups(sized, "left", b.id, a.id);
    expect(moved.left.groups).toEqual([...sized.left.groups].reverse());
    expect(restoreSidebarLayout(moved)).toEqual(moved);
    expect(swapGroups(moved, "left", a.id, "gone")).toBe(moved);
  });

  it("closes the entire side on the last fold and reopens the same group", () => {
    const split = movePanel(defaultSidebarLayout(), "history", "left", "left", "after");
    for (const [first, last] of [["sessions", "history"], ["history", "sessions"]]) {
      const folded = togglePanel(split, first);
      expect(folded.left.open).toBe(true);
      const closed = togglePanel(folded, last);
      expect(closed.left.open).toBe(false);
      expect(closed.left.groups).toEqual(folded.left.groups);
      expect(toggleSide(restoreSidebarLayout(closed), "left")).toEqual(folded);
      expect(togglePanel(closed, last)).toEqual(folded);
    }
  });

  it("toggles the left dock independently after moving sessions to the right", () => {
    const layout = movePanel(defaultSidebarLayout(), "sessions", "right", null, "inside");
    const closed = toggleSide(layout, "left");
    expect(closed.left.open).toBe(false);
    expect(isPanelVisible(closed, "sessions")).toBe(true);
    expect(toggleSide(closed, "left")).toEqual(layout);
    const right = toggleSide(layout, "right");
    expect(isPanelVisible(right, "history")).toBe(true);
    expect(toggleSide(right, "right")).toEqual(layout);
  });

  it("ignores unavailable groups and recovers previously saved empty docks in one click", () => {
    const split = movePanel(addPanels(defaultSidebarLayout(), [plugin]), plugin, "left", "left", "before");
    const shown = availableLayout(split, builtins);
    const closed = togglePanel(split, "sessions", shown);
    expect(closed.left.open).toBe(false);
    expect(closed.left.groups).toEqual(split.left.groups);
    const old = togglePanel(split, "sessions");
    const projected = availableLayout(old, builtins);
    expect(projected.left.open).toBe(false);
    const restored = toggleSide(old, "left", projected.left);
    expect(isPanelVisible(restored, "sessions")).toBe(true);
    expect(isPanelVisible(restored, plugin)).toBe(true);
    const allFolded = restoreSidebarLayout({
      ...split, left: { ...split.left, groups: split.left.groups.map(g => ({ ...g, collapsed: true })) },
    });
    expect(availableLayout(allFolded, builtins).left.open).toBe(false);
    expect(isPanelVisible(toggleSide(allFolded, "left", availableLayout(allFolded, builtins).left), "sessions")).toBe(true);
  });

  it("releases the dock width when the last expanded group is hidden or moved away", () => {
    const split = movePanel(defaultSidebarLayout(), "history", "left", "left", "after");
    const folded = togglePanel(split, "sessions");
    expect(hidePanel(folded, "history").left.open).toBe(false);
    expect(movePanel(folded, "history", "right", null, "inside").left.open).toBe(false);
  });

  it("maximizes independently without discarding hidden groups, icon order or sizes", () => {
    let layout = movePanel(defaultSidebarLayout(), "history", "left", "left", "after");
    layout = movePanel(layout, "monitor", "right", "right", "before");
    layout = movePanel(layout, "sender", "right", "right", "after");
    layout = togglePanel(layout, "sender");
    const before = JSON.stringify(layout);
    const left = zoomLayout(layout, {left: "left"});
    expect(left.right).toBe(layout.right);
    expect(isPanelVisible(left, "history")).toBe(false);
    expect(findPanel(left,"history")).toBeDefined();
    const both = zoomLayout(layout, {left:"left", right:"right"});
    expect(isPanelVisible(both,"sessions")).toBe(true);
    expect(isPanelVisible(both,"files")).toBe(true);
    expect(isPanelVisible(both,"monitor")).toBe(false);
    expect(zoomLayout(layout, {left:"gone"})).toBe(layout);
    expect(zoomLayout(layout, {})).toBe(layout);
    expect(isPanelVisible(layout, "sender")).toBe(false);
    expect(JSON.stringify(layout)).toEqual(before);
  });

  it("ignores stale drops and resizes", () => {
    const layout = defaultSidebarLayout();
    expect(movePanel(layout, "files", "left", "stale", "before")).toBe(layout);
    expect(movePanel(layout, "stale", "left", "left", "inside")).toBe(layout);
    expect(toggleGroup(layout, "left", "stale")).toBe(layout);
    expect(resizeGroups(layout, "left", "left", "stale", 0.1)).toBe(layout);
    expect(setSideWidth(layout, "left", NaN)).toBe(layout);
  });
});
