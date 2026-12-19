import type { Side, SidebarGroup, SidebarLayout } from "./sidebarLayout";

export const railWidth = 40;
export const gutter = 8;
export const sides = ["left", "right"] as const;
export const opposite = (s: Side): Side => s === "left" ? "right" : "left";

/** Temporary width limits should never overwrite the width saved for a larger display. */
export function dockWidths(layout: SidebarLayout, available: number, rails: number) {
  const count = Number(layout.left.open) + Number(layout.right.open);
  const rest = available - rails * railWidth - count * gutter;
  const budget = Math.max(0, rest - Math.min(300, Math.max(rest - 220 * count, rest * 0.35)));
  const min = Math.min(220, Math.floor(budget / Math.max(1, count)));
  const left = layout.left.open ? layout.left.width : 0;
  const right = layout.right.open ? layout.right.width : 0;
  if (left + right <= budget) return { left, right, budget };
  const scaled = Math.round(budget * left / (left + right));
  const w = !left ? 0 : !right ? budget : Math.max(min, Math.min(scaled, budget - min));
  return { left: w, right: budget - w, budget };
}

export interface GroupBox {
  group: SidebarGroup;
  top: number;
  height: number;
}

/** Groups share the same grid row so moving a panel never reparents its DOM (in particular iframes). */
export function groupBoxes(groups: SidebarGroup[], height: number): GroupBox[] {
  const expanded = groups.filter(g => !g.collapsed);
  let room = Math.max(0, height - (expanded.length - 1) * gutter);
  let weight = expanded.reduce((sum, g) => sum + g.weight, 0);
  const min = Math.min(112, room / Math.max(expanded.length, 1));
  const sizes = new Map<SidebarGroup, number>();
  // Reserve short rows first, then distribute remaining space by the saved ratios.
  for (const g of [...expanded].sort((a, b) => a.weight - b.weight)) {
    const h = Math.min(room, Math.max(min, weight > g.weight ? room * g.weight / weight : room));
    sizes.set(g, h);
    room -= h;
    weight -= g.weight;
  }
  let top = 0;
  return expanded.map(group => {
    const height = sizes.get(group)!;
    const box = { group, top, height };
    top += height + gutter;
    return box;
  });
}

export type DockDrop = {
  side: Side;
  groupId: string | null;
  position: "before" | "after" | "inside";
  index?: number;
};

export function dropPosition(y: number, height: number): DockDrop["position"] {
  const edge = Math.min(84, height / 4);
  return y < edge ? "before" : y > height - edge ? "after" : "inside";
}
