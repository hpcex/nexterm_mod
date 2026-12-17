// Import into the API workbench: pasted text (curl / grpcurl / websocat, or a file's contents),
// picked or dropped files, or a folder (Bruno .bru collections, Postman v3, .http files). The
// importers (`utils/apiImport`, loaded on first use) turn them into a collection, which the
// backend writes (`api_import`) as a new collection in Nexterm's data folder or a folder of the
// user's, or as a new folder inside the open collection.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ClipboardPaste, FileUp, FolderOpen, Loader2, Upload, X } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { ImportedCollection, ImportedItem, ImportFile, ImportFormat } from "../../utils/apiImport";
import { detectImportFormat, detectTextFormat, importFiles, importText } from "../../utils/apiImport";
import { folderPaths } from "../../utils/apiPaneOps";
import { useApiPane } from "./context";

const FORMATS: ImportFormat[] = ["postman", "postman-v3", "openapi", "insomnia", "bruno", "opencollection", "har", "http", "graphql", "proto", "curl", "grpcurl", "websocat"];

type Source = "paste" | "files" | "folder";
type Target = "into" | "managed" | "folder";

function countItems(items: ImportedItem[]): { folders: number; requests: number } {
  let folders = 0;
  let requests = 0;
  for (const i of items) {
    if (i.kind === "folder") {
      folders++;
      const c = countItems(i.items);
      folders += c.folders;
      requests += c.requests;
    } else requests++;
  }
  return { folders, requests };
}

export interface ImportDialogProps {
  /** Folder of the open collection to import into ("" for its root). */
  parent?: string;
  onClose: () => void;
  /** Opens a new collection (after importing as one). */
  onOpenCollection?: (target: { collectionId?: string; folder?: string; name: string }) => void;
}

export const ImportDialog: React.FC<ImportDialogProps> = ({ parent, onClose, onOpenCollection }) => {
  const { t } = useTranslation();
  const pane = useApiPane();
  const [source, setSource] = useState<Source>("paste");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<ImportFile[]>([]);
  const [folder, setFolder] = useState("");
  const [format, setFormat] = useState<ImportFormat | "">("");
  const [name, setName] = useState("");
  const [groupBy, setGroupBy] = useState<"tags" | "path">("tags");
  const [preserveScripts, setPreserveScripts] = useState(false);
  const [graphqlUrl, setGraphqlUrl] = useState("");
  const [grpcUrl, setGrpcUrl] = useState("");
  const [preview, setPreview] = useState<{ collection: ImportedCollection; format: ImportFormat } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<Target>(pane.readOnly ? "managed" : "into");
  const [into, setInto] = useState(parent ?? "");
  const [targetFolder, setTargetFolder] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folders = useMemo(() => folderPaths(pane.snapshot.tree), [pane.snapshot.tree]);

  const detected = useMemo(() => {
    if (source === "paste") return detectTextFormat(text);
    return files.length ? detectImportFormat(files) : null;
  }, [source, text, files]);
  const effective = format || detected;

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose, busy]);

  // Anything changed: the preview is stale.
  useEffect(() => {
    setPreview(null);
    setError("");
  }, [source, text, files, format, name, groupBy, preserveScripts, graphqlUrl, grpcUrl]);

  const readFiles = async (list: FileList | File[]) => {
    const out: ImportFile[] = [];
    for (const f of Array.from(list)) {
      if (f.size > 32 * 1024 * 1024) {
        setError(t("api.import.tooLarge", { name: f.name }));
        continue;
      }
      out.push({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, text: await f.text() });
    }
    setFiles(out);
    setFolder("");
    setSource("files");
  };

  const pickFolder = async () => {
    const dir = await backend.pickDirectory(t("api.import.pickFolder"));
    if (!dir) return;
    setBusy(true);
    try {
      const list = await apiBackend.readFolder(dir);
      setFiles(list);
      setFolder(dir);
      setSource("folder");
      if (!name) setName(dir.split(/[\\/]/).filter(Boolean).pop() ?? "");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async (): Promise<{ collection: ImportedCollection; format: ImportFormat } | null> => {
    setError("");
    try {
      const options = {
        format: format || undefined,
        name: name.trim() || undefined,
        groupBy,
        preserveScripts,
        graphqlUrl: graphqlUrl.trim() || undefined,
        grpcUrl: grpcUrl.trim() || undefined,
        protoDescribe: apiBackend.protoDescribe,
      };
      const r = source === "paste" ? await importText(text, options) : await importFiles(files, options);
      const collection: ImportedCollection =
        r.kind === "collection"
          ? r.collection
          : { name: name.trim() || r.item.name || t("api.import.single"), root: {}, items: [r.item], environments: [], secrets: [], warnings: r.warnings };
      if (name.trim()) collection.name = name.trim();
      const p = { collection, format: r.format };
      setPreview(p);
      return p;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };

  const doImport = async () => {
    setBusy(true);
    try {
      const p = preview ?? (await run());
      if (!p) return;
      const dest =
        target === "into"
          ? ({ kind: "into", root: pane.root, parent: into } as const)
          : target === "folder"
            ? ({ kind: "folder", folder: targetFolder } as const)
            : ({ kind: "managed" } as const);
      if (target === "folder" && !targetFolder) {
        setError(t("api.import.needFolder"));
        return;
      }
      const done = await apiBackend.importCollection(dest, p.collection);
      if (target === "into") {
        await pane.refresh();
        apiBackend.notifyChanged(pane.root);
        pane.toast(
          done.folder
            ? t("api.import.doneInto", { count: done.requests, folder: done.folder }) + (done.environments.length ? ` · ${t("api.more.import.envsAdded", { names: done.environments.join(", ") })}` : "")
            : t("api.more.import.envsAdded", { names: done.environments.join(", ") || "—" })
        );
      } else {
        pane.toast(t("api.import.doneNew", { count: done.requests, name: p.collection.name }));
        onOpenCollection?.({ collectionId: done.collectionId, folder: target === "folder" ? done.root : undefined, name: p.collection.name });
      }
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const counts = preview ? countItems(preview.collection.items) : null;
  const ready = source === "paste" ? Boolean(text.trim()) : files.length > 0;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        className={`modal-panel api-import-dialog ${dragOver ? "drag-over" : ""}`}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files.length) void readFiles(e.dataTransfer.files);
        }}
      >
        <div className="modal-header">
          <h3>{t("api.import.title")}</h3>
          <button type="button" className="btn-ghost btn-xs" onClick={onClose} disabled={busy}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body api-import-body">
          <div className="api-seg">
            <button type="button" className={`btn-ghost btn-xs ${source === "paste" ? "active" : ""}`} onClick={() => setSource("paste")}>
              <ClipboardPaste size={12} /> {t("api.import.paste")}
            </button>
            <button type="button" className={`btn-ghost btn-xs ${source === "files" ? "active" : ""}`} onClick={() => fileInput.current?.click()}>
              <FileUp size={12} /> {t("api.import.files")}
            </button>
            <button type="button" className={`btn-ghost btn-xs ${source === "folder" ? "active" : ""}`} onClick={() => void pickFolder()}>
              <FolderOpen size={12} /> {t("api.import.folder")}
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) void readFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
          {source === "paste" ? (
            <textarea className="text-input api-import-text" spellCheck={false} placeholder={t("api.import.pastePlaceholder")} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          ) : (
            <div className="api-import-files">
              {folder && <div className="api-import-folder">{folder}</div>}
              <div className="api-muted">{t("api.import.fileCount", { count: files.length })}</div>
              <ul>
                {files.slice(0, 8).map((f) => (
                  <li key={f.path}>{f.path}</li>
                ))}
                {files.length > 8 && <li className="api-muted">…</li>}
              </ul>
            </div>
          )}
          <div className="api-muted api-import-drop">{t("api.import.dropHint")}</div>
          <div className="api-form-row">
            <span className="api-form-label">{t("api.import.format")}</span>
            <select className="text-input" value={format} onChange={(e) => setFormat(e.target.value as ImportFormat | "")}>
              <option value="">{detected ? t("api.import.auto", { format: t(`api.import.f.${detected}`) }) : t("api.import.autoNone")}</option>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {t(`api.import.f.${f}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="api-form-row">
            <span className="api-form-label">{t("api.import.name")}</span>
            <input className="text-input" value={name} placeholder={t("api.import.namePlaceholder")} onChange={(e) => setName(e.target.value)} />
          </div>
          {effective === "openapi" && (
            <div className="api-form-row">
              <span className="api-form-label">{t("api.import.groupBy")}</span>
              <select className="text-input" value={groupBy} onChange={(e) => setGroupBy(e.target.value as "tags" | "path")}>
                <option value="tags">{t("api.import.byTags")}</option>
                <option value="path">{t("api.import.byPath")}</option>
              </select>
            </div>
          )}
          {(effective === "postman" || effective === "postman-v3") && (
            <div className="api-form-row">
              <span className="api-form-label" />
              <label className="checkbox-row">
                <input type="checkbox" checked={preserveScripts} onChange={(e) => setPreserveScripts(e.target.checked)} />
                <span>{t("api.import.preserveScripts")}</span>
              </label>
            </div>
          )}
          {effective === "proto" && (
            <div className="api-form-row">
              <span className="api-form-label">{t("api.more.import.grpcUrl")}</span>
              <input className="text-input" value={grpcUrl} placeholder="grpc://localhost:50051" onChange={(e) => setGrpcUrl(e.target.value)} />
            </div>
          )}
          {effective === "proto" && <div className="api-muted api-section-hint">{t("api.more.import.protoHint")}</div>}
          {preview?.collection.environmentsOnly && <div className="api-muted api-section-hint">{t("api.more.import.envOnlyHint")}</div>}
          {effective === "graphql" && (
            <div className="api-form-row">
              <span className="api-form-label">{t("api.import.graphqlUrl")}</span>
              <input className="text-input" value={graphqlUrl} placeholder="https://api.example.com/graphql" onChange={(e) => setGraphqlUrl(e.target.value)} />
            </div>
          )}
          <div className="api-section-title">{t("api.import.target")}</div>
          {!pane.readOnly && (
            <label className="radio-row api-import-target">
              <input type="radio" checked={target === "into"} onChange={() => setTarget("into")} />
              <span>{t("api.import.into", { name: pane.snapshot.name })}</span>
              <select className="text-input" value={into} disabled={target !== "into"} onChange={(e) => setInto(e.target.value)}>
                <option value="">{t("api.import.rootFolder")}</option>
                {folders.map((f) => (
                  <option key={f.path} value={f.path}>
                    {"  ".repeat(f.depth + 1)}
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="radio-row api-import-target">
            <input type="radio" checked={target === "managed"} onChange={() => setTarget("managed")} />
            <span>{t("api.import.managed")}</span>
          </label>
          <label className="radio-row api-import-target">
            <input type="radio" checked={target === "folder"} onChange={() => setTarget("folder")} />
            <span>{t("api.import.newFolder")}</span>
            <input className="text-input" readOnly value={targetFolder} placeholder={t("api.import.pickTarget")} disabled={target !== "folder"} />
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={target !== "folder"}
              onClick={() =>
                void backend.pickDirectory(t("api.import.pickTarget")).then((d) => {
                  if (d) setTargetFolder(d);
                })
              }
            >
              <FolderOpen size={12} />
            </button>
          </label>
          {preview && counts && (
            <div className="api-import-preview">
              <div>
                <strong>{preview.collection.name}</strong> · {t(`api.import.f.${preview.format}`)} ·{" "}
                {t("api.import.summary", { requests: counts.requests, folders: counts.folders, envs: preview.collection.environments.length })}
                {preview.collection.globals?.length ? ` · ${t("api.import.globals", { count: preview.collection.globals.length })}` : ""}
              </div>
              {preview.collection.warnings.length > 0 && (
                <details className="api-import-warnings" open={preview.collection.warnings.length <= 5}>
                  <summary>
                    <AlertTriangle size={12} /> {t("api.import.warnings", { count: preview.collection.warnings.length })}
                  </summary>
                  <ul>
                    {preview.collection.warnings.slice(0, 200).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          {error && <pre className="api-raw api-danger">{error}</pre>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-ghost btn-sm" disabled={!ready || busy} onClick={() => void run()}>
            {t("api.import.preview")}
          </button>
          <span className="api-spacer" />
          <button type="button" className="btn-ghost btn-sm" onClick={onClose} disabled={busy}>
            {t("api.import.cancel")}
          </button>
          <button type="button" className="btn-primary btn-sm" disabled={!ready || busy || !effective} onClick={() => void doImport()}>
            {busy ? <Loader2 size={12} className="spin" /> : <Upload size={12} />} {t("api.import.import")}
          </button>
        </div>
      </div>
    </div>
  );
};
