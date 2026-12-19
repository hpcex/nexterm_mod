import React from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  ChevronDown,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileImage,
  FileJson,
  FileKey,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
  Folder,
  LayoutGrid,
  Link2,
  List,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import type { MenuItem } from "./ContextMenu";
import { fileKind, typeLabel, type FileKind } from "../utils/fileTypes";
import { fmtSize, fmtTime, isDirLike, modeString, type RemoteEntry, type SortKey } from "../utils/sftpPaths";

export interface FileView {
  mode: "details" | "icons";
  iconSize: "medium" | "large";
}

export type FileSort = { key: SortKey; desc: boolean };
export type ColKey = SortKey | "perm" | "owner";
type ChangeView = (patch: Partial<FileView>) => void;

const KIND_ICON: Record<FileKind, LucideIcon> = {
  folder: Folder,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  archive: FileArchive,
  code: FileCode,
  text: FileText,
  json: FileJson,
  sheet: FileSpreadsheet,
  pdf: FileText,
  doc: FileText,
  exec: FileTerminal,
  key: FileKey,
  config: FileCog,
  file: FileIcon,
};

/** The icon of a file or folder, coloured by type. */
export const EntryIcon: React.FC<{ entry: RemoteEntry; size: number }> = ({ entry, size }) => {
  const kind = fileKind(entry.name, isDirLike(entry));
  const Icon = KIND_ICON[kind];
  return (
    <span className={`fx-icon fx-kind-${kind}`}>
      <Icon size={size} strokeWidth={size > 28 ? 1.3 : 1.7} />
      {entry.kind === "link" && <Link2 size={Math.max(9, Math.round(size / 3))} className="fx-link-badge" />}
    </span>
  );
};

export function entryType(t: TFunction, entry: RemoteEntry) {
  const label = typeLabel(entry.name, isDirLike(entry), entry.kind === "link");
  return label.key ? t(`explorer.type.${label.key}`) : t("explorer.type.ext", { ext: label.ext });
}

export const FileViewSwitch: React.FC<{ view: FileView; onChange: ChangeView }> = ({ view, onChange }) => {
  const { t } = useTranslation();
  return (
    <div className="fx-viewseg" role="group" aria-label={t("explorer.view")}>
      <button type="button" aria-pressed={view.mode === "details"} aria-label={t("explorer.viewDetails")} title={t("explorer.viewDetails")} onClick={() => onChange({ mode: "details" })}>
        <List size={15} />
      </button>
      <button type="button" aria-pressed={view.mode === "icons"} aria-label={t("explorer.viewIcons")} title={t("explorer.viewIcons")} onClick={() => onChange({ mode: "icons" })}>
        <LayoutGrid size={15} />
      </button>
    </div>
  );
};

export const FileSearch: React.FC<{ value: string; onChange: (value: string) => void; focusList: () => void }> = ({ value, onChange, focusList }) => {
  const { t } = useTranslation();
  return (
    <label className="fx-search">
      <Search size={13} />
      <input
        placeholder={t("explorer.search")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            onChange("");
            focusList();
          }
        }}
      />
      {value && (
        <button type="button" className="fx-search-clear" aria-label={t("explorer.close")} onClick={() => onChange("")}>
          <X size={12} />
        </button>
      )}
    </label>
  );
};

export function fileViewMenu(t: TFunction, view: FileView, setView: ChangeView, sort: FileSort, setSort: React.Dispatch<React.SetStateAction<FileSort>>): MenuItem[] {
  const viewItems: MenuItem[] = [
    { label: t("explorer.viewDetails"), icon: <List size={13} />, checked: view.mode === "details", onClick: () => setView({ mode: "details" }) },
    { label: t("explorer.viewIcons"), icon: <LayoutGrid size={13} />, checked: view.mode === "icons" && view.iconSize === "medium", onClick: () => setView({ mode: "icons", iconSize: "medium" }) },
    { label: t("explorer.viewLargeIcons"), icon: <LayoutGrid size={13} />, checked: view.mode === "icons" && view.iconSize === "large", onClick: () => setView({ mode: "icons", iconSize: "large" }) },
  ];

  const sortItems: MenuItem[] = (["name", "mtime", "kind", "size"] as SortKey[]).map((key) => ({
    label: t(`explorer.sort.${key}`),
    checked: sort.key === key,
    onClick: () => setSort((s) => ({ key, desc: s.key === key ? !s.desc : false })),
  }));

  return [
    { label: t("explorer.view"), icon: <LayoutGrid size={13} />, children: viewItems },
    { label: t("explorer.sortBy"), children: sortItems },
  ];
}

/** File list and grid keyboard navigation, scoped to the focused pane. */
export function useFileCursor(
  listRef: React.RefObject<HTMLDivElement>,
  anchor: React.MutableRefObject<string | null>,
  view: FileView,
  visible: RemoteEntry[],
  setSelected: React.Dispatch<React.SetStateAction<Set<string>>>
) {
  /** Items per row of the icons view, for the arrow keys. */
  const perRow = () => {
    if (view.mode !== "icons" || !listRef.current) return 1;
    const items = listRef.current.querySelectorAll<HTMLElement>("[data-index]");
    if (items.length < 2) return 1;
    const top = items[0].offsetTop;
    let n = 0;
    while (n < items.length && items[n].offsetTop === top) n++;
    return Math.max(1, n);
  };

  const moveCursor = (delta: number, extend: boolean) => {
    if (!visible.length) return;
    const i = visible.findIndex((x) => x.path === anchor.current);
    const n = i < 0 ? 0 : Math.max(0, Math.min(visible.length - 1, i + delta));
    const target = visible[n];
    if (extend && anchor.current) {
      const a = Math.max(0, i);
      const [lo, hi] = a < n ? [a, n] : [n, a];
      setSelected((selected) => new Set([...selected, ...visible.slice(lo, hi + 1).map((x) => x.path)]));
    } else setSelected(new Set([target.path]));
    anchor.current = target.path;
    listRef.current?.querySelector(`[data-index="${n}"]`)?.scrollIntoView({ block: "nearest" });
  };

  // Typing a name jumps to it (like Explorer).
  const typeAhead = React.useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const jumpTo = (ch: string) => {
    const now = Date.now();
    const text = (now - typeAhead.current.at < 900 ? typeAhead.current.text : "") + ch.toLowerCase();
    typeAhead.current = { text, at: now };
    const hit = visible.findIndex((x) => x.name.toLowerCase().startsWith(text));
    if (hit >= 0) {
      anchor.current = visible[hit].path;
      setSelected(new Set([visible[hit].path]));
      listRef.current?.querySelector(`[data-index="${hit}"]`)?.scrollIntoView({ block: "nearest" });
    }
  };

  return (e: React.KeyboardEvent) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === "a") {
      setSelected(new Set(visible.map((x) => x.path)));
      return true;
    }
    if (e.key === "ArrowDown") moveCursor(perRow(), e.shiftKey);
    else if (e.key === "ArrowUp") moveCursor(-perRow(), e.shiftKey);
    else if (e.key === "ArrowRight" && view.mode === "icons") moveCursor(1, e.shiftKey);
    else if (e.key === "ArrowLeft" && view.mode === "icons") moveCursor(-1, e.shiftKey);
    else if (e.key === "Home") moveCursor(-visible.length, e.shiftKey);
    else if (e.key === "End") moveCursor(visible.length, e.shiftKey);
    else if (e.key === "Escape") setSelected(new Set());
    else if (e.key.length === 1 && !ctrl && !e.altKey && e.key !== " ") jumpTo(e.key);
    else return false;
    return true;
  };
}

interface FileEntriesProps {
  entries: RemoteEntry[];
  view: FileView;
  sort: FileSort;
  setSort: React.Dispatch<React.SetStateAction<FileSort>>;
  selected: Set<string>;
  /** Remote columns are resizable. The local list fits its columns to the available space. */
  columns?: {
    widths: Record<ColKey, number>;
    unix: boolean;
    split: boolean;
    fitName: boolean;
    resize: (key: ColKey) => React.MouseEventHandler;
  };
  dropOver?: string | null;
  entryProps: (entry: RemoteEntry) => React.HTMLAttributes<HTMLDivElement>;
  rename?: (entry: RemoteEntry) => React.ReactNode;
  children?: React.ReactNode;
}

/** Both panes render the same entries. Their actions, selection and view preferences are independent. */
export const FileEntries: React.FC<FileEntriesProps> = ({ entries, view, sort, setSort, selected, columns, dropOver, entryProps, rename, children }) => {
  const { t } = useTranslation();
  const details = view.mode === "details";
  const iconPx = details ? 16 : view.iconSize === "large" ? 64 : 40;
  const keys: ColKey[] = columns && !columns.split ? ["name", "mtime", "kind", "size"] : ["name", "size", "mtime"];
  if (columns?.split) keys.push("kind");
  if (columns?.unix) keys.push("perm", "owner");
  const width = (key: ColKey) => {
    if (!columns) return "";
    const { widths } = columns;
    // In a split view, keep size and date next to the filename until the user resizes it.
    if (key === "name" && columns.fitName) {
      return `clamp(155px, 100cqi - ${widths.size + widths.mtime}px, ${widths.name}px)`;
    }
    return `${widths[key]}px`;
  };
  const style = details && columns ? { gridTemplateColumns: keys.map(width).join(" ") } : undefined;
  const header = (key: ColKey) => {
    const sk = key === "perm" || key === "owner" ? null : key;
    return (
      <div
        key={key}
        className={`fx-th fx-col-${key} ${sk && sort.key === sk ? "sorted" : ""}`}
        onClick={sk ? () => setSort((s) => ({ key: sk, desc: s.key === sk ? !s.desc : false })) : undefined}
      >
        <span className="fx-th-label">{t(`explorer.col.${key}`)}</span>
        {sk && sort.key === sk && <ChevronDown size={11} className={`fx-sort-arrow ${sort.desc ? "" : "up"}`} />}
        {columns && <span className="fx-th-resize" onMouseDown={columns.resize(key)} onClick={(e) => e.stopPropagation()} />}
      </div>
    );
  };

  return (
    <>
      {details && <div className="fx-thead" style={style}>{keys.map(header)}</div>}
      {children}
      {entries.length > 0 && (
        <div className={details ? "fx-rows" : `fx-grid fx-grid-${view.iconSize}`}>
          {entries.map((e, i) => {
            const dir = isDirLike(e);
            const name = rename?.(e) ?? (
              <>
                <EntryIcon entry={e} size={iconPx} />
                <span className="fx-name">{e.name}</span>
              </>
            );
            const cell = (key: ColKey) => {
              switch (key) {
                case "name": return name;
                case "size": return dir ? "" : fmtSize(e.size);
                case "mtime": return fmtTime(e.mtime);
                case "kind": return entryType(t, e);
                case "perm": return modeString(e.mode, e.kind);
                case "owner": return `${e.user ?? e.uid ?? ""}${e.group || e.gid != null ? `:${e.group ?? e.gid}` : ""}`;
              }
            };
            const title = e.kind === "link" && e.linkTarget ? `${e.name} → ${e.linkTarget}` : e.name;
            return (
              <div
                key={e.path}
                data-index={i}
                style={style}
                className={`${details ? "fx-row" : "fx-tile"} ${selected.has(e.path) ? "selected" : ""} ${dropOver === e.path ? "drop" : ""} ${e.name.startsWith(".") ? "dim" : ""}`}
                title={[title, dir ? "" : fmtSize(e.size), fmtTime(e.mtime)].filter(Boolean).join("\n")}
                {...entryProps(e)}
              >
                {details ? keys.map((key) => (
                  <div key={key} className={`fx-td fx-col-${key}${key === "perm" ? " mono" : ""}`}>{cell(key)}</div>
                )) : name}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
};
