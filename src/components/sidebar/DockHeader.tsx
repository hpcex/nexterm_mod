import { createContext, useContext, type ReactNode, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Ellipsis, Minimize2, X } from "lucide-react";
import { useContextMenu, type MenuItem } from "../ContextMenu";

interface HeaderActions {
  title: string;
  maximized: boolean;
  toggleMaximize?: () => void;
  options: () => MenuItem[];
  hide: () => void;
  drag: (e: PointerEvent) => void;
}

export const DockHeaderContext = createContext<HeaderActions | null>(null);

/** Each tool supplies only its title and its own actions. Layout controls behave alike in every panel. */
export function DockHeader({ title, children, items = [] }: {
  title?: string;
  children?: ReactNode;
  items?: MenuItem[];
}) {
  const { t } = useTranslation();
  const menu = useContextMenu();
  const dock = useContext(DockHeaderContext);
  if (!dock) return null;
  const { maximized, toggleMaximize } = dock;
  const label = title ?? dock.title;
  const zoom = t(maximized ? "dock.restore" : "dock.maximize");
  const options = () => items.length ? [...items, {type: "separator"} as const, ...dock.options()] : dock.options();
  const interactive = (target: EventTarget) => target instanceof Element && target.closest("button,select,input,a");
  const hide = t("dock.hideGroup", {title: dock.title});
  return (
    <div className="side-panel-header"
      onPointerDown={e => { if (!interactive(e.target)) dock.drag(e); }}
      onDoubleClick={e => { if (!interactive(e.target)) toggleMaximize?.(); }}
      onContextMenu={e => { if (!interactive(e.target)) menu(e, options()); }}>
      <span className="dock-title" title={toggleMaximize ? t("dock.doubleClick", {title: label, action: zoom}) : label}>
        {label}
      </span>
      {children}
      <div className="dock-tools">
        {maximized && <button className="icon-btn-xs dock-restore" type="button" title={zoom} aria-label={zoom} onClick={toggleMaximize}>
          <Minimize2 size={13}/>
        </button>}
        <button type="button" className="icon-btn-xs" title={t("dock.options")} aria-label={t("dock.options")}
          aria-haspopup="menu" onClick={e => menu(e, options())}><Ellipsis size={14}/></button>
        <button type="button" className="icon-btn-xs" title={hide} aria-label={hide} onClick={dock.hide}>
          <X size={13}/>
        </button>
      </div>
    </div>
  );
}
