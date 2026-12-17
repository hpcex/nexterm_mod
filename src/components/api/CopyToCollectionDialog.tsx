// "Save to another collection": copies a request (with its unsaved edits) into a collection in
// Nexterm's data folder or a collection folder on disk (`api_copy_request`), into a folder of it
// or along the same folder path as here. From the drafts collection the request can be removed
// after saving.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Loader2, Save, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiManagedCollection } from "../../types/api";
import type { Json } from "../../utils/apiJson";
import { copyTargetOf, folderOptions, type CopyTargetChoice } from "../../utils/apiMore";
import { useApiPane } from "./context";

export interface CopyToCollectionDialogProps {
  path: string;
  /** Unsaved edits of the request. */
  item?: Json;
  /** The pane shows the drafts collection: offer to remove the request after saving. */
  drafts: boolean;
  onClose: () => void;
  /** Opens the target collection in a new API tab. */
  onOpenCollection?: (target: { collectionId?: string; folder?: string; name: string }) => void;
  /** The request was removed from this collection (drafts). */
  onRemoved: (path: string) => void;
}

export const CopyToCollectionDialog: React.FC<CopyToCollectionDialogProps> = ({ path, item, drafts, onClose, onOpenCollection, onRemoved }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [collections, setCollections] = useState<ApiManagedCollection[] | null>(null);
  const [choice, setChoice] = useState<CopyTargetChoice | null>(null);
  const [folders, setFolders] = useState<string[]>([]);
  const [parent, setParent] = useState("");
  const [keepFolders, setKeepFolders] = useState(false);
  const [removeAfter, setRemoveAfter] = useState(drafts);
  const [openAfter, setOpenAfter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hasFolders = path.includes("/");

  useEffect(() => {
    void apiBackend
      .collections()
      .then((list) => setCollections(list.filter((c) => c.root.toLowerCase() !== pane.root.toLowerCase())))
      .catch((e) => {
        setCollections([]);
        setError(String(e));
      });
  }, [pane.root]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose, busy]);

  // The target's folders.
  useEffect(() => {
    setFolders([]);
    setParent("");
    if (!choice) return;
    let live = true;
    void apiBackend
      .collectionFolders(copyTargetOf(choice))
      .then((f) => live && setFolders(f))
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [choice]);

  const pickFolder = async () => {
    const dir = await backend.pickDirectory(t("api.more.copy.pickFolder"));
    if (!dir) return;
    setError("");
    const kind = await apiBackend.folderKind(dir).catch(() => "missing" as const);
    if (kind !== "opencollection") {
      setError(t("api.more.copy.notCollection", { folder: dir }));
      return;
    }
    setChoice({ kind: "folder", folder: dir, name: dir.split(/[\\/]/).filter(Boolean).pop() ?? dir });
  };

  const save = async () => {
    if (!choice) return;
    setBusy(true);
    setError("");
    try {
      const done = await apiBackend.copyRequest(pane.root, path, item, copyTargetOf(choice), parent, keepFolders && hasFolders);
      let removed = false;
      if (removeAfter && drafts) {
        try {
          await apiBackend.remove(pane.root, path);
          removed = true;
          onRemoved(path);
          await pane.refresh();
          apiBackend.notifyChanged(pane.root);
        } catch (e) {
          pane.toast(String(e));
        }
      }
      pane.toast(t(removed ? "api.more.copy.moved" : "api.more.copy.done", { name: choice.name, path: done.path }));
      if (openAfter && onOpenCollection) onOpenCollection(choice.kind === "managed" ? { collectionId: choice.id, name: choice.name } : { folder: choice.folder, name: choice.name });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const options = folderOptions(folders);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal-panel api-copy-dialog">
        <div className="modal-header">
          <h3>{t("api.more.copy.title")}</h3>
          <button type="button" className="btn-ghost btn-xs" onClick={onClose} disabled={busy}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body api-import-body">
          <div className="api-muted mono api-break">{path}</div>
          <div className="api-section-title">{t("api.more.copy.target")}</div>
          {collections === null ? (
            <Loader2 size={14} className="spin" />
          ) : (
            <div className="api-copy-targets">
              {collections.map((c) => (
                <label key={c.root} className="radio-row api-import-target">
                  <input type="radio" checked={choice?.kind === "managed" && choice.id === c.id} onChange={() => setChoice({ kind: "managed", id: c.id, name: c.name })} />
                  <span>{c.name}</span>
                </label>
              ))}
              {!collections.length && <div className="api-muted">{t("api.more.copy.noCollections")}</div>}
              <label className="radio-row api-import-target">
                <input type="radio" checked={choice?.kind === "folder"} onChange={() => void pickFolder()} />
                <span>{choice?.kind === "folder" ? choice.folder : t("api.more.copy.folderCollection")}</span>
                <button type="button" className="btn-ghost btn-xs" onClick={() => void pickFolder()}>
                  <FolderOpen size={12} />
                </button>
              </label>
            </div>
          )}
          {choice && (
            <>
              {hasFolders && (
                <label className="checkbox-row">
                  <input type="checkbox" checked={keepFolders} onChange={(e) => setKeepFolders(e.target.checked)} />
                  <span>{t("api.more.copy.keepFolders")}</span>
                </label>
              )}
              {!(keepFolders && hasFolders) && (
                <div className="api-form-row">
                  <span className="api-form-label">{t("api.more.copy.into")}</span>
                  <select className="text-input" value={parent} onChange={(e) => setParent(e.target.value)}>
                    <option value="">{t("api.import.rootFolder")}</option>
                    {options.map((f) => (
                      <option key={f.path} value={f.path}>
                        {"  ".repeat(f.depth + 1)}
                        {f.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
          {drafts && (
            <label className="checkbox-row">
              <input type="checkbox" checked={removeAfter} onChange={(e) => setRemoveAfter(e.target.checked)} />
              <span>{t("api.more.copy.removeDraft")}</span>
            </label>
          )}
          {onOpenCollection && (
            <label className="checkbox-row">
              <input type="checkbox" checked={openAfter} onChange={(e) => setOpenAfter(e.target.checked)} />
              <span>{t("api.more.copy.openAfter")}</span>
            </label>
          )}
          {error && <pre className="api-raw api-danger">{error}</pre>}
        </div>
        <div className="modal-footer">
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-sm" onClick={onClose} disabled={busy}>
            {t("api.import.cancel")}
          </button>
          <button type="button" className="btn-primary btn-sm" disabled={!choice || busy} onClick={() => void save()}>
            {busy ? <Loader2 size={12} className="spin" /> : <Save size={12} />} {t("api.url.save")}
          </button>
        </div>
      </div>
    </div>
  );
};
