import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Eye, FolderOpen, Loader2, PencilLine } from "lucide-react";
import { loadPreview, type Content } from "./FilePreview";
import { EntryIcon } from "./FileEntries";
import { fmtSize, fmtTime, isDirLike, modeString, previewKind, type RemoteEntry } from "../utils/sftpPaths";
import { typeLabel } from "../utils/fileTypes";

/** Text previews in the side pane read at most this much (the full preview opens the rest). */
const PANE_TEXT_LIMIT = 256 * 1024;
/** And show at most this many characters. */
const PANE_TEXT_CHARS = 64 * 1024;

interface Props {
  paneId: string;
  /** What is selected (several: a summary). */
  entries: RemoteEntry[];
  /** The folder on screen, described when nothing is selected. */
  folder: { path: string; count: number } | null;
  unixMeta: boolean;
  canEdit: boolean;
  onOpen: (e: RemoteEntry) => void;
  onDownload: (list: RemoteEntry[]) => void;
  onEdit: (e: RemoteEntry) => void;
}

/**
 * The explorer's details pane: facts about the selection and, for a single file that the
 * browser can show (text, code, JSON, Markdown, CSV, images, PDF), a preview of it.
 * Loads after the selection holds still for a moment, so arrowing through a folder does
 * not download every file.
 */
export const DetailsPane: React.FC<Props> = ({ paneId, entries, folder, unixMeta, canEdit, onOpen, onDownload, onEdit }) => {
  const { t } = useTranslation();
  const one = entries.length === 1 ? entries[0] : null;
  const file = one && !isDirLike(one) ? one : null;
  const kind = file ? previewKind(file.name) : null;
  const [content, setContent] = useState<Content | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  const key = file ? `${paneId}\n${file.path}\n${file.size}\n${file.mtime ?? ""}` : "";
  useEffect(() => {
    setContent(null);
    setDims(null);
    if (!file || !kind) return;
    let live = true;
    let url: string | undefined;
    const timer = window.setTimeout(() => {
      setContent({ state: "loading" });
      const max = kind === "image" || kind === "pdf" ? undefined : PANE_TEXT_LIMIT;
      // Big text: its first part (a log, a dump); other formats need the whole file.
      void loadPreview({ instanceId: paneId, path: file.path, name: file.name, size: file.size }, kind, max, kind === "text").then((c) => {
        if (c.state === "ready" && c.url) url = c.url;
        if (live) setContent(c);
        else if (url) URL.revokeObjectURL(url);
      });
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, kind]);

  const typeText = (e: RemoteEntry) => {
    const l = typeLabel(e.name, isDirLike(e), e.kind === "link");
    return l.key ? t(`explorer.type.${l.key}`) : t("explorer.type.ext", { ext: l.ext });
  };

  if (!entries.length) {
    return (
      <aside className="fx-details">
        <div className="fx-details-empty">
          <FolderOpen size={36} strokeWidth={1.2} />
          {folder && <div className="fx-details-folder mono">{folder.path}</div>}
          {folder && <div>{t("sftp.count", { count: folder.count })}</div>}
          <div className="muted">{t("explorer.detailsHint")}</div>
        </div>
      </aside>
    );
  }

  if (!one) {
    const files = entries.filter((e) => !isDirLike(e));
    const bytes = files.reduce((n, e) => n + e.size, 0);
    return (
      <aside className="fx-details">
        <div className="fx-details-head">
          <div className="fx-details-stack">
            {entries.slice(0, 3).map((e) => (
              <EntryIcon key={e.path} entry={e} size={40} />
            ))}
          </div>
          <div className="fx-details-name">{t("sftp.selectedCount", { count: entries.length })}</div>
        </div>
        <dl className="fx-facts">
          <dt>{t("explorer.folderCount")}</dt>
          <dd>{entries.length - files.length}</dd>
          <dt>{t("explorer.fileCount")}</dt>
          <dd>{files.length}</dd>
          {files.length > 0 && (
            <>
              <dt>{t("explorer.col.size")}</dt>
              <dd>{fmtSize(bytes)}</dd>
            </>
          )}
        </dl>
        <div className="fx-details-actions">
          <button type="button" className="btn-secondary btn-sm" onClick={() => onDownload(entries)}>
            <Download size={13} /> {t("sftp.download")}
          </button>
        </div>
      </aside>
    );
  }

  const c = content;
  const preview = (() => {
    if (!file || !kind) return null;
    if (!c || c.state === "loading")
      return (
        <div className="fx-pv-msg">
          <Loader2 size={16} className="spin" />
        </div>
      );
    if (c.state === "tooLarge") return <div className="fx-pv-msg">{t("explorer.previewTooLarge", { size: fmtSize(c.size) })}</div>;
    if (c.state === "binary" || c.state === "unsupported") return <div className="fx-pv-msg">{t("sftp.preview.binary")}</div>;
    if (c.state === "error") return <div className="fx-pv-msg warn">{c.message}</div>;
    if (kind === "image")
      return (
        <img
          className="fx-pv-image"
          src={c.url}
          alt={file.name}
          decoding="async"
          draggable={false}
          onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        />
      );
    if (kind === "pdf") return <iframe className="fx-pv-pdf" src={c.url} title={file.name} />;
    if (c.rows) {
      const [head, ...rest] = c.rows;
      return (
        <div className="fx-pv-table">
          <table className="preview-table">
            {head && (
              <thead>
                <tr>
                  {head.map((h, i) => (
                    <th key={i}>{h}</th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {rest.slice(0, 200).map((row, i) => (
                <tr key={i}>
                  {row.map((cell, k) => (
                    <td key={k}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    // renderMarkdown escapes everything first: only its own tags remain.
    if (c.html !== undefined) return <article className="preview-markdown fx-pv-md" dangerouslySetInnerHTML={{ __html: c.html }} />;
    const text = c.text ?? "";
    const cut = text.length > PANE_TEXT_CHARS || file.size > PANE_TEXT_LIMIT;
    return (
      <>
        <pre className="fx-pv-text">{text.length > PANE_TEXT_CHARS ? text.slice(0, PANE_TEXT_CHARS) : text}</pre>
        {cut && <div className="fx-pv-note">{t("explorer.previewPartial")}</div>}
      </>
    );
  })();

  return (
    <aside className="fx-details">
      <div className="fx-details-head">
        <EntryIcon entry={one} size={44} />
        <div className="fx-details-name" title={one.name}>
          {one.name}
        </div>
        <div className="muted">{typeText(one)}</div>
      </div>

      {preview && <div className={`fx-pv fx-pv-${kind}`}>{preview}</div>}

      <div className="fx-details-actions">
        {isDirLike(one) ? (
          <button type="button" className="btn-secondary btn-sm" onClick={() => onOpen(one)}>
            <FolderOpen size={13} /> {t("sftp.open")}
          </button>
        ) : (
          kind && (
            <button type="button" className="btn-secondary btn-sm" onClick={() => onOpen(one)}>
              <Eye size={13} /> {t("explorer.openPreview")}
            </button>
          )
        )}
        <button type="button" className="btn-secondary btn-sm" onClick={() => onDownload([one])}>
          <Download size={13} /> {t("sftp.download")}
        </button>
        {file && canEdit && (
          <button type="button" className="btn-secondary btn-sm" onClick={() => onEdit(one)}>
            <PencilLine size={13} /> {t("sftp.editLocal")}
          </button>
        )}
      </div>

      <dl className="fx-facts">
        <dt>{t("sftp.path")}</dt>
        <dd className="mono selectable">{one.path}</dd>
        {one.kind === "link" && one.linkTarget && (
          <>
            <dt>{t("sftp.linkTarget")}</dt>
            <dd className="mono selectable">{one.linkTarget}</dd>
          </>
        )}
        {!isDirLike(one) && (
          <>
            <dt>{t("explorer.col.size")}</dt>
            <dd>
              {fmtSize(one.size)}
              {one.size >= 1024 && <span className="muted"> ({one.size.toLocaleString()} B)</span>}
            </dd>
          </>
        )}
        {dims && (
          <>
            <dt>{t("explorer.dimensions")}</dt>
            <dd>
              {dims.w} × {dims.h}
            </dd>
          </>
        )}
        {one.mtime ? (
          <>
            <dt>{t("explorer.col.mtime")}</dt>
            <dd>{fmtTime(one.mtime)}</dd>
          </>
        ) : null}
        {one.atime ? (
          <>
            <dt>{t("explorer.accessed")}</dt>
            <dd>{fmtTime(one.atime)}</dd>
          </>
        ) : null}
        {unixMeta && one.mode != null && (
          <>
            <dt>{t("explorer.col.perm")}</dt>
            <dd className="mono">
              {modeString(one.mode, one.kind)} <span className="muted">({(one.mode & 0o7777).toString(8).padStart(4, "0")})</span>
            </dd>
          </>
        )}
        {unixMeta && (one.user || one.uid != null) && (
          <>
            <dt>{t("explorer.col.owner")}</dt>
            <dd>
              {one.user ?? one.uid}
              {one.group || one.gid != null ? `:${one.group ?? one.gid}` : ""}
            </dd>
          </>
        )}
      </dl>
    </aside>
  );
};
