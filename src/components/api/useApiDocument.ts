// Loads one collection file (request, folder.yml, opencollection.yml, environment) for editing,
// tracks unsaved edits against what was loaded, and saves it back with conflict detection:
// `api_write` refuses ("conflict: ...") when the file changed since it was read.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiBackend } from "../../services/apiBackend";
import { sameJson, setIn, type Json } from "../../utils/apiJson";
import { useApiPane } from "./context";

export interface ApiDocument {
  /** The edited document (null until loaded). */
  doc: Json | null;
  /** The document as loaded / last saved. */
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
}

/** Edits the collection file at `path` (relative to the collection root). */
export function useApiDocument(path: string, onDirty?: (dirty: boolean) => void, options?: ApiDocumentOptions): ApiDocument {
  const { root, diskVersion, toast } = useApiPane();
  const [doc, setDocState] = useState<Json | null>(null);
  const [base, setBase] = useState<Json | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<"disk" | "save" | null>(null);
  const hash = useRef<string | undefined>(undefined);
  const docRef = useRef(doc);
  docRef.current = doc;
  const baseRef = useRef(base);
  baseRef.current = base;
  const fallback = useRef(options?.fallback);
  fallback.current = options?.fallback;
  const dirty = useMemo(() => Boolean(doc && base && !sameJson(doc, base)), [doc, base]);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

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

  // First load, and the file moved (rename / move in the tree).
  const loadedPath = useRef<string | null>(null);
  useEffect(() => {
    const first = loadedPath.current === null;
    loadedPath.current = path;
    if (first || !dirtyRef.current) {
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
  }, [path]);

  // Changed on disk (elsewhere, or by another pane).
  const seenVersion = useRef(diskVersion);
  useEffect(() => {
    if (seenVersion.current === diskVersion) return;
    seenVersion.current = diskVersion;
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

  const setDoc = useCallback((next: Json | ((prev: Json) => Json)) => {
    setDocState((d) => (d === null ? d : typeof next === "function" ? next(d) : next));
  }, []);

  const save = useCallback(
    async (overwrite = false) => {
      const d = docRef.current;
      if (!d) return false;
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
