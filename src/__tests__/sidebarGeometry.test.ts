import { describe, expect, it } from "vitest";
import { defaultSidebarLayout, movePanel, resizeGroups, showPanel, toggleGroup } from "../utils/sidebarLayout";
import { dockWidths, dropPosition, groupBoxes, gutter, railWidth } from "../utils/sidebarGeometry";

describe("dock geometry", () => {
  it("keeps the workspace usable without changing stored preferences", () => {
    const layout = showPanel(defaultSidebarLayout(), "files");
    const w = dockWidths(layout, 852, 2);
    expect(w.left).toBeGreaterThanOrEqual(220);
    expect(w.right).toBeGreaterThanOrEqual(220);
    expect(w.left + w.right + 2 * (railWidth + gutter)).toBeLessThanOrEqual(552);
    expect(dockWidths(layout, 1500, 2)).toMatchObject({left:268,right:360});
    expect(dockWidths(showPanel(layout, "sender"),852,2)).toEqual(w);
  });

  it("reclaims width when the side closes", () => {
    const layout = defaultSidebarLayout();
    const w = dockWidths(layout, 852, 2);
    expect(w).toMatchObject({left:268,right:0});
  });

  it("respects minimum group sizes and restores the split after expanding a group", () => {
    let layout = movePanel(defaultSidebarLayout(),"history","left","left","after");
    const [a,b] = layout.left.groups;
    layout = resizeGroups(layout,"left",a.id,b.id,0.01);
    const rows = () => groupBoxes(layout.left.groups,508);
    expect(rows()[0].height).toBe(112);
    expect(rows()[1]).toMatchObject({top:120,height:388});
    layout = toggleGroup(layout,"left",a.id);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ group: {id:b.id}, top:0, height:508 });
    layout = toggleGroup(layout,"left",a.id);
    expect(rows()[0].height).toBe(112);
    const small = groupBoxes(layout.left.groups,170);
    expect(small[0].height+small[1].height+gutter).toBeCloseTo(170);
  });

  it("reclaims the hidden middle row and its gutter without changing group order", () => {
    const two = movePanel(defaultSidebarLayout(), "history", "left", "left", "after");
    const three = movePanel(two, "files", "left", "left", "before");
    const [a,b,c] = three.left.groups;
    const hidden = toggleGroup(three,"left",b.id);
    const boxes = groupBoxes(hidden.left.groups, 608);
    expect(boxes.map(box => box.group.id)).toEqual([a.id, c.id]);
    expect(boxes.map(box => box.height)).toEqual([200, 400]);
    expect(boxes[1].top).toBe(208);
    expect(groupBoxes(toggleGroup(hidden,"left",b.id).left.groups,608)).toEqual(groupBoxes(three.left.groups,608));
  });

  it("uses limited top and bottom split targets around the stack target", () => {
    expect(dropPosition(12,400)).toBe("before");
    expect(dropPosition(152,400)).toBe("inside");
    expect(dropPosition(380,400)).toBe("after");
    expect(dropPosition(100,1000)).toBe("inside");
    expect(dropPosition(16,32)).toBe("inside");
  });
});
