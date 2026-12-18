import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";

/** Only the tab track scrolls. The add button and overflow controls stay within the pane. */
export const ApiTabStrip: React.FC<{
  active: string;
  onNew?: () => void;
  children: React.ReactNode;
}> = ({ active, onNew, children }) => {
  const { t } = useTranslation();
  const count = React.Children.count(children);
  const area = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false });

  useLayoutEffect(() => {
    const box = area.current!;
    const view = viewport.current!;
    const row = track.current!;
    const measure = () => {
      // Measure against the space without arrows so showing them can't keep them visible.
      const overflow = box.clientWidth > 0 && row.scrollWidth > box.clientWidth + 1;
      const left = view.scrollLeft > 0.5;
      const right = view.scrollLeft + view.clientWidth < view.scrollWidth - 0.5;
      setEdges((old) => old.overflow === overflow && old.left === left && old.right === right ? old : { overflow, left, right });
    };
    const reveal = () => {
      const tab = row.querySelector<HTMLElement>(".db-tab.active");
      if (tab && view.clientWidth) {
        const bounds = view.getBoundingClientRect();
        const rect = tab.getBoundingClientRect();
        if (rect.left < bounds.left || rect.width > bounds.width) view.scrollLeft += rect.left - bounds.left;
        else if (rect.right > bounds.right) view.scrollLeft += rect.right - bounds.right;
      }
      measure();
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || view.scrollWidth <= view.clientWidth) return;
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? view.clientWidth : 1;
      event.preventDefault();
      view.scrollLeft += event.deltaY * unit;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(box);
    resize.observe(view);
    resize.observe(row);
    window.addEventListener("resize", reveal);
    view.addEventListener("scroll", measure);
    view.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", reveal);
      view.removeEventListener("scroll", measure);
      view.removeEventListener("wheel", wheel);
    };
  }, [active, count, edges.overflow]);

  const arrow = (left: boolean) => {
    const Icon = left ? ChevronLeft : ChevronRight;
    const label = t(left ? "apiUx.tabs.scrollLeft" : "apiUx.tabs.scrollRight");
    return (
      <button type="button" className="btn-ghost api-tab-arrow" title={label} aria-label={label}
        disabled={left ? !edges.left : !edges.right}
        onClick={() => {
          const view = viewport.current!;
          view.scrollBy({ left: (left ? -1 : 1) * Math.max(80, view.clientWidth * 0.75) });
        }}
      >
        <Icon size={14} />
      </button>
    );
  };

  return (
    <div className="db-tabs api-tab-strip">
      <div className={edges.overflow ? "api-tab-area overflowing" : "api-tab-area"} ref={area}>
        {edges.overflow && arrow(true)}
        <div className="api-tab-viewport" ref={viewport}>
          <div className="api-tab-track" ref={track}>{children}</div>
        </div>
        {edges.overflow && arrow(false)}
      </div>
      {onNew && (
        <button type="button" className="btn-ghost btn-xs db-tab-new" title={`${t("api.tree.newHttp")} (Ctrl+T)`} aria-label={t("api.tree.newHttp")} aria-keyshortcuts="Control+T" onClick={onNew}>
          <Plus size={13} />
        </button>
      )}
    </div>
  );
};
