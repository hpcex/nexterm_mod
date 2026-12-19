import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { dropPosition, type DockDrop } from "../../utils/sidebarGeometry";
import { movePanel, type Side, type SidebarLayout } from "../../utils/sidebarLayout";

export type EditLayout = (change: (layout: SidebarLayout) => SidebarLayout) => void;

interface Marker {
  target: DockDrop;
  rect: { left: number; top: number; width: number; height: number };
}

function dropAt(layout: SidebarLayout, x: number, y: number): Marker | undefined {
  const el = document.elementFromPoint(x, y);
  const area = el?.closest<HTMLElement>("[data-dock-side]");
  if (!area) return;
  const side = area.dataset.dockSide as Side;
  const rect = area.getBoundingClientRect();
  const groupId = area.dataset.dockGroup;
  if (groupId) {
    const position = dropPosition(y - rect.top, rect.height);
    const height = position === "inside" ? rect.height : rect.height / 2;
    return {
      target: { side, groupId, position },
      rect: { left: rect.left, width: rect.width, top: position === "after" ? rect.top + height : rect.top, height },
    };
  }
  const buttons = Array.from(area.querySelectorAll<HTMLElement>("[data-dock-icon]"));
  const hit = el?.closest<HTMLElement>("[data-dock-icon]") ??
    buttons.find(btn => btn.getBoundingClientRect().bottom > y) ?? buttons[buttons.length - 1];
  if (!hit) {
    const {left, top, width, height} = rect;
    return { target: { side, groupId: null, position: "inside" }, rect: { left, top, width, height } };
  }
  const id = hit.dataset.dockIcon!;
  const group = layout[side].groups.find(g => g.panels.includes(id));
  if (!group) return;
  const button = hit.getBoundingClientRect();
  const after = y > button.top + button.height / 2;
  return {
    target: { side, groupId: group.id, position: "inside", index: group.panels.indexOf(id) + Number(after) },
    rect: { left: button.left, top: after ? button.bottom : button.top - 2, width: button.width, height: 2 },
  };
}

/** Capture only sidebar handles. Session, file and tab drags use their existing native dataTransfer routes. */
export function useDockDrag(layout: SidebarLayout, edit: EditLayout) {
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; marker?: Marker }>();
  const cleanup = useRef<() => void>();
  useEffect(() => () => cleanup.current?.(), []);
  const suppress = useRef(false);

  const track = (e: ReactPointerEvent, move: (ev: PointerEvent) => void, end?: (ev: PointerEvent) => void) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    cleanup.current?.();
    const el = e.currentTarget;
    const pointer = e.pointerId;
    el.setPointerCapture(pointer);
    const finish = () => {
      window.removeEventListener("pointermove", moving);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      window.removeEventListener("keydown", key, true);
      el.removeEventListener("lostpointercapture", finish);
      if (el.hasPointerCapture(pointer)) el.releasePointerCapture(pointer);
      cleanup.current = undefined;
      setDrag(undefined);
    };
    const moving = (ev: PointerEvent) => { if (ev.pointerId === pointer) move(ev); };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      end?.(ev);
      finish();
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish();
    };
    cleanup.current = finish;
    window.addEventListener("pointermove", moving);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    window.addEventListener("keydown", key, true);
    el.addEventListener("lostpointercapture", finish);
  };

  const start = (e: ReactPointerEvent, id: string) => {
    const { clientX, clientY } = e;
    suppress.current = false;
    track(e, ev => {
      if (!suppress.current && Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < 5) return;
      suppress.current = true;
      const { clientX: x, clientY: y } = ev;
      setDrag({ id, x, y, marker: dropAt(layout, x, y) });
    }, ev => {
      if (!suppress.current) return;
      const target = dropAt(layout, ev.clientX, ev.clientY)?.target;
      if (target) edit(cur => movePanel(cur, id, target.side, target.groupId, target.position, target.index));
    });
  };
  return { drag, start, track, suppress };
}
