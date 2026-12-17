import { DockHeader } from "./sidebar/DockHeader";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Edit2,
  Folder,
  FolderPlus,
  History,
  KeyRound,
  LayoutList,
  Pin,
  Play,
  Plus,
  Save,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import {
  buildSessionTree,
  frequentSessions,
  groupNameError,
  isInGroupPath,
  normalizeGroupPath,
  parentGroup,
  renamedGroupPath,
  setSessionFrequent,
  type SessionSortMode,
  type SessionTreeNode,
  type SessionUsage,
} from "../utils/sessionTree";
import { allGroupPaths, siblingsAfterDrop, type SessionFolders } from "../utils/sessionFolders";
import type { SessionConfig, SessionSections } from "../types/domain";
import { QuickIcon } from "./QuickIcon";
import { IconPickerDialog } from "./IconPicker";
import { ProtocolBadge } from "./ProtocolBadge";
import { NodeMark } from "./NodeMark";
import { sessionTargetSummary } from "../utils/sessionSummary";
import { compactMenu, useContextMenu } from "./ContextMenu";
import { SESSION_MIME } from "./TabBar";
import { PluginSessionSources } from "./PluginSessions";
import { AdbDeviceSource } from "./AdbDevices";
import { plugins } from "../plugins/platform";

/** Drag data of a sidebar folder (only the sidebar takes it). */
const GROUP_MIME = "application/x-nexterm-group";

type DragSource = { kind: "session"; id: string } | { kind: "folder"; path: string };
type DropPos = "before" | "after" | "into";

/** Tabs of a saved session open in this window: how many, and the best status among them. */
export interface SessionOpenState {
  count: number;
  status: "connected" | "connecting" | "error" | "disconnected";
}

interface SessionSidebarProps {
  visible?: boolean;
  sessions: SessionConfig[];
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  /** Open a new connection of the session. */
  onOpenSession: (session: SessionConfig) => void;
  /** Bring up the session's open tab. */
  onFocusSession: (session: SessionConfig) => void;
  onFocusPluginSession: (key: string) => boolean;
  openState: Record<string, SessionOpenState>;
  /** Saved sessions, most recently opened first. */
  recentIds: string[];
  sections?: SessionSections;
  onChangeSections: (sections: SessionSections) => void;
  quickHistory: string[];
  onQuickConnect: (raw: string) => void;
  /** Open the session editor prefilled from a quick connect address, to save it as a new session. */
  onSaveQuickConnect: (raw: string) => void;
  /** Drop an address from the quick connect history. */
  onForgetQuickConnect: (raw: string) => void;
  collapsedPaths: string[];
  setCollapsedPaths: React.Dispatch<React.SetStateAction<string[]>>;
  recentOpen: boolean;
  onToggleRecent: () => void;
  frequentOpen?: boolean;
  onToggleFrequent?: () => void;
  onOpenInSplit: (session: SessionConfig) => void;
  /** SSH sessions: open an SFTP file manager tab with the same login. */
  onOpenFilesTab?: (session: SessionConfig) => void;
  /** SSH sessions: an API draft going through the session. */
  onDebugApi?: (session: SessionConfig) => void;
  /** SSH sessions: the session editor with a new API session going through the session. */
  onNewApiSession?: (session: SessionConfig) => void;
  onCreateSession: () => void;
  onEditSession: (session: SessionConfig) => void;
  /** Open the session form prefilled with `session`, as a new session (ADB devices). */
  onNewSessionFrom?: (session: SessionConfig) => void;
  /** Mirror the screen of a device in the ADB device list. */
  onAdbMirror?: (serial: string, label: string) => void;
  onDuplicateSession: (session: SessionConfig) => void;
  onDeleteSession: (session: SessionConfig) => void;
  onOpenManager: () => void;
  onOpenCredentials: () => void;
  sortMode: SessionSortMode;
  usage: SessionUsage;
  onChangeSort: (mode: SessionSortMode) => void;
  /** Show action buttons when hovering over a session row (default true). */
  showHoverActions?: boolean;
  /** Group menu: new session in the group. */
  onNewSessionInGroup?: (group: string) => void;
  /** Rename: move group `from` (with its subgroups) to `to`; false when it did not happen. */
  onRelocateGroup?: (from: string, to: string) => Promise<boolean>;
  /** Group menu: pick another parent for the group. */
  onMoveGroup?: (group: string) => void;
  /** Group menu: drop the group, its sessions and subgroups move up one level. */
  onDissolveGroup?: (group: string) => void;
  /** Group menu: delete the group with its sessions. */
  onDeleteGroup?: (group: string) => void;
  /** Created folders, folder order and icons (`settings.sessionFolders`). */
  folders?: SessionFolders;
  /** New (empty) folder at `path`. */
  onCreateGroup?: (path: string) => void;
  /** Folder icon; undefined: the default folder icon. */
  onSetGroupIcon?: (path: string, icon: string | undefined) => void;
  /** Session icon; undefined: the protocol mark. */
  onSetSessionIcon?: (session: SessionConfig, icon: string | undefined) => void;
  /** Dragged session: into `group`, before / after `anchor` or at the end of the group. */
  onMoveSession?: (id: string, group: string, anchor?: { id: string; after: boolean }) => void;
  /**
   * Dragged folder: under `parent` ("" = top level); `order` is its new level (folder paths
   * after the move) when dropped before / after another folder. false when it did not happen.
   */
  onPlaceGroup?: (path: string, parent: string, order?: string[]) => Promise<boolean>;
}

const EMPTY_FOLDERS: SessionFolders = {};
const DEFAULT_SECTIONS: SessionSections = {};

const SORT_MODES: SessionSortMode[] = ["default", "name", "recent", "frequent"];

export const SessionSidebar: React.FC<SessionSidebarProps> = ({
  visible = true,
  sessions,
  selectedSessionId,
  onSelectSession,
  onOpenSession,
  onFocusSession,
  onFocusPluginSession,
  openState,
  recentIds,
  sections: savedSections,
  onChangeSections,
  quickHistory,
  onQuickConnect,
  onSaveQuickConnect,
  onForgetQuickConnect,
  collapsedPaths,
  setCollapsedPaths,
  recentOpen,
  onToggleRecent,
  frequentOpen = true,
  onToggleFrequent,
  onOpenInSplit,
  onOpenFilesTab,
  onDebugApi,
  onNewApiSession,
  onCreateSession,
  onEditSession,
  onNewSessionFrom,
  onAdbMirror,
  onDuplicateSession,
  onDeleteSession,
  onOpenManager,
  onOpenCredentials,
  sortMode,
  usage,
  onChangeSort,
  showHoverActions = true,
  onNewSessionInGroup,
  onRelocateGroup,
  onMoveGroup,
  onDissolveGroup,
  onDeleteGroup,
  folders = EMPTY_FOLDERS,
  onCreateGroup,
  onSetGroupIcon,
  onSetSessionIcon,
  onMoveSession,
  onPlaceGroup,
}) => {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const [filter, setFilter] = useState("");
  const collapsed = useMemo(() => new Set(collapsedPaths), [collapsedPaths]);
  const expandFolder = (path: string) => setCollapsedPaths((prev) => prev.filter((p) => p !== path));
  /** The group being renamed in place, and the typed name. */
  const [renaming, setRenaming] = useState<{ path: string; name: string } | null>(null);
  const renameError = renaming ? groupNameError(renaming.name) : null;

  // Enter, then the blur caused by a merge question, must not rename twice.
  const committing = useRef(false);
  const commitRename = async () => {
    if (!renaming || !onRelocateGroup || committing.current) return;
    const { path, name } = renaming;
    if (groupNameError(name)) return;
    const to = renamedGroupPath(path, name);
    committing.current = true;
    let done = to === path;
    try {
      if (!done) done = await onRelocateGroup(path, to);
    } finally {
      committing.current = false;
    }
    if (done) setRenaming(null);
  };

  const tree = useMemo(
    () => buildSessionTree(sessions, filter, sortMode, usage, folders),
    [sessions, filter, sortMode, usage, folders]
  );

  // ------------------------------------------------------------ new folder
  /** The folder being created in place: under `parent`, with the typed name. */
  const [creating, setCreating] = useState<{ parent: string; name: string } | null>(null);
  const creatingPath = creating ? [creating.parent, creating.name.trim()].filter(Boolean).join(">") : "";
  const createError: "empty" | "separator" | "exists" | null = creating
    ? groupNameError(creating.name) ??
      (allGroupPaths(sessions, folders).some((g) => isInGroupPath(g, creatingPath)) ? "exists" : null)
    : null;
  const startCreate = (parent: string) => {
    if (!onCreateGroup) return;
    // Empty folders are hidden while filtering.
    setFilter("");
    if (parent) expandFolder(parent);
    setCreating({ parent, name: "" });
  };
  const commitCreate = () => {
    if (!creating || createError || !onCreateGroup) return;
    onCreateGroup(creatingPath);
    setCreating(null);
  };
  const renderCreating = (parent: string, depth: number) =>
    creating && creating.parent === parent ? (
      <div className="tree-folder-row tree-folder-creating" style={{ paddingLeft: `${8 + depth * 14}px` }}>
        <ChevronRight size={13} />
        <Folder size={13} className="folder-icon" />
        <input
          autoFocus
          className={`folder-rename-input ${createError && creating.name ? "invalid" : ""}`}
          value={creating.name}
          placeholder={t("sidebar.group.newGroupPlaceholder")}
          title={createError && creating.name ? t(`sidebar.group.error.${createError}`) : t("sidebar.group.renameHint")}
          onChange={(e) => setCreating({ parent, name: e.target.value })}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              commitCreate();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setCreating(null);
            }
          }}
          onBlur={() => {
            // Like renaming: a valid name is kept, anything else is dropped.
            if (createError) setCreating(null);
            else commitCreate();
          }}
        />
      </div>
    ) : null;

  // ------------------------------------------------------------ icons
  const [iconTarget, setIconTarget] = useState<{ kind: "session"; session: SessionConfig } | { kind: "folder"; path: string } | null>(null);

  // ------------------------------------------------------------ drag and drop
  /** What is being dragged from this sidebar (dragover can't read the drag data). */
  const dragRef = useRef<DragSource | null>(null);
  const [dropHint, setDropHint] = useState<{ key: string; pos: DropPos } | null>(null);
  const showHint = (key: string, pos: DropPos) =>
    setDropHint((prev) => (prev && prev.key === key && prev.pos === pos ? prev : { key, pos }));
  /** Hovering a folded folder opens it after a moment. */
  const expandTimer = useRef<{ path: string; timer: number } | null>(null);
  const clearExpandTimer = () => {
    if (expandTimer.current) window.clearTimeout(expandTimer.current.timer);
    expandTimer.current = null;
  };
  useEffect(() => clearExpandTimer, []);
  const endDrag = () => {
    dragRef.current = null;
    setDropHint(null);
    clearExpandTimer();
  };
  /**
   * Dragging puts things in order only in the saved order and with the whole list shown (a
   * filtered level misses folders); otherwise it only moves them into folders.
   */
  const reorderable = sortMode === "default" && !filter.trim();
  const groupOfSession = (id: string) => normalizeGroupPath(sessions.find((x) => x.id === id)?.group);
  const rowY = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return rect.height ? (e.clientY - rect.top) / rect.height : 0.5;
  };

  const folderDropPos = (e: React.DragEvent, path: string): DropPos | null => {
    const src = dragRef.current;
    if (!src) return null;
    if (src.kind === "folder") {
      if (!onPlaceGroup || isInGroupPath(path, src.path)) return null;
      if (reorderable) {
        const y = rowY(e);
        if (y < 0.3) return "before";
        if (y > 0.7) return "after";
      }
      return parentGroup(src.path) === path ? null : "into";
    }
    return onMoveSession && groupOfSession(src.id) !== path ? "into" : null;
  };

  const sessionDropPos = (e: React.DragEvent, s: SessionConfig): DropPos | null => {
    const src = dragRef.current;
    if (!src) return null;
    const group = normalizeGroupPath(s.group);
    if (src.kind === "session") {
      if (!onMoveSession || src.id === s.id) return null;
      if (reorderable) return rowY(e) < 0.5 ? "before" : "after";
      return groupOfSession(src.id) === group ? null : "into";
    }
    // A folder dropped on a session goes to that session's level.
    if (!onPlaceGroup || isInGroupPath(group, src.path) || parentGroup(src.path) === group) return null;
    return "into";
  };

  const rootDropOk = () => {
    const src = dragRef.current;
    if (!src) return false;
    if (src.kind === "folder") return Boolean(onPlaceGroup) && parentGroup(src.path) !== "";
    return Boolean(onMoveSession) && groupOfSession(src.id) !== "";
  };

  const dropOnFolder = (path: string, siblings: string[], pos: DropPos) => {
    const src = dragRef.current;
    if (!src) return;
    if (src.kind === "session") onMoveSession?.(src.id, path);
    else if (pos === "into") void onPlaceGroup?.(src.path, path);
    else void onPlaceGroup?.(src.path, parentGroup(path), siblingsAfterDrop(siblings, src.path, path, pos === "after"));
  };

  const dropOnSession = (s: SessionConfig, pos: DropPos) => {
    const src = dragRef.current;
    if (!src) return;
    if (src.kind === "folder") void onPlaceGroup?.(src.path, normalizeGroupPath(s.group));
    else if (pos === "into") onMoveSession?.(src.id, s.group);
    else onMoveSession?.(src.id, s.group, { id: s.id, after: pos === "after" });
  };

  const dropOnRoot = () => {
    const src = dragRef.current;
    if (!src) return;
    if (src.kind === "folder") void onPlaceGroup?.(src.path, "");
    else onMoveSession?.(src.id, "");
  };

  /** Drag handlers of a drop target row; `pos` works out where a drop would go (null: not here). */
  const dropProps = (
    key: string,
    pos: (e: React.DragEvent) => DropPos | null,
    drop: (pos: DropPos) => void,
    onHover?: (pos: DropPos) => void
  ) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragRef.current) return;
      // Rows never pass the drag on to the list behind them (the top level).
      e.stopPropagation();
      const p = pos(e);
      if (!p) {
        e.dataTransfer.dropEffect = "none";
        setDropHint((prev) => (prev?.key === key ? null : prev));
        clearExpandTimer();
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      showHint(key, p);
      if (expandTimer.current && `folder:${expandTimer.current.path}` !== key) clearExpandTimer();
      onHover?.(p);
    },
    onDrop: (e: React.DragEvent) => {
      if (!dragRef.current) return;
      e.stopPropagation();
      e.preventDefault();
      const p = pos(e);
      if (p) drop(p);
      endDrag();
    },
  });
  const hintClass = (key: string) => (dropHint?.key === key ? ` drop-${dropHint.pos}` : "");
  /** The empty part of the list (top level), not a row. */
  const isTreeBlank = (e: React.SyntheticEvent) =>
    e.target === e.currentTarget || (e.target instanceof HTMLElement && e.target.hasAttribute("data-tree-blank"));
  const rootFolders = tree.flatMap((n) => (n.kind === "folder" ? [n.fullPath] : []));

  const recent = useMemo(
    () =>
      recentIds
        .slice(0, 5)
        .map((id) => sessions.find((s) => s.id === id))
        .filter((s): s is SessionConfig => Boolean(s)),
    [recentIds, sessions]
  );

  const sections = savedSections ?? DEFAULT_SECTIONS;
  const { showRecent = true, showFrequent = true } = sections;
  const { rows: frequent, pinned } = useMemo(
    () => frequentSessions(sessions, usage, sections),
    [sessions, usage, sections]
  );

  /** One collapsible section above the tree ("Recent", "Frequent"). */
  const renderSection = (
    key: string,
    icon: React.ReactNode,
    label: string,
    title: string,
    open: boolean,
    onToggle: () => void,
    rows: React.ReactNode[]
  ) =>
    rows.length > 0 ? (
      <div className="tree-folder-block sidebar-section" key={key}>
        <div className="tree-folder-row" style={{ paddingLeft: "8px" }} title={title} onClick={onToggle}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {icon}
          <span className="folder-name">{label}</span>
        </div>
        {open && <div className="tree-folder-children">{rows}</div>}
      </div>
    ) : null;

  const toggleFolder = (fullPath: string) => {
    if (filter.trim()) return;
    setCollapsedPaths((prev) => prev.includes(fullPath) ? prev.filter((p) => p !== fullPath) : [...prev, fullPath]);
  };

  /** `siblings`: the folder paths of the node's level, as shown (dropping between folders). */
  const renderNode = (node: SessionTreeNode, depth: number, siblings: string[]): React.ReactNode => {
    if (node.kind === "folder") {
      const isCollapsed = collapsed.has(node.fullPath) && !filter.trim();
      const isRenaming = renaming?.path === node.fullPath;
      const startRename = () => onRelocateGroup && setRenaming({ path: node.fullPath, name: node.name });
      const icon = folders[node.fullPath]?.icon;
      const hintKey = `folder:${node.fullPath}`;
      const childFolders = node.children.flatMap((c) => (c.kind === "folder" ? [c.fullPath] : []));
      return (
        <div key={`folder-${node.fullPath}`} className="tree-folder-block">
          <div
            className={`tree-folder-row${hintClass(hintKey)}`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            tabIndex={0}
            title={node.fullPath.split(">").join(" › ")}
            draggable={!isRenaming && Boolean(onPlaceGroup)}
            onDragStart={(e) => {
              dragRef.current = { kind: "folder", path: node.fullPath };
              e.dataTransfer.setData(GROUP_MIME, node.fullPath);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={endDrag}
            {...dropProps(
              hintKey,
              (e) => folderDropPos(e, node.fullPath),
              (pos) => dropOnFolder(node.fullPath, siblings, pos),
              (pos) => {
                if (pos !== "into" || !isCollapsed) return clearExpandTimer();
                if (expandTimer.current?.path === node.fullPath) return;
                clearExpandTimer();
                const path = node.fullPath;
                expandTimer.current = {
                  path,
                  timer: window.setTimeout(() => expandFolder(path), 700),
                };
              }
            )}
            onClick={() => !isRenaming && toggleFolder(node.fullPath)}
            onKeyDown={(e) => {
              if (isRenaming || e.target !== e.currentTarget) return;
              if (e.key === "F2") {
                e.preventDefault();
                startRename();
              } else if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                toggleFolder(node.fullPath);
              }
            }}
            onContextMenu={(e) => {
              if (isRenaming) return;
              const path = node.fullPath;
              openMenu(
                e,
                compactMenu([
                  onNewSessionInGroup && { label: t("sidebar.group.newSession"), onClick: () => onNewSessionInGroup(path) },
                  onCreateGroup && { label: t("sidebar.group.newSubgroup"), onClick: () => startCreate(path) },
                  { type: "separator" },
                  onRelocateGroup && { label: t("sidebar.group.rename"), shortcut: "F2", onClick: startRename },
                  onMoveGroup && { label: t("sidebar.group.move"), onClick: () => onMoveGroup(path) },
                  onSetGroupIcon && { label: t("iconPicker.change"), onClick: () => setIconTarget({ kind: "folder", path }) },
                  onDissolveGroup && { label: t("sidebar.group.dissolve"), onClick: () => onDissolveGroup(path) },
                  onDeleteGroup && { label: t("sidebar.group.delete"), danger: true, onClick: () => onDeleteGroup(path) },
                  { type: "separator" },
                  { label: t("sidebar.manager"), onClick: onOpenManager },
                ])
              );
            }}
          >
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            {icon ? <QuickIcon icon={icon} size={13} /> : <Folder size={13} className="folder-icon" />}
            {isRenaming ? (
              <input
                autoFocus
                className={`folder-rename-input ${renameError ? "invalid" : ""}`}
                value={renaming.name}
                title={renameError ? t(`sidebar.group.error.${renameError}`) : t("sidebar.group.renameHint")}
                onFocus={(e) => e.currentTarget.select()}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenaming({ path: node.fullPath, name: e.target.value })}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setRenaming(null);
                  }
                }}
                onBlur={() => {
                  // Leaving the field with a valid name keeps it, like Explorer; an invalid one is dropped.
                  if (groupNameError(renaming.name)) setRenaming(null);
                  else void commitRename();
                }}
              />
            ) : (
              <span className="folder-name">{node.name}</span>
            )}
            <span className="folder-badge">{node.sessionCount}</span>
          </div>
          {!isCollapsed && (
            <div className="tree-folder-children">
              {renderCreating(node.fullPath, depth + 1)}
              {node.children.map((child) => renderNode(child, depth + 1, childFolders))}
            </div>
          )}
        </div>
      );
    }

    return renderSession(node.session, depth, node.session.id, true);
  };

  /** Double-click / Enter / Play: switch to the open tab if there is one; Ctrl opens another. */
  const activate = (s: SessionConfig, forceNew: boolean) => {
    if (!forceNew && openState[s.id]) onFocusSession(s);
    else onOpenSession(s);
  };

  /** The session's notes under the row's tooltip, shortened. */
  const notesHint = (s: SessionConfig) => {
    const notes = s.notes?.trim();
    if (!notes) return "";
    return `\n\n${t("sessionForm.notes")}\n${notes.length > 500 ? `${notes.slice(0, 500)}…` : notes}`;
  };

  /** `inTree`: a row of the folder tree, where things can be dropped (not "Recent"). */
  const renderSession = (s: SessionConfig, depth: number, key: string, inTree: boolean, showUses = false): React.ReactNode => {
    const isSelected = s.id === selectedSessionId;
    const hintKey = `session:${s.id}`;
    const open = openState[s.id];
    const subtext = sessionTargetSummary(s);
    const isPinned = pinned.has(s.id);
    const used = usage[s.id];
    const usedText = used
      ? t("sidebar.usedInfo", { count: used.count, time: new Date(used.lastUsed).toLocaleString() })
      : t("sidebar.neverUsed");

    return (
      <div
        key={key}
        className={`tree-session-row ${isSelected ? "selected" : ""} ${open ? "is-open" : ""}${inTree ? hintClass(hintKey) : ""}`}
        style={{ paddingLeft: `${14 + depth * 14}px` }}
        tabIndex={0}
        draggable
        onDragStart={(e) => {
          dragRef.current = { kind: "session", id: s.id };
          e.dataTransfer.setData(SESSION_MIME, s.id);
          // Copy: open it in the tab bar; move: put it somewhere else in the sidebar.
          e.dataTransfer.effectAllowed = "copyMove";
        }}
        onDragEnd={endDrag}
        {...(inTree ? dropProps(hintKey, (e) => sessionDropPos(e, s), (pos) => dropOnSession(s, pos)) : {})}
        onClick={() => onSelectSession(s.id)}
        onDoubleClick={(e) => activate(s, e.ctrlKey || e.metaKey)}
        onKeyDown={(e) => {
          if (e.key === "Enter") activate(s, e.ctrlKey || e.metaKey);
        }}
        onContextMenu={(e) => {
          onSelectSession(s.id);
          const isFrequent = frequent.some((row) => row.id === s.id);
          openMenu(e, compactMenu([
            open && { label: t("sidebar.switchToTab"), onClick: () => onFocusSession(s) },
            { label: open ? t("sidebar.connectAnother") : t("sidebar.connectTab"), onClick: () => onOpenSession(s) },
            { label: t("sidebar.openSplit"), onClick: () => onOpenInSplit(s) },
            s.protocol === "ssh" && onOpenFilesTab && { label: t("sidebar.openSftp"), onClick: () => onOpenFilesTab(s) },
            s.protocol === "ssh" && onDebugApi && { label: t("apiLink.sessionDebug"), onClick: () => onDebugApi(s) },
            s.protocol === "ssh" && onNewApiSession && { label: t("apiLinks.session.newApi"), onClick: () => onNewApiSession(s) },
            { type: "separator" },
            !isPinned && {
              label: t(isFrequent ? "sidebar.pinFrequent" : "sidebar.addFrequent"),
              onClick: () => onChangeSections(setSessionFrequent(sections, s.id, true)),
            },
            isFrequent && {
              label: t("sidebar.removeFrequent"),
              onClick: () => onChangeSections(setSessionFrequent(sections, s.id, false)),
            },
            { type: "separator" },
            { label: t("sidebar.edit"), onClick: () => onEditSession(s) },
            onSetSessionIcon && { label: t("iconPicker.change"), onClick: () => setIconTarget({ kind: "session", session: s }) },
            { label: t("sidebar.duplicate"), onClick: () => onDuplicateSession(s) },
            { label: t("sidebar.delete"), danger: true, onClick: () => onDeleteSession(s) },
            { type: "separator" },
            { label: t("sidebar.manager"), onClick: onOpenManager },
          ]));
        }}
        title={`${open ? t("sidebar.openHint", { count: open.count }) : t("sidebar.doubleClickHint")} (${subtext})\n${usedText}${isPinned ? "\n" + t("sidebar.pinnedFrequent") : ""}${notesHint(s)}`}
      >
        <span className="session-icon">
          {s.icon ? <QuickIcon icon={s.icon} size={13} /> : <ProtocolBadge protocol={s.protocol} db={s.db} files={s.files} size={13} />}
          {open && <span className={`session-open-dot status-${open.status}`} />}
          {s.node && <NodeMark node={s.node} corner="top" />}
        </span>
        <div className="session-row-text">
          <span className="session-row-label">{s.label}</span>
          <span className="session-row-sub">{subtext}</span>
        </div>
        {showUses && isPinned && <Pin size={12} className="session-row-pin" aria-label={t("sidebar.pinnedFrequent")} />}
        {showUses && used && <span className="session-row-uses" title={usedText}>{used.count}</span>}
        {showHoverActions && (
          <div className="session-row-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="icon-btn-xs"
              title={open ? t("sidebar.switchToTabHint") : t("sidebar.connectTab")}
              onClick={(e) => activate(s, e.ctrlKey || e.metaKey)}
            >
              <Play size={11} />
            </button>
            <button
              type="button"
              className="icon-btn-xs"
              title={t("sidebar.openSplit")}
              onClick={() => onOpenInSplit(s)}
            >
              <Columns2 size={11} />
            </button>
            <button
              type="button"
              className="icon-btn-xs"
              title={t("sidebar.edit")}
              onClick={() => onEditSession(s)}
            >
              <Edit2 size={11} />
            </button>
            <button
              type="button"
              className="icon-btn-xs"
              title={t("sidebar.duplicate")}
              onClick={() => onDuplicateSession(s)}
            >
              <Copy size={11} />
            </button>
            <button
              type="button"
              className="icon-btn-xs danger-hover"
              title={t("sidebar.delete")}
              onClick={() => onDeleteSession(s)}
            >
              <Trash2 size={11} />
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className={`session-sidebar${showHoverActions ? "" : " no-hover-actions"}`}>
      <DockHeader
        items={[
          { label: t("sidebar.manager"), icon: <LayoutList size={13} />, onClick: onOpenManager },
          { label: t("credentials.title"), icon: <KeyRound size={13} />, onClick: onOpenCredentials },
          { type: "separator" },
          { label: t("sidebar.showRecent"), checked: showRecent, onClick: () => onChangeSections({ ...sections, showRecent: !showRecent }) },
          { label: t("sidebar.showFrequent"), checked: showFrequent, onClick: () => onChangeSections({ ...sections, showFrequent: !showFrequent }) },
        ]}
      >
        <button
          type="button"
          className={`icon-btn-xs ${sortMode !== "default" ? "active" : ""}`}
          title={`${t("sidebar.sortBy")}：${t(`sidebar.sort.${sortMode}`)}`}
          onClick={(e) =>
            openMenu(
              e,
              SORT_MODES.map((m) => ({ label: t(`sidebar.sort.${m}`), checked: sortMode === m, onClick: () => onChangeSort(m) }))
            )
          }
        >
          <ArrowDownUp size={13} />
        </button>
        {onCreateGroup && (
          <button type="button" className="icon-btn-xs" onClick={() => startCreate("")} title={t("sidebar.group.newGroup")}>
            <FolderPlus size={13} />
          </button>
        )}
        <button
          type="button"
          className="btn-primary btn-xs"
          onClick={onCreateSession}
          title={t("toolbar.newSession")}
          aria-label={t("toolbar.newSession")}
          onContextMenu={(e) =>
            openMenu(
              e,
              compactMenu([
                { label: t("toolbar.newSession"), onClick: onCreateSession },
                onCreateGroup && { label: t("sidebar.group.newGroup"), onClick: () => startCreate("") },
              ])
            )
          }
        >
          <Plus size={12} /> <span>{t("sidebar.newBtn")}</span>
        </button>
      </DockHeader>

      <div className="sidebar-search">
        <Search size={13} className="muted-icon" />
        <input
          type="text"
          placeholder={t("sidebar.searchPlaceholder")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <div
        className={`sidebar-tree${dropHint?.key === "root" ? " drop-root" : ""}`}
        onContextMenu={(e) => {
          if (!isTreeBlank(e)) return;
          openMenu(
            e,
            compactMenu([
              { label: t("toolbar.newSession"), onClick: onCreateSession },
              onCreateGroup && { label: t("sidebar.group.newGroup"), onClick: () => startCreate("") },
            ])
          );
        }}
        onDragOver={(e) => {
          if (!dragRef.current) return;
          if (!isTreeBlank(e) || !rootDropOk()) {
            e.dataTransfer.dropEffect = "none";
            setDropHint(null);
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          showHint("root", "into");
        }}
        onDragLeave={(e) => {
          // Left the sidebar.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropHint(null);
        }}
        onDrop={(e) => {
          if (!dragRef.current) return;
          e.preventDefault();
          if (isTreeBlank(e) && rootDropOk()) dropOnRoot();
          endDrag();
        }}
      >
        {showRecent && !filter.trim() && (recent.length > 0 || quickHistory.length > 0) && (
          <div className="tree-folder-block sidebar-recent">
            <div className="tree-folder-row" style={{ paddingLeft: "8px" }} onClick={onToggleRecent}>
              {recentOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <History size={13} className="recent-icon" />
              <span className="folder-name">{t("sidebar.recent")}</span>
            </div>
            {recentOpen && (
              <div className="tree-folder-children">
                {recent.map((s) => renderSession(s, 1, `recent-${s.id}`, false))}
                {quickHistory.slice(0, 3).map((raw) => (
                  <div
                    key={`qh-${raw}`}
                    className="tree-session-row quick-history-row"
                    style={{ paddingLeft: "28px" }}
                    tabIndex={0}
                    title={t("sidebar.quickHistoryHint")}
                    onDoubleClick={() => onQuickConnect(raw)}
                    onKeyDown={(e) => e.key === "Enter" && onQuickConnect(raw)}
                    onContextMenu={(e) =>
                      openMenu(e, [
                        { label: t("sidebar.connectTab"), onClick: () => onQuickConnect(raw) },
                        { type: "separator" },
                        { label: t("sidebar.saveQuick"), onClick: () => onSaveQuickConnect(raw) },
                        { label: t("sidebar.forgetQuick"), danger: true, onClick: () => onForgetQuickConnect(raw) },
                      ])
                    }
                  >
                    <span className="session-icon">
                      <History size={13} className="muted-icon" />
                    </span>
                    <div className="session-row-text">
                      <span className="session-row-label mono">{raw}</span>
                      <span className="session-row-sub">{t("sidebar.quickConnected")}</span>
                    </div>
                    {showHoverActions && (
                      <div className="session-row-actions" onClick={(e) => e.stopPropagation()}>
                        <button type="button" className="icon-btn-xs" title={t("sidebar.connectTab")} onClick={() => onQuickConnect(raw)}>
                          <Play size={11} />
                        </button>
                        <button type="button" className="icon-btn-xs" title={t("sidebar.saveQuick")} onClick={() => onSaveQuickConnect(raw)}>
                          <Save size={11} />
                        </button>
                        <button type="button" className="icon-btn-xs danger-hover" title={t("sidebar.forgetQuick")} onClick={() => onForgetQuickConnect(raw)}>
                          <X size={11} />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {showFrequent && !filter.trim() &&
          renderSection(
            "frequent",
            <Star size={13} className="frequent-icon" />,
            t("sidebar.frequent"),
            t("sidebar.frequentHint"),
            frequentOpen,
            () => onToggleFrequent?.(),
            frequent.map((s) => renderSession(s, 1, `frequent-${s.id}`, false, true))
          )}
        {renderCreating("", 0)}
        {tree.length === 0 && !creating && !plugins.sessionSources().length ? (
          <div className="sidebar-empty">{t("sidebar.empty")}</div>
        ) : (
          tree.map((node) => renderNode(node, 0, rootFolders))
        )}
        <AdbDeviceSource visible={visible} filter={filter} sessions={sessions} onOpen={onOpenSession} onSave={(s) => (onNewSessionFrom ?? onEditSession)(s)} onMirror={onAdbMirror} />
        <PluginSessionSources filter={filter} selectedId={selectedSessionId} onSelect={onSelectSession} openState={openState} onFocus={onFocusPluginSession} />
        {/* Room below the list to drop things to the top level, also when it scrolls. */}
        <div className="sidebar-tree-end" data-tree-blank />
      </div>

      {iconTarget && (
        <IconPickerDialog
          title={t("iconPicker.titleOf", {
            name: iconTarget.kind === "session" ? iconTarget.session.label : iconTarget.path.split(">").join(" › "),
          })}
          value={iconTarget.kind === "session" ? iconTarget.session.icon : folders[iconTarget.path]?.icon}
          onPick={(icon) => {
            if (iconTarget.kind === "session") onSetSessionIcon?.(iconTarget.session, icon);
            else onSetGroupIcon?.(iconTarget.path, icon);
          }}
          onClose={() => setIconTarget(null)}
        />
      )}
    </aside>
  );
};
