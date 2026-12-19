/** The saved layout owns placement, including hidden panels and temporarily unavailable plugins. */
export type Side = "left" | "right";
export interface SidebarGroup {
  id: string;
  panels: string[];
  active: string;
  /** Most recently displaced tab, used when the active panel is moved out. */
  previous?: string;
  /** Relative height, shared with the new group when this one splits. */
  weight: number;
  /** The v1 storage key is retained. Hidden groups keep their icons but take no space. */
  collapsed: boolean;
}

export interface SidebarSide {
  open: boolean;
  width: number;
  groups: SidebarGroup[];
}

export interface SidebarLayout {
  version: 1;
  left: SidebarSide;
  right: SidebarSide;
  hidden: string[];
  pinned: string[];
}

const sides = ["left", "right"] as const;
const defaults: Record<Side, string[]> = {
  left: ["sessions", "history"],
  right: ["files", "monitor", "sender", "forward", "tmux", "agent", "adb", "mirror"],
};
const defaultWidth = { left: 268, right: 360 };
const validPanel = (id: unknown): id is string =>
  typeof id === "string" && (defaults.left.includes(id) || defaults.right.includes(id) ||
    /^plugin:[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(id));

function group(id: string, panels: string[]): SidebarGroup {
  return { id, panels, active: panels[0], weight: 1, collapsed: false };
}

export function defaultSidebarLayout(): SidebarLayout {
  return {
    version: 1,
    left: { open: true, width: defaultWidth.left, groups: [group("left", [...defaults.left])] },
    right: { open: false, width: defaultWidth.right, groups: [group("right", [...defaults.right])] },
    hidden: [],
    pinned: [],
  };
}

function widthOf(side: Side, value: unknown): number {
  // Actual available space depends on the window. Save the user's preferred width.
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(220, Math.min(4096, Math.round(value)))
    : defaultWidth[side];
}

function updateSide(layout: SidebarLayout, side: Side, patch: Partial<SidebarSide>): SidebarLayout {
  return { ...layout, [side]: { ...layout[side], ...patch } };
}

function nextId(used: Set<string>): string {
  let i = used.size;
  while (used.has("group-" + i)) i++;
  return "group-" + i;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Keep valid placements in file order, repair duplicate groups and restore missing built-ins. */
export function restoreSidebarLayout(saved: unknown): SidebarLayout {
  const src = record(saved);
  const layout = defaultSidebarLayout();
  if (src.version !== layout.version) return layout;
  const placed = new Set<string>();
  const used = new Set<string>();
  const hidden = new Set(Array.isArray(src.hidden) ? src.hidden.filter(validPanel) : []);
  for (const side of sides) {
    const dock = record(src[side]);
    const groups: SidebarGroup[] = [];
    for (const raw of Array.isArray(dock.groups) ? dock.groups : []) {
      const g = record(raw);
      if (!Array.isArray(g.panels)) continue;
      const panels = g.panels.filter((id): id is string => {
        if (!validPanel(id) || placed.has(id)) return false;
        placed.add(id);
        return true;
      });
      if (!panels.length) continue;
      const id = typeof g.id === "string" && /^[\w.-]{1,96}$/.test(g.id) && !used.has(g.id) ? g.id : nextId(used);
      used.add(id);
      const savedActive = typeof g.active === "string" && panels.includes(g.active) ? g.active : panels[0];
      const active = hidden.has(savedActive) ? panels.find((p) => !hidden.has(p)) ?? savedActive : savedActive;
      const weight = typeof g.weight === "number" && Number.isFinite(g.weight) && g.weight > 0 && g.weight <= 1e6 ? g.weight : 1;
      const previous = typeof g.previous === "string" && panels.includes(g.previous) && g.previous !== active
        ? g.previous : undefined;
      groups.push({ id, panels, active, previous, weight, collapsed: g.collapsed === true });
    }
    layout[side] = {
      groups,
      open: typeof dock.open === "boolean" ? dock.open : layout[side].open,
      width: widthOf(side, dock.width),
    };
  }
  if (Array.isArray(src.pinned)) {
    layout.pinned = [...new Set(src.pinned.filter(isDevicePanel))];
  }
  layout.hidden = [...hidden].filter((id) => placed.has(id));
  return addPanels(layout, [...defaults.left, ...defaults.right]);
}

/** Older releases stored one open flag and width per tool. Reopen the first active right-hand tool. */
export function migrateSidebarLayout(src: Record<string, unknown>): SidebarLayout {
  let layout = defaultSidebarLayout();
  if (typeof src.sidebarOpen === "boolean") layout.left.open = src.sidebarOpen;
  layout.left.width = widthOf("left", src.sidebarWidth);
  const active = ["agent", "files", "monitor", "sender", "forward", "tmux", "history"]
    .find((id) => src[id === "forward" ? "portForwardOpen" : id + "Open"] === true);
  if (!active) return layout;
  if (active === "history") layout = movePanel(layout, active, "right", null, "inside");
  const widths = record(src.panelWidths);
  layout.right.width = widthOf("right", active === "monitor" ? src.monitorWidth : widths[active === "files" ? "sftp" : active]);
  return showPanel(layout, active);
}

export function findPanel(layout: SidebarLayout, id: string): { side: Side; group: SidebarGroup } | undefined {
  for (const side of sides) {
    const found = layout[side].groups.find((g) => g.panels.includes(id));
    if (found) return { side, group: found };
  }
}

export function isPanelVisible(layout: SidebarLayout, id: string): boolean {
  const found = findPanel(layout, id);
  return !!found && layout[found.side].open && !found.group.collapsed && found.group.active === id && !layout.hidden.includes(id);
}

export function isDevicePanel(id: string): boolean {
  return id === "mirror" || id === "adb";
}

export function togglePinned(layout: SidebarLayout, id: string): SidebarLayout {
  if (!isDevicePanel(id)) return layout;
  if (layout.pinned.includes(id)) return { ...layout, pinned: layout.pinned.filter(p => p !== id) };
  return { ...layout, hidden: layout.hidden.filter(p => p !== id), pinned: [...layout.pinned, id] };
}

/** Never persist the projection. Plugins may register late or be disabled for a session. */
export function availableLayout(layout: SidebarLayout, ids: string[]): SidebarLayout {
  const visible = new Set(ids.filter((id) => !layout.hidden.includes(id)));
  const project = (dock: SidebarSide): SidebarSide => {
    const groups = dock.groups.flatMap((g) => {
      const panels = g.panels.filter((id) => visible.has(id));
      return panels.length ? [{ ...g, panels, active: visible.has(g.active) ? g.active : panels[0] }] : [];
    });
    return { ...dock, open: dock.open && groups.some(g => !g.collapsed), groups };
  };
  return { ...layout, left: project(layout.left), right: project(layout.right) };
}

/** Temporary, per-window maximization. Keep the other groups in the rail and never save this projection. */
export type SidebarZoom = Partial<Record<Side, string>>;

export function zoomLayout(layout: SidebarLayout, zoom: SidebarZoom): SidebarLayout {
  let result = layout;
  for (const side of sides) {
    const id = zoom[side];
    const dock = layout[side];
    if (!id || !dock.open || !dock.groups.some(g => g.id === id && !g.collapsed)) continue;
    result = updateSide(result, side, {
      groups: dock.groups.map(g => g.id === id || g.collapsed ? g : { ...g, collapsed: true }),
    });
  }
  return result;
}

/** Add new built-ins or newly installed plugins once, leaving saved placement intact. */
export function addPanels(layout: SidebarLayout, ids: string[]): SidebarLayout {
  const placed = new Set(sides.flatMap((side) => layout[side].groups.flatMap((g) => g.panels)));
  for (const side of sides) {
    const missing = [...new Set(ids)].filter((id) =>
      validPanel(id) && !placed.has(id) && (defaults.right.includes(id) ? "right" : "left") === side);
    if (!missing.length) continue;
    const [first, ...rest] = layout[side].groups;
    const head = first
      ? { ...first, panels: [...first.panels, ...missing], active: layout.hidden.includes(first.active) ? missing[0] : first.active }
      : group(nextId(new Set(layout.left.groups.concat(layout.right.groups).map((g) => g.id))), missing);
    layout = updateSide(layout, side, { groups: [head, ...rest] });
  }
  return layout;
}

export function showPanel(layout: SidebarLayout, id: string): SidebarLayout {
  if (isPanelVisible(layout, id)) return layout;
  const found = findPanel(layout, id);
  if (!found) return layout;
  const { side } = found;
  const groups = layout[side].groups.map(g => g === found.group
    ? { ...g, active: id, previous: g.active === id ? g.previous : g.active, collapsed: false }
    : g);
  return updateSide({ ...layout, hidden: layout.hidden.filter((p) => p !== id) }, side, { open: true, groups });
}

/** Work from the visible groups, but write to the full layout so unavailable plugins retain their slots. */
export function toggleSide(layout: SidebarLayout, side: Side, shown = layout[side]): SidebarLayout {
  const available = shown.groups.filter(g => !layout.hidden.includes(g.active));
  if (!available.length) return layout;
  // Older layouts can have every group folded. Open one on the first click.
  if (available.every(g => g.collapsed)) return showPanel(layout, available[0].active);
  return updateSide(layout, side, { open: !shown.open });
}

export function toggleGroup(layout: SidebarLayout, side: Side, groupId: string, shown = layout[side]): SidebarLayout {
  const target = shown.groups.find(g => g.id === groupId);
  if (!target || layout.hidden.includes(target.active)) return layout;
  if (!shown.open || target.collapsed) return showPanel(layout, target.active);
  const anotherOpen = shown.groups.some(g => g.id !== groupId && !g.collapsed && !layout.hidden.includes(g.active));
  // Closing the last expanded group closes its entire side. Keep that group expanded for next time.
  if (!anotherOpen) return updateSide(layout, side, { open: false });
  return updateSide(layout, side, {
    groups: layout[side].groups.map(g => g.id === groupId ? { ...g, collapsed: true } : g),
  });
}

export function togglePanel(layout: SidebarLayout, id: string, shown = layout): SidebarLayout {
  const found = findPanel(shown, id);
  return found && isPanelVisible(shown, id)
    ? toggleGroup(layout, found.side, found.group.id, shown[found.side])
    : showPanel(layout, id);
}

/** Keep the icon's slot when hiding it. Prefer its next neighbour, then the previous one. */
function replacement(g: SidebarGroup, id: string, hidden: string[]): string {
  if (id !== g.active) return g.active;
  if (g.previous && g.panels.includes(g.previous) && !hidden.includes(g.previous)) return g.previous;
  const i = g.panels.indexOf(id);
  return [...g.panels.slice(i + 1), ...g.panels.slice(0, i).reverse()].find((p) => !hidden.includes(p)) ?? id;
}

export function hidePanel(layout: SidebarLayout, id: string): SidebarLayout {
  const found = findPanel(layout, id);
  if (!found || layout.hidden.includes(id)) return layout;
  const hidden = [...layout.hidden, id];
  const { side } = found;
  const groups = layout[side].groups.map(g => g === found.group
    ? { ...g, active: replacement(g, id, hidden), previous: g.active === id || g.previous === id ? undefined : g.previous }
    : g);
  return updateSide({ ...layout, hidden }, side, {
    groups, open: layout[side].open && groups.some((g) => !g.collapsed && !hidden.includes(g.active)),
  });
}

/**
 * Insert inside a stack (index is the gap in the original array), or split it above / below.
 * Reordering an icon in place never changes the selected tab. Moving to another stack reveals it.
 */
export function movePanel(
  layout: SidebarLayout, id: string, side: Side, groupId: string | null,
  position: "before" | "after" | "inside", index?: number,
): SidebarLayout {
  const source = findPanel(layout, id);
  if (!source) return layout;
  const from = source.group;
  const target = groupId === null ? layout[side].groups[0] : layout[side].groups.find((g) => g.id === groupId);
  if (!target && groupId !== null) return layout;
  const oldIndex = from.panels.indexOf(id);
  const remaining = from.panels.filter((p) => p !== id);
  const gap = index !== undefined && Number.isInteger(index) ? Math.max(0, index) : Infinity;
  if (from === target) {
    if (!remaining.length) return layout;
    if (position === "inside") {
      const at = Math.min(remaining.length, gap > oldIndex ? gap - 1 : gap);
      if (at === oldIndex) return layout;
      remaining.splice(at, 0, id);
      return updateSide(layout, side, { groups: layout[side].groups.map((g) => g === from ? { ...g, panels: remaining } : g) });
    }
  }

  const active = replacement(from, id, layout.hidden);
  const trimmed = {
    ...from, panels: remaining, active: active === id ? remaining[0] : active,
    previous: from.active === id || from.previous === id ? undefined : from.previous,
  };
  const original = layout[source.side].groups;
  const sourceGroups = original.flatMap((g) => g !== from ? [g] : remaining.length ? [trimmed] : []);
  // When a whole stack leaves the dock, return its space to an adjacent stack.
  if (!remaining.length && source.side !== side && sourceGroups.length) {
    const neighbour = Math.min(original.indexOf(from), sourceGroups.length - 1);
    const g = sourceGroups[neighbour];
    sourceGroups[neighbour] = { ...g, weight: g.weight + from.weight };
  }
  const next = updateSide(layout, source.side, {
    groups: sourceGroups,
    open: layout[source.side].open && sourceGroups.some((g) => !g.collapsed && !layout.hidden.includes(g.active)),
  });
  const groups = [...next[side].groups];
  const at = groups.findIndex((g) => g.id === target?.id);
  if (target && position === "inside") {
    const panels = [...target.panels];
    panels.splice(gap, 0, id);
    const merged = !remaining.length && source.side === side;
    groups[at] = { ...target, active: id, previous: target.active, panels, collapsed: false, weight: target.weight + (merged ? from.weight : 0) };
  } else {
    const singleton = !remaining.length;
    const newId = singleton ? from.id : nextId(new Set(layout.left.groups.concat(layout.right.groups).map((g) => g.id)));
    const added = group(newId, [id]);
    if (target) {
      if (singleton && side === source.side) {
        added.weight = from.weight;
      } else {
        added.weight = groups[at].weight / 2;
        groups[at] = { ...groups[at], weight: added.weight };
      }
    }
    groups.splice(target ? at + Number(position === "after") : 0, 0, added);
  }
  return updateSide({ ...next, hidden: layout.hidden.filter((p) => p !== id) }, side, { open: true, groups });
}

/** Reorder complete stacks without changing their selected panels or relative heights. */
export function swapGroups(layout: SidebarLayout, side: Side, firstId: string, secondId: string): SidebarLayout {
  const groups = [...layout[side].groups];
  const a = groups.findIndex(g => g.id === firstId);
  const b = groups.findIndex(g => g.id === secondId);
  if (a < 0 || b < 0 || a === b) return layout;
  [groups[a], groups[b]] = [groups[b], groups[a]];
  return updateSide(layout, side, { groups });
}

export function setSideWidth(layout: SidebarLayout, side: Side, width: number): SidebarLayout {
  if (!Number.isFinite(width)) return layout;
  return updateSide(layout, side, { width: widthOf(side, Math.max(1, width)) });
}

export function resizeGroups(
  layout: SidebarLayout, side: Side, firstId: string, secondId: string, fraction: number,
): SidebarLayout {
  const { groups } = layout[side];
  const first = groups.find((g) => g.id === firstId);
  const second = groups.find((g) => g.id === secondId);
  if (!first || !second || first === second || first.collapsed || second.collapsed || !Number.isFinite(fraction)) return layout;
  const total = first.weight + second.weight;
  const share = Math.min(0.99, Math.max(0.01, fraction));
  return updateSide(layout, side, {
    groups: groups.map((g) => g === first || g === second ? { ...g, weight: total * (g === first ? share : 1 - share) } : g),
  });
}
