// Loads one collection file (request, folder.yml, opencollection.yml, environment) for editing,
// tracks unsaved edits against what was loaded, and saves it back with conflict detection:
// `api_write` refuses ("conflict: ...") when the file changed since it was read. A request that is
// not in the collection yet (`unsaved`) is edited in memory only; the pane saves it through the
// "Save request" dialog.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiBackend } from "../../services/apiBackend";
import { sameJson, setIn, type Json } from "../../utils/apiJson";
import { useApiPane } from "./context";

export interface ApiDocument {
  /** The edited document (null until loaded). */
  doc: Json | null;
  /** The document as loaded / last saved (an unsaved request: what it started as). */
  base: Json | null;
  setDoc: (next: Json | ((prev: Json) => Json)) => void;
  dirty: boolean;
  loading: boolean;
  /** Reading failed (and there was no fallback). */
  error: string;
  /**
   * "disk": the file changed elsewhere while there are unsaved edits; "save": saving found the
   * file changed since it was read.
   */
  conflict: "disk" | "save" | null;
  /** Saves; `overwrite` ignores changes made elsewhere. Resolves to whether it was written. */
  save: (overwrite?: boolean) => Promise<boolean>;
  /** Reads the file again, dropping unsaved edits. */
  reload: () => Promise<void>;
  /** Keeps the unsaved edits after a change on disk (the next save overwrites it). */
  keepMine: () => void;
}

export interface ApiDocumentOptions {
  /** Used when the file cannot be read (e.g. a folder without folder.yml); saving creates it. */
  fallback?: Json;
  /** A request not in the collection yet: edited in memory from `doc` (`base`: what it started as). */
  unsaved?: { doc: Json; base: Json };
  /** Every edit of an unsaved document. */
  onChange?: (doc: Json) => void;
  /** Changes when the file was just written with the edited content (first save, save as): read it again, edits or not. */
  reloadKey?: number;
}

/** Edits the collection file at `path` (relative to the collection root). */
export function useApiDocument(path: string, onDirty?: (dirty: boolean) => void, options?: ApiDocumentOptions): ApiDocument {
  const { root, diskVersion, toast } = useApiPane();
  const unsaved = options?.unsaved;
  const isUnsaved = Boolean(unsaved);
  const [doc, setDocState] = useState<Json | null>(unsaved?.doc ?? null);
  const [base, setBase] = useState<Json | null>(unsaved?.base ?? null);
  const [loading, setLoading] = useState(!unsaved);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<"disk" | "save" | null>(null);
  const hash = useRef<string | undefined>(undefined);
  const docRef = useRef(doc);
  docRef.current = doc;
  const fallback = useRef(options?.fallback);
  fallback.current = options?.fallback;
  const onChange = useRef(options?.onChange);
  onChange.current = options?.onChange;
  const unsavedRef = useRef(isUnsaved);
  unsavedRef.current = isUnsaved;
  const dirty = useMemo(() => Boolean(doc && base && !sameJson(doc, base)), [doc, base]);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const reloadKey = options?.reloadKey ?? 0;

  const read = useCallback(async () => {
    try {
      const f = await apiBackend.read(root, path);
      return { json: f.json ?? {}, hash: f.hash as string | undefined };
    } catch (e) {
      if (fallback.current) return { json: fallback.current, hash: undefined };
      throw e;
    }
  }, [root, path]);

  const reload = useCallback(async () => {
    if (unsavedRef.current) return;
    setLoading(true);
    try {
      const f = await read();
      hash.current = f.hash;
      setBase(f.json);
      setDocState(f.json);
      setError("");
      setConflict(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [read]);

  // First load; the file moved (rename / move in the tree); the tab now shows a file just written.
  const loaded = useRef<{ path: string; key: number; unsaved: boolean } | null>(null);
  useEffect(() => {
    const before = loaded.current;
    loaded.current = { path, key: reloadKey, unsaved: isUnsaved };
    if (isUnsaved) return;
    if (!before || before.unsaved || before.key !== reloadKey || !dirtyRef.current) {
      void reload();
      return;
    }
    // Renamed while edited: take the new file as base, keep the edits but with the new name.
    void read()
      .then((f) => {
        hash.current = f.hash;
        setBase(f.json);
        const name = (f.json.info as Json | undefined)?.name;
        if (name !== undefined) setDocState((d) => (d ? setIn(d, ["info", "name"], name) : d));
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, reloadKey, isUnsaved]);

  // Changed on disk (elsewhere, or by another pane).
  const seenVersion = useRef(diskVersion);
  useEffect(() => {
    if (seenVersion.current === diskVersion) return;
    seenVersion.current = diskVersion;
    if (unsavedRef.current) return;
    void read()
      .then((f) => {
        if (f.hash === hash.current) return;
        if (!dirtyRef.current) {
          hash.current = f.hash;
          setBase(f.json);
          setDocState(f.json);
          setError("");
        } else if (f.hash !== undefined) {
          setConflict("disk");
        }
      })
      .catch(() => undefined);
  }, [diskVersion, read]);

  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);

  // An unsaved request's edits go to the pane (which keeps them on this computer).
  const reported = useRef(doc);
  useEffect(() => {
    if (!isUnsaved || !doc || doc === reported.current) return;
    reported.current = doc;
    onChange.current?.(doc);
  }, [doc, isUnsaved]);

  const setDoc = useCallback((next: Json | ((prev: Json) => Json)) => {
    setDocState((d) => (d === null ? d : typeof next === "function" ? next(d) : next));
  }, []);

  const save = useCallback(
    async (overwrite = false) => {
      const d = docRef.current;
      // An unsaved request has no file yet: the pane's save dialog creates it.
      if (!d || unsavedRef.current) return false;
      try {
        hash.current = await apiBackend.write(root, path, d, overwrite ? undefined : hash.current);
        setBase(d);
        setConflict(null);
        apiBackend.notifyChanged(root);
        return true;
      } catch (e) {
        const msg = String(e);
        if (/conflict:/.test(msg)) setConflict("save");
        else toast(msg);
        return false;
      }
    },
    [root, path, toast]
  );

  const keepMine = useCallback(() => {
    // The next save overwrites what is on disk now.
    void read()
      .then((f) => {
        hash.current = f.hash;
      })
      .catch(() => undefined);
    setConflict(null);
  }, [read]);

  return { doc, base, setDoc, dirty, loading, error, conflict, save, reload, keepMine };
}
