import React, { useEffect, useRef, useState } from "react";

/**
 * App-wide replacement for native `title` tooltips.
 *
 * WebView2's own tooltip is unreliable: once it is dismissed (or the hovered element is
 * re-rendered while polling updates the panel) it will not show again until the pointer
 * leaves and re-enters the element. This delegates on `document`: the `title` of the element
 * under the pointer is moved to `data-tip` (which suppresses the native one) and shown in a
 * floating box, re-evaluated on every pointer move so re-renders cannot lose it.
 */
const SHOW_DELAY_MS = 350;
const MARGIN = 8;

interface Tip {
  text: string;
  x: number;
  y: number;
}

function findTipHost(start: EventTarget | null): HTMLElement | null {
  let el = start instanceof Element ? (start as HTMLElement) : null;
  while (el && el !== document.body) {
    if (el.hasAttribute("title") || el.hasAttribute("data-tip")) return el;
    el = el.parentElement;
  }
  return null;
}

/** Take over the element's title: keep the text in data-tip and drop the native tooltip. */
function claimTitle(el: HTMLElement): string {
  const title = el.getAttribute("title");
  if (title != null) {
    el.removeAttribute("title");
    if (title.trim()) el.setAttribute("data-tip", title);
    else el.removeAttribute("data-tip");
  }
  return el.getAttribute("data-tip") ?? "";
}

export const TitleTooltip: React.FC = () => {
  const [tip, setTip] = useState<Tip | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    let host: HTMLElement | null = null;
    let timer: number | null = null;
    let last = { x: 0, y: 0 };

    const clearTimer = () => {
      if (timer != null) window.clearTimeout(timer);
      timer = null;
    };
    const hide = () => {
      clearTimer();
      host = null;
      setTip(null);
      setPos(null);
    };
    const showSoon = (el: HTMLElement) => {
      clearTimer();
      timer = window.setTimeout(() => {
        timer = null;
        const text = el.isConnected ? el.getAttribute("data-tip") ?? "" : "";
        if (!text) return;
        setTip({ text, x: last.x, y: last.y });
      }, SHOW_DELAY_MS);
    };

    const onMove = (e: PointerEvent) => {
      last = { x: e.clientX, y: e.clientY };
      const el = findTipHost(e.target);
      if (!el) {
        if (host) hide();
        return;
      }
      const text = claimTitle(el);
      if (!text) {
        if (host) hide();
        return;
      }
      if (el !== host) {
        // Entered another element.
        setTip(null);
        setPos(null);
        host = el;
        showSoon(el);
      } else if (!timer) {
        // Same element, tip already shown (or dismissed): keep it; follow a changed text.
        setTip((cur) => (cur && cur.text !== text ? { ...cur, text } : cur));
      }
    };
    const onDown = () => hide();
    const onLeave = (e: MouseEvent) => {
      if (!e.relatedTarget) hide();
    };

    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("wheel", onDown, true);
    document.addEventListener("keydown", onDown, true);
    document.addEventListener("mouseout", onLeave, true);
    window.addEventListener("blur", hide);
    return () => {
      clearTimer();
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("wheel", onDown, true);
      document.removeEventListener("keydown", onDown, true);
      document.removeEventListener("mouseout", onLeave, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // Place the box near the pointer, flipped to stay inside the window.
  useEffect(() => {
    if (!tip || !boxRef.current) return;
    const r = boxRef.current.getBoundingClientRect();
    let left = tip.x + 12;
    let top = tip.y + 18;
    if (left + r.width + MARGIN > window.innerWidth) left = Math.max(MARGIN, window.innerWidth - r.width - MARGIN);
    if (top + r.height + MARGIN > window.innerHeight) top = Math.max(MARGIN, tip.y - r.height - 10);
    setPos({ left, top });
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={boxRef}
      className="title-tooltip"
      role="tooltip"
      style={{ left: pos?.left ?? tip.x + 12, top: pos?.top ?? tip.y + 18, visibility: pos ? "visible" : "hidden" }}
    >
      {tip.text}
    </div>
  );
};
