import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { findPanel, type Side, type SidebarLayout, type SidebarZoom } from "../../utils/sidebarLayout";
import { sides } from "../../utils/sidebarGeometry";

/** Zoom is local to this window. Never replace saved heights or group visibility to maximize a panel. */
export function useSidebarZoom(saved: SidebarLayout) {
  const [zoom, setZoom] = useState<SidebarZoom>({});
  const previous = useRef(saved);
  const toggleZoom = (side: Side, id: string) => {
    setZoom(cur => ({ ...cur, [side]: cur[side] === id ? undefined : id }));
  };
  const reveal = useCallback((id: string) => {
    const slot = findPanel(saved, id);
    if (!slot) return;
    const { side, group } = slot;
    setZoom(cur => cur[side] && cur[side] !== group.id ? { ...cur, [side]: undefined } : cur);
  }, [saved]);

  // A split, move, hide or reset must show its result. Switching tabs within the same stack,
  // resizing either sidebar, or editing the opposite side does not end maximization.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = saved;
    for (const side of sides) {
      const groups = saved[side].groups;
      const old = before[side].groups;
      const iconsChanged = before.hidden !== saved.hidden && groups.some(g =>
        g.panels.some(id => before.hidden.includes(id) !== saved.hidden.includes(id))
      );
      if (groups === old && !iconsChanged) continue;
      if (iconsChanged || groups.length !== old.length || groups.some((g, i) =>
        g.panels !== old[i].panels || g.collapsed !== old[i].collapsed || g.id !== old[i].id
      )) {
        setZoom(cur => cur[side] ? { ...cur, [side]: undefined } : cur);
      }
    }
  }, [saved]);
  return { zoom, toggleZoom, reveal };
}
