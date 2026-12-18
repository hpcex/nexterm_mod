// First save uses this session. "Save as" and quick drafts can also copy one request to a
// different saved API session. There is no independent collection picker.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, FolderOpen, Loader2, Save, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiRequestSettings } from "../../types/api";
import type { SessionConfig } from "../../types/domain";
import type { Json } from "../../utils/apiJson";
import { folderOptions } from "../../utils/apiMore";
import { folderPaths } from "../../utils/apiPaneOps";
import { requestSettingsArg } from "../../utils/apiUx";
import { useApiPane } from "./context";

export type SaveDone =
  /** Written into this collection at `path`. */
  | { where: "here"; path: string }
  /** Written into another collection; `removedSource`: the saved request was taken out of the drafts. */
  | { where: "other"; root: string; path: string; name: string; removedSource: boolean };

export interface SaveRequestDialogProps {
  mode: "save" | "saveAs";
  /** The request: on disk, or (unsaved) where it would go. */
  path: string;
  /** The content to write (with unsaved edits); absent: the file at `path`. */
  doc?: Json;
  /** The request is not in the collection yet. */
  unsaved: boolean;
  /** An unsaved request's own settings (proxy, certificate check), written with it. */
  settings?: ApiRequestSettings;
  defaultName: string;
  /** The folder picked at first (this collection). */
  defaultParent: string;
  /** The pane shows the drafts collection: a saved request can be taken out of it after saving elsewhere. */
  drafts: boolean;
  sessionName: string;
  destinations: Pick<SessionConfig, "id" | "label" | "group">[];
  onDone: (done: SaveDone | null) => void;
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export const SaveRequestDialog: React.FC<SaveRequestDialogProps> = ({ mode, path, doc, unsaved, settings, defaultName, defaultParent, drafts, sessionName, destinations, onDone }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [name, setName] = useState(defaultName);
  const canCopy = mode === "saveAs" || drafts || pane.readOnly;
  const [targetId, setTargetId] = useState("");
  const here = !targetId && !pane.readOnly;
  const target = destinations.find((s) => s.id === targetId);
  const [otherFolders, setOtherFolders] = useState<string[] | null>(null);
  const [parent, setParent] = useState(pane.readOnly ? "" : defaultParent);
  const [keepFolders, setKeepFolders] = useState(false);
  const [removeAfter, setRemoveAfter] = useState(drafts && !unsaved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const sourceFolders = parentOf(path);
  // An unsaved request's own settings are given (its virtual path has none in nexterm.json); a saved one's come from its path.
  const own = unsaved ? requestSettingsArg({ settings }) : undefined;

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  useEffect(() => {
    if (!targetId) return;
    let live = true;
    void apiBackend
      .sessionFolders(targetId)
      .then((f) => live && setOtherFolders(f))
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [targetId]);

  const folders = useMemo(() => (here ? folderPaths(pane.snapshot.tree) : folderOptions(otherFolders ?? [])), [here, pane.snapshot.tree, otherFolders]);

  const chooseTarget = (id: string) => {
    setError("");
    setOtherFolders(null);
    setKeepFolders(false);
    setParent(id ? "" : defaultParent);
    setTargetId(id);
  };

  const ready = Boolean(name.trim()) && !busy && (here || Boolean(target && otherFolders));

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const trimmed = name.trim();
      if (here) {
        const json = doc ?? (await apiBackend.read(pane.root, path)).json;
        const created = await apiBackend.createWith(pane.root, parent, trimmed, json, unsaved ? undefined : path, own);
        await pane.refresh();
        apiBackend.notifyChanged(pane.root);
        onDone({ where: "here", path: created });
        return;
      }
      if (!target) return;
      const keep = keepFolders && Boolean(sourceFolders);
      const done = await apiBackend.copyRequest(pane.root, path, doc, target.id, keep ? "" : parent, keep, trimmed, own);
      let removed = false;
      if (removeAfter && drafts && !unsaved) {
        try {
          await apiBackend.remove(pane.root, path);
          removed = true;
          await pane.refresh();
          apiBackend.notifyChanged(pane.root);
        } catch (e) {
          pane.toast(String(e));
        }
      }
      onDone({ where: "other", root: done.root, path: done.path, name: target.label, removedSource: removed });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => !busy && onDone(null);
  const folderListBusy = target && otherFolders === null && !error;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <div className="modal-panel api-save-dialog">
        <div className="modal-header">
          <h3>{mode === "save" ? t("apiUx.save.title") : t("apiUx.save.titleAs")}</h3>
          <button type="button" className="btn-ghost btn-xs" onClick={cancel} disabled={busy}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body api-save-body">
          <label className="api-save-field">
            <span className="api-save-label">{t("apiUx.save.name")}</span>
            <input
              ref={nameRef}
              className="text-input"
              value={name}
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                }
              }}
            />
          </label>
          {canCopy && (destinations.length > 0 || pane.readOnly) && (
            <label className="api-save-field">
              <span className="api-save-label">{t("apiUx.save.session")}</span>
              <select className="text-input" value={targetId} onChange={(e) => chooseTarget(e.target.value)} disabled={busy}>
                <option value="" disabled={pane.readOnly}>
                  {pane.readOnly
                    ? t(destinations.length ? "apiUx.save.chooseSession" : "apiUx.save.noSessions")
                    : t("apiUx.save.thisSession", { name: sessionName })}
                </option>
                {destinations.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.group ? s.group.split(">").join(" › ") + " › " : ""}{s.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {target && sourceFolders && (
            <label className="checkbox-row">
              <input type="checkbox" checked={keepFolders} onChange={(e) => setKeepFolders(e.target.checked)} />
              <span>
                {t("api.more.copy.keepFolders")} <span className="mono api-muted">{sourceFolders}</span>
              </span>
            </label>
          )}
          {(here || target) && (
            <>
              <div className="api-save-label">{t("apiUx.save.folder")}</div>
              <div className={`api-save-folders ${keepFolders && !here && sourceFolders ? "disabled" : ""}`} role="listbox" aria-label={t("apiUx.save.folder")}>
                {folderListBusy ? (
                  <div className="api-empty-hint">
                    <Loader2 size={12} className="spin" />
                  </div>
                ) : (
                  <>
                    <div className={`api-save-folder ${parent === "" ? "active" : ""}`} role="option" aria-selected={parent === ""} onClick={() => setParent("")} onDoubleClick={() => void save()}>
                      <FolderOpen size={13} />
                      <span>{t("apiUx.save.root", { name: target?.label ?? sessionName })}</span>
                    </div>
                    {folders.map((f) => (
                      <div
                        key={f.path}
                        className={`api-save-folder ${parent === f.path ? "active" : ""}`}
                        style={{ paddingLeft: 8 + (f.depth + 1) * 14 }}
                        role="option"
                        aria-selected={parent === f.path}
                        title={f.path}
                        onClick={() => setParent(f.path)}
                        onDoubleClick={() => void save()}
                      >
                        <Folder size={13} />
                        <span>{f.name}</span>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </>
          )}
          {target && drafts && !unsaved && (
            <label className="checkbox-row">
              <input type="checkbox" checked={removeAfter} onChange={(e) => setRemoveAfter(e.target.checked)} />
              <span>{t("api.more.copy.removeDraft")}</span>
            </label>
          )}
          {error && <pre className="api-raw api-danger">{error}</pre>}
        </div>
        <div className="modal-footer">
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-sm" onClick={cancel} disabled={busy}>
            {t("api.import.cancel")}
          </button>
          <button type="button" className="btn-primary btn-sm" disabled={!ready} onClick={() => void save()}>
            {busy ? <Loader2 size={12} className="spin" /> : <Save size={12} />} {t("api.url.save")}
          </button>
        </div>
      </div>
    </div>
  );
};
