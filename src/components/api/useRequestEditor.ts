// What every request editor (HTTP / GraphQL, gRPC, WebSocket) shares: the request document (a
// file of the collection, or an unsaved draft kept by the pane), saving and "save as" through the
// pane, the pane's keyboard shortcuts, and the request / response split (side by side by default,
// stacked when the editor is too narrow; the ratio is kept per layout on this computer).
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { clampSplit, effectiveLayout, parseSplits, SPLIT_MIN, type ApiLayout, type RequestKind } from "../../utils/apiUx";
import { useApiDocument, type ApiDocument } from "./useApiDocument";
import { useApiPane, useTabActions, type RequestEditorProps } from "./context";

/** The request document of an editor tab: its file, or its draft when it is not saved yet. */
export function useRequestDocument(p: RequestEditorProps): ApiDocument {
  return useApiDocument(p.path, p.onDirty, {
    unsaved: p.draft ? { doc: p.draft.doc, base: p.draft.base } : undefined,
    onChange: p.onDraftChange,
    reloadKey: p.rev,
  });
}

/**
 * Save (an unsaved request opens the "Save request" dialog), save as, and the tab's shortcuts:
 * Ctrl+Enter runs `send`, Ctrl+S saves, Ctrl+Shift+S saves as.
 */
export function useRequestActions(p: RequestEditorProps, d: ApiDocument, send: () => void) {
  const pane = useApiPane();
  const kind = p.kind as RequestKind;
  const save = async (): Promise<boolean> => {
    if (p.draft) return pane.saveRequest({ mode: "save", tabId: p.tabId, kind, path: p.path, doc: d.doc ?? undefined });
    if (pane.readOnly) return false;
    return d.save();
  };
  const saveAs = () => void pane.saveRequest({ mode: "saveAs", tabId: p.tabId, kind, path: p.path, doc: d.doc ?? undefined });
  useTabActions(p.tabId, { send, save, saveAs });
  return { save, saveAs, unsaved: Boolean(p.draft), canSave: Boolean(p.draft) || (!pane.readOnly && d.dirty) };
}

// ---- the request / response split

const SPLIT_KEY = "nexterm.api.split";
const splitListeners = new Set<() => void>();

function readSplits(): Record<ApiLayout, number> {
  try {
    return parseSplits(localStorage.getItem(SPLIT_KEY));
  } catch {
    return parseSplits(null);
  }
}

function writeSplit(layout: ApiLayout, ratio: number) {
  try {
    localStorage.setItem(SPLIT_KEY, JSON.stringify({ ...readSplits(), [layout]: ratio }));
  } catch {
    /* a convenience */
  }
  for (const f of splitListeners) f();
}

export interface RequestSplit {
  /** Ref of the box holding request, splitter and response. */
  boxRef: (el: HTMLDivElement | null) => void;
  horizontal: boolean;
  /** Style of the request side. */
  reqStyle: React.CSSProperties;
  startDrag: (e: React.MouseEvent) => void;
}

/**
 * The split of an editor: the pane's preferred layout, stacked while the box is narrower than
 * two columns need, the ratio kept per layout and shared by all editors, each side with a
 * minimum size.
 */
export function useRequestSplit(): RequestSplit {
  const pane = useApiPane();
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!box) return;
    const measure = () => setSize((s) => (s.w === box.clientWidth && s.h === box.clientHeight ? s : { w: box.clientWidth, h: box.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [box]);
  const layout = effectiveLayout(pane.layout, size.w);
  const horizontal = layout === "horizontal";
  const [ratios, setRatios] = useState(readSplits);
  useEffect(() => {
    const f = () => setRatios(readSplits());
    splitListeners.add(f);
    return () => void splitListeners.delete(f);
  }, []);
  const [minA, minB] = SPLIT_MIN[layout];
  const length = horizontal ? size.w : size.h;
  const ratio = clampSplit(ratios[layout], length, minA, minB);
  const latest = useRef({ layout, minA, minB });
  latest.current = { layout, minA, minB };

  const startDrag = useCallback(
    (e: React.MouseEvent) => {
      if (!box) return;
      e.preventDefault();
      const { layout: l, minA: a, minB: b } = latest.current;
      const across = l === "horizontal";
      let last: number | null = null;
      const move = (ev: MouseEvent) => {
        const r = box.getBoundingClientRect();
        const len = across ? r.width : r.height;
        if (!len) return;
        const f = clampSplit(across ? (ev.clientX - r.left) / len : (ev.clientY - r.top) / len, len, a, b);
        last = f;
        setRatios((x) => ({ ...x, [l]: f }));
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        document.body.classList.remove("api-dragging", "api-dragging-row");
        if (last !== null) writeSplit(l, last);
      };
      document.body.classList.add(across ? "api-dragging" : "api-dragging-row");
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    },
    [box]
  );

  return { boxRef: setBox, horizontal, reqStyle: { flexBasis: `${ratio * 100}%` }, startDrag };
}
