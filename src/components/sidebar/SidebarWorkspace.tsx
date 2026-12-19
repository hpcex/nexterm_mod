import React, { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity, ArrowRightLeft, Bot, Boxes,
  Ellipsis, FolderOpen, History, Layers, PanelsTopLeft, Puzzle, Send, Smartphone, type LucideIcon,
} from "lucide-react";
import { useContextMenu, type MenuItem } from "../ContextMenu";
import { usePluginActivity } from "../StatusPlugins";
import {
  addPanels, defaultSidebarLayout, findPanel, hidePanel, isDevicePanel, togglePinned, movePanel, resizeGroups, setSideWidth, showPanel, swapGroups,
  type Side, type SidebarGroup, type SidebarLayout, type SidebarZoom,
} from "../../utils/sidebarLayout";
import { dockWidths, groupBoxes, gutter, opposite, railWidth, sides, type GroupBox } from "../../utils/sidebarGeometry";
import { DockHeaderContext } from "./DockHeader";
import { useDockDrag, type EditLayout } from "./useDockDrag";

export const builtinPanels = {
  sessions: [PanelsTopLeft, "sidebar.title", "view.toggleSidebar"],
  history: [History, "history.title", "view.history"],
  files: [FolderOpen, "sftp.title", "view.files"],
  monitor: [Activity, "monitor.title", "view.serverMonitor"],
  sender: [Send, "sender.title", "view.sender"],
  forward: [ArrowRightLeft, "forward.title", "view.portForward"],
  tmux: [Layers, "tmux.title", "terminal.tmux"],
  agent: [Bot, "hub.title", "view.agentHistory"],
  adb: [Boxes, "adbPanel.title", "adb.apps"],
  mirror: [Smartphone, "mirror.title", "adb.mirror"],
} as const;

export type BuiltinPanel = keyof typeof builtinPanels;
export type PanelContent = Record<BuiltinPanel, (visible: boolean) => React.ReactNode>;
type Panel = { title: string; Icon: LucideIcon; shortcut?: string };
type Badge = "crit" | "warn" | "busy" | "recording" | "";

interface Props {
  /** Raw persisted state and its current projection (excluding missing plugins/hidden icons). */
  saved: SidebarLayout;
  layout: SidebarLayout;
  zoom: SidebarZoom;
  toggleZoom: (side: Side, groupId: string) => void;
  edit: EditLayout;
  toggle: (id: string) => void;
  plugins: {id: string; title: string}[];
  mainWindow: boolean;
  suppressed: boolean;
  keymap: Record<string,string>;
  badges: Partial<Record<BuiltinPanel, Badge>>;
  panels: PanelContent;
  pluginPanel: (id: string) => React.ReactNode;
  children: React.ReactNode;
}

// This host stays in a single flat keyed list. Only geometry changes, even for cross-dock moves.
function PanelHost({visible, render, ...props}: React.HTMLAttributes<HTMLDivElement> & {
  visible: boolean; render: () => React.ReactNode;
}) {
  const mounted = useRef(false);
  useLayoutEffect(() => { if (visible) mounted.current = true; }, [visible]);
  if (!mounted.current && !visible) return null;
  return <div {...props} hidden={!visible}>{render()}</div>;
}

export function SidebarWorkspace({saved, layout, zoom, toggleZoom, edit, toggle, plugins, mainWindow, suppressed, keymap,
  badges, panels, pluginPanel, children}: Props) {
  const { t } = useTranslation();
  const menu = useContextMenu();
  const body = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  useLayoutEffect(() => {
    const el = body.current!;
    const observer = new ResizeObserver(entries => {
      const {width, height} = entries[0].contentRect;
      setSize({width, height});
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const { drag, start, track, suppress } = useDockDrag(saved, edit);
  const catalog = new Map<string,Panel>();
  for (const id of Object.keys(builtinPanels) as BuiltinPanel[]) {
    const [Icon, title, action] = builtinPanels[id];
    catalog.set(id, {Icon, title: t(title), shortcut: keymap[action]});
  }
  for (const p of plugins) catalog.set(p.id, { title: p.title, Icon: Puzzle });
  const pluginActivity = usePluginActivity();
  const hasRail = (s: Side) => layout[s].groups.length > 0 ||
    (s === "left" && ((mainWindow && !!pluginActivity) || !layout.right.groups.length));
  const widths = dockWidths(layout, size.width, sides.filter(hasRail).length);
  const boxes = { left: groupBoxes(layout.left.groups, size.height), right: groupBoxes(layout.right.groups, size.height) };
  const sideName = (s: Side) => t("dock." + s);
  const title = (id: string) => catalog.get(id)?.title ?? id;
  const canMaximize = (side: Side, group: SidebarGroup) =>
    boxes[side].some(box => box.group === group) && (zoom[side] === group.id || boxes[side].length > 1);
  const badge = (id: string) => badges[id as BuiltinPanel];
  const reset = () => edit(() => addPanels(defaultSidebarLayout(), plugins.map(p => p.id)));
  const toggleIcon = (id: string) => edit(cur => {
    if (findPanel(layout, id)) return hidePanel(cur, id);
    if (isDevicePanel(id) && !cur.pinned.includes(id)) cur = togglePinned(cur, id);
    return showPanel(cur, id);
  });
  const iconMenu = (): MenuItem[] => [
    ...Array.from(catalog, ([id, panel]) => ({
      label: panel.title, checked: !!findPanel(layout, id), onClick: () => toggleIcon(id),
      disabled: Boolean(badge(id)) && !saved.hidden.includes(id),
    })),
    {type: "separator"},
    {label: t("actions.view.resetSidebars"), onClick: reset},
  ];
  const across = (id: string, side: Side) => {
    const dest = opposite(side);
    edit(cur => movePanel(cur, id, dest, layout[dest].groups[0]?.id ?? null, "inside"));
  };

  const panelMenu = (id: string, side: Side, group: SidebarGroup): MenuItem[] => {
    const dest = opposite(side);
    const move = (target: SidebarGroup, position: "before" | "after" | "inside", index?: number) =>
      () => edit(cur => movePanel(cur, id, side, target.id, position, index));
    const order = group.panels.indexOf(id);
    const raw = findPanel(saved, id)?.group.panels ?? group.panels;
    const groups = layout[side].groups;
    const others = groups.filter(g => g !== group);
    const swap = (step: number): MenuItem => {
      const adjacent = groups[groups.indexOf(group) + step];
      return {
        label: t(step < 0 ? "dock.groupUp" : "dock.groupDown"),
        disabled: !adjacent,
        onClick: () => edit(cur => swapGroups(cur, side, group.id, adjacent.id)),
      };
    };
    return [
      ...(canMaximize(side, group) ? [{
        label: t(zoom[side] === group.id ? "dock.restore" : "dock.maximize"),
        onClick: () => toggleZoom(side, group.id),
      }] : []),
      {label: t("dock.move", {side:sideName(dest)}), onClick: () => across(id,side)},
      {label: t("dock.above"), disabled: group.panels.length === 1, onClick: move(group, "before")},
      {label: t("dock.below"), disabled: group.panels.length === 1, onClick: move(group, "after")},
      ...(others.length ? [swap(-1), swap(1)] : []),
      ...others.map(g => ({label: t("dock.join", {title: title(g.active)}), onClick: move(g, "inside")})),
      {type:"separator"},
      {label: t("dock.up"), disabled: order < 1, onClick: move(group, "inside", raw.indexOf(group.panels[order-1]))},
      {label: t("dock.down"), disabled: order === group.panels.length-1, onClick: move(group, "inside", raw.indexOf(group.panels[order+1])+1)},
      {type:"separator"},
      ...(isDevicePanel(id) ? [{
        label: t("dock.pin"), checked: saved.pinned.includes(id),
        onClick: () => edit(cur => togglePinned(cur, id)),
      }] : []),
      {label: t("dock.hide"), disabled: Boolean(badge(id)), onClick: () => toggleIcon(id)},
      {label: t("dock.manage"), children: iconMenu()},
    ];
  };

  const rail = (side: Side) => {
    const dock = layout[side];
    return <nav key={side} className={"dock-rail dock-" + side} data-dock-side={side}
      aria-label={sideName(side)} hidden={suppressed || (!hasRail(side) && !drag)}
      data-empty={!hasRail(side)} onContextMenu={e => menu(e, iconMenu())}>
      <div className="dock-icons">
        {dock.groups.map(group => <div key={group.id} role="group" aria-label={title(group.active)}
          className="dock-stack" data-drop-target={drag?.marker?.target.groupId === group.id || undefined}>
          {group.panels.map(id => {
            const {Icon, title, shortcut} = catalog.get(id)!;
            const status = badge(id);
            const active = dock.open && !group.collapsed && group.active === id;
            const tip = [title, shortcut && "(" + shortcut + ")", status && t("dock." + status)].filter(Boolean).join(" ");
            return <button key={id} type="button" className="dock-icon" data-dock-icon={id} title={tip + " · " + t("dock.drag")}
              aria-pressed={active} aria-label={tip} onPointerDown={e => start(e,id)}
              onClick={e => { if (!e.detail || !suppress.current) toggle(id); }}
              onContextMenu={e => { e.stopPropagation(); menu(e, panelMenu(id,side,group)); }}>
              <Icon size={18} strokeWidth={1.7}/>
              {status && <span className={"dock-badge " + status}/>}
            </button>;
          })}
        </div>)}
        {side === "left" && mainWindow && pluginActivity}
      </div>
      <button className="dock-icon" type="button" title={t("dock.manage")} aria-label={t("dock.manage")}
        onClick={e => menu(e, iconMenu())}><Ellipsis size={17}/></button>
    </nav>;
  };

  const resizeWidth = (side: Side) => <div className="dock-width" key={side + "-width"} hidden={suppressed || !layout[side].open}
    style={{gridColumn: side === "left" ? 3 : 5}} data-dock-width={side}
    title={t("dock.width")} onDoubleClick={() => edit(cur => setSideWidth(cur,side,defaultSidebarLayout()[side].width))}
    onPointerDown={e => {
      const max = widths.budget - widths[opposite(side)];
      track(e, ev => {
        const width = Math.min(max, widths[side] + (ev.clientX - e.clientX) * (side === "left" ? 1 : -1));
        edit(cur => {
          const other = opposite(side);
          const normalized = layout[other].open && widths[other] !== layout[other].width
            ? setSideWidth(cur,other,widths[other]) : cur;
          return setSideWidth(normalized, side, width);
        });
      });
    }}/>;

  const groupStyle = (side: Side, box: GroupBox): React.CSSProperties => ({
    gridColumn: side === "left" ? 2 : 6, marginTop: box.top, height: box.height,
  });
  const groups = (side: Side) => {
    if (suppressed || !layout[side].open) return;
    const rows = boxes[side];
    return rows.slice(0, -1).map((box, i) => {
      const {group} = box;
      const next = rows[i + 1];
      const resize = (fraction: number) => edit(cur => resizeGroups(cur, side, group.id, next.group.id, fraction));
      return <div key={group.id} className="dock-height" data-dock-height={group.id}
        style={{...groupStyle(side,box), marginTop: box.top + box.height, height:gutter}}
        title={t("dock.height")} onDoubleClick={() => resize(0.5)}
        onPointerDown={e => track(e, ev => {
          const total = box.height + next.height;
          const min = Math.min(112, total/2);
          resize(Math.max(min, Math.min(total-min, box.height + ev.clientY - e.clientY)) / total);
        })}/>;
    });
  };

  const host = (id: string) => {
    const found = findPanel(layout, id);
    const side = found?.side ?? "left";
    const group = found?.group;
    const box = boxes[side].find(b => b.group === group);
    const visible = !!(box && !suppressed && layout[side].open && group?.active === id);
    const maximized = !!group && zoom[side] === group.id;
    return <PanelHost key={id} className="sidebar-content" data-dock-panel={id}
      data-dock-side={side} data-dock-group={group?.id} style={box ? groupStyle(side,box) : undefined}
      visible={visible}
      render={() => (
        <DockHeaderContext.Provider value={visible && group ? {
          title: title(id),
          maximized,
          toggleMaximize: canMaximize(side, group) ? () => toggleZoom(side, group.id) : undefined,
          options: () => panelMenu(id, side, group),
          hide: () => toggle(id),
          drag: e => start(e, id),
        } : null}>
          {id.startsWith("plugin:") ? pluginPanel(id) : panels[id as BuiltinPanel](visible)}
        </DockHeaderContext.Provider>
      )}
    />;
  };
  const col = (side: Side) => [
    hasRail(side) ? railWidth : 0, widths[side], layout[side].open ? gutter : 0,
  ].map(w => (suppressed ? 0 : w) + "px");
  const gridTemplateColumns = [...col("left"),"minmax(0,1fr)",...col("right").reverse()].join(" ");
  const mark = drag?.marker;
  return <div ref={body} className={"main-body dock-workspace" + (drag ? " dock-dragging" : "")} style={{gridTemplateColumns}}>
    {sides.map(side => <React.Fragment key={side}>
      {rail(side)}
      {resizeWidth(side)}
      {groups(side)}
    </React.Fragment>)}
    {children}
    {Array.from(catalog.keys(),host)}
    {drag && <>
      {mark && <div className="dock-preview" style={mark.rect}/>}
      <div className="dock-ghost" style={{left: Math.min(drag.x + 14, window.innerWidth - 226), top: Math.min(drag.y + 14, window.innerHeight - 40)}}>
        {title(drag.id)} {mark && " · " + t("dock." + mark.target.position)}
      </div>
    </>}
  </div>;
}
