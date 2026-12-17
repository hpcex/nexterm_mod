// "Save request" (the first save of a request that is not in the collection yet) and "Save as"
// (any request, with its unsaved edits, as a new request): a name, a folder picked from the
// target collection's tree, and the collection itself: this one (`api_create_with`), another one
// in Nexterm's data folder or a collection folder on this computer (`api_copy_request`, which can
// also recreate the request's folder path there). The request's own proxy / certificate check go
// along into the target's `nexterm.json` in the same step: an unsaved request's own (`settings`),
// a saved one's from its path. Replaces the former "save to another collection" dialog.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, FolderOpen, Loader2, Save, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ApiManagedCollection, ApiRequestSettings } from "../../types/api";
import type { Json } from "../../utils/apiJson";
import { copyTargetOf, folderOptions, type CopyTargetChoice } from "../../utils/apiMore";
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
  /** Opens a collection in a new API tab. */
  onOpenCollection?: (target: { collectionId?: string; folder?: string; name: string }) => void;
  onDone: (done: SaveDone | null) => void;
}

type Target = { kind: "here" } | CopyTargetChoice;

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export const SaveRequestDialog: React.FC<SaveRequestDialogProps> = ({ mode, path, doc, unsaved, settings, defaultName, defaultParent, drafts, onOpenCollection, onDone }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [name, setName] = useState(defaultName);
  const [target, setTarget] = useState<Target>(pane.readOnly ? { kind: "managed", id: "", name: "" } : { kind: "here" });
  const [collections, setCollections] = useState<ApiManagedCollection[] | null>(null);
  const [otherFolders, setOtherFolders] = useState<string[] | null>(null);
  const [parent, setParent] = useState(pane.readOnly ? "" : defaultParent);
  const [keepFolders, setKeepFolders] = useState(false);
  const [removeAfter, setRemoveAfter] = useState(drafts && !unsaved);
  const [openAfter, setOpenAfter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const here = target.kind === "here";
  const sourceFolders = parentOf(path);
  // An unsaved request's own settings are given (its virtual path has none in nexterm.json); a saved one's come from its path.
  const own = unsaved ? requestSettingsArg({ settings }) : undefined;

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  useEffect(() => {
    void apiBackend
      .collections()
      .then((list) => setCollections(list.filter((c) => c.root.toLowerCase() !== pane.root.toLowerCase())))
      .catch((e) => {
        setCollections([]);
        setError(String(e));
      });
  }, [pane.root]);

  // A read-only collection takes nothing: the first other collection is picked.
  useEffect(() => {
    if (target.kind === "managed" && !target.id && collections?.length) setTarget({ kind: "managed", id: collections[0].id, name: collections[0].name });
  }, [collections, target]);

  // Folders of another collection.
  useEffect(() => {
    setOtherFolders(null);
    if (target.kind === "here" || (target.kind === "managed" && !target.id)) return;
    let live = true;
    void apiBackend
      .collectionFolders(copyTargetOf(target))
      .then((f) => live && setOtherFolders(f))
      .catch((e) => {
        if (!live) return;
        setOtherFolders([]);
        setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [target]);

  const folders = useMemo(() => (here ? folderPaths(pane.snapshot.tree) : folderOptions(otherFolders ?? [])), [here, pane.snapshot.tree, otherFolders]);

  const pickFolder = async () => {
    const dir = await backend.pickDirectory(t("api.more.copy.pickFolder"));
    if (!dir) return;
    setError("");
    const kind = await apiBackend.folderKind(dir).catch(() => "missing" as const);
    if (kind !== "opencollection") {
      setError(t("api.more.copy.notCollection", { folder: dir }));
      return;
    }
    if (dir.replace(/[\\/]+$/, "").toLowerCase() === pane.root.replace(/[\\/]+$/, "").toLowerCase()) {
      setTarget({ kind: "here" });
      return;
    }
    setParent("");
    setTarget({ kind: "folder", folder: dir, name: dir.split(/[\\/]/).filter(Boolean).pop() ?? dir });
  };

  const chooseTarget = (value: string) => {
    setError("");
    if (value === "here") {
      setTarget({ kind: "here" });
      setParent(defaultParent);
    } else if (value === "pick") {
      void pickFolder();
    } else if (value.startsWith("m:")) {
      const c = collections?.find((x) => x.id === value.slice(2));
      if (c) {
        setParent("");
        setTarget({ kind: "managed", id: c.id, name: c.name });
      }
    }
  };

  const ready = Boolean(name.trim()) && !busy && (here || (target.kind === "managed" ? Boolean(target.id) : true));

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const trimmed = name.trim();
      if (target.kind === "here") {
        const json = doc ?? (await apiBackend.read(pane.root, path)).json;
        const created = await apiBackend.createWith(pane.root, parent, trimmed, json, unsaved ? undefined : path, own);
        await pane.refresh();
        apiBackend.notifyChanged(pane.root);
        onDone({ where: "here", path: created });
        return;
      }
      const keep = keepFolders && Boolean(sourceFolders);
      const done = await apiBackend.copyRequest(pane.root, path, doc, copyTargetOf(target), keep ? "" : parent, keep, trimmed, own);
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
      if (openAfter && onOpenCollection) onOpenCollection(target.kind === "managed" ? { collectionId: target.id, name: target.name } : { folder: target.folder, name: target.name });
      onDone({ where: "other", root: done.root, path: done.path, name: target.name, removedSource: removed });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => !busy && onDone(null);
  const targetValue = target.kind === "here" ? "here" : target.kind === "managed" ? (target.id ? `m:${target.id}` : "") : "folder";
  const folderListBusy = !here && otherFolders === null && !(target.kind === "managed" && !target.id);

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
          {unsaved && mode === "save" && <div className="api-muted api-save-note">{t("apiUx.save.note")}</div>}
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
          <div className="api-save-field">
            <span className="api-save-label">{t("apiUx.save.collection")}</span>
            <span className="api-save-target">
              <select className="text-input" value={targetValue} onChange={(e) => chooseTarget(e.target.value)}>
                <option value="here" disabled={pane.readOnly}>
                  {t("apiUx.save.thisCollection", { name: pane.snapshot.name })}
                </option>
                {collections === null && <option value="">…</option>}
                {target.kind === "managed" && !target.id && <option value="">{t("api.more.copy.noCollections")}</option>}
                {(collections ?? []).map((c) => (
                  <option key={c.id} value={`m:${c.id}`}>
                    {c.name}
                  </option>
                ))}
                {target.kind === "folder" && <option value="folder">{target.folder}</option>}
                <option value="pick">{t("api.more.copy.folderCollection")}</option>
              </select>
              {target.kind === "folder" && (
                <button type="button" className="btn-ghost btn-xs" title={t("api.more.copy.pickFolder")} onClick={() => void pickFolder()}>
                  <FolderOpen size={12} />
                </button>
              )}
            </span>
          </div>
          {!here && sourceFolders && (
            <label className="checkbox-row">
              <input type="checkbox" checked={keepFolders} onChange={(e) => setKeepFolders(e.target.checked)} />
              <span>
                {t("api.more.copy.keepFolders")} <span className="mono api-muted">{sourceFolders}</span>
              </span>
            </label>
          )}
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
                  <span>{t("apiUx.save.root", { name: target.kind === "here" ? pane.snapshot.name : target.name })}</span>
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
          {!here && drafts && !unsaved && (
            <label className="checkbox-row">
              <input type="checkbox" checked={removeAfter} onChange={(e) => setRemoveAfter(e.target.checked)} />
              <span>{t("api.more.copy.removeDraft")}</span>
            </label>
          )}
          {!here && onOpenCollection && (
            <label className="checkbox-row">
              <input type="checkbox" checked={openAfter} onChange={(e) => setOpenAfter(e.target.checked)} />
              <span>{t("api.more.copy.openAfter")}</span>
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
