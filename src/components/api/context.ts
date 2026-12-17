// What every part of an API pane shares: the open collection, the selected environment, the
// pane's host functions, and the variables the focused request sees (for `{{var}}` highlighting).
import { createContext, useContext, useEffect, useRef } from "react";
import type { ApiItemKind, ApiNextermSettings, ApiRequestSettings, ApiSnapshot } from "../../types/api";
import type { ConfirmAnswer, ConfirmRequest } from "../ConfirmDialog";
import { EMPTY_VAR_INDEX, type VarIndex } from "../../utils/apiVars";

/** A tab the pane can open (requests, and the collection's own pages). */
export type ApiTabRequest =
  | {
      kind: "request";
      path: string;
      itemKind: ApiItemKind;
      /** Not in the collection yet: the id of the unsaved draft (`path` is where it would go). */
      draft?: string;
      /** Bumped when the tab's request was just written to a new file (first save, save as). */
      rev?: number;
    }
  | { kind: "environments"; env?: string }
  | { kind: "globals" }
  | { kind: "cookies" }
  | { kind: "collection" }
  | { kind: "folder"; path: string }
  | { kind: "history" }
  | { kind: "runner"; folder?: string };

export interface ApiPaneContextValue {
  /** The pane (`instance_id` of the `api_*` commands that take one). */
  paneId: string;
  /** Root folder of the collection (`root` of the file commands). */
  root: string;
  /** `id:...` / `path:...`: key of this computer's state of the collection. */
  collectionKey: string;
  /** In Nexterm's data folder (else a folder of the user's, which can be shown in Explorer). */
  managed: boolean;
  snapshot: ApiSnapshot;
  settings: ApiNextermSettings;
  /** Selected environment name ("" for none). */
  environment: string;
  readOnly: boolean;
  /** Bumped whenever the collection changed on disk (edited elsewhere, git pull). */
  diskVersion: number;
  toast: (message: string) => void;
  ask: (req: ConfirmRequest) => Promise<ConfirmAnswer>;
  /** Re-read the tree, environments and settings. */
  refresh: () => Promise<void>;
  openTab: (tab: ApiTabRequest) => void;
  /** The pane's route as the timeline shows it ("直连", "经 prod-bastion" ...). */
  routeLabel: string;
  /** "Generate code" for a request (`item`: its unsaved edits). */
  showCode: (path: string, item?: Record<string, unknown>) => void;
  /** Response layout of request editors (the preference; editors fall back to stacked when narrow). */
  layout: "vertical" | "horizontal";
  /** Scripts of the collection run (managed, or trusted by the user). */
  trusted: boolean;
  /**
   * Opens an HTTP request (`item`: its unsaved edits) in the browser through a local forward of
   * the pane's route. `requestSettings` here and below: an unsaved request's own settings
   * (`requestSettingsArg`), which the backend takes instead of `nexterm.json`'s.
   */
  openInBrowser: (path: string, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => void;
  /** "Copy as command": curl (HTTP / GraphQL), grpcurl (gRPC) or websocat (WebSocket); `item`: unsaved edits. */
  copyCommand: (path: string, kind: ApiItemKind, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => void;
  /** "Run in terminal": in a terminal where the route leads (the route's SSH session, its node, else a local CMD). */
  runInTerminal: (path: string, kind: ApiItemKind, item?: Record<string, unknown>, requestSettings?: ApiRequestSettings) => void;
  /** The "run in terminal" menu label for the current route. */
  runInTerminalLabel: string;
  /** "Save as port forwarding rule": the request's host and port as a local forward of the route's SSH session. */
  saveForwardRule: (path: string, kind: ApiItemKind, item?: Record<string, unknown>) => void;
  /** Why the route has no SSH session to keep the rule in (the item is disabled). */
  forwardRuleBlocked?: string;
  /** The import dialog, importing into `parent` (a folder path, "" for the root) by default. */
  showImport: (parent?: string) => void;
  /** The collection export dialog. */
  showExport: () => void;
  /**
   * The "Save request" / "Save as" dialog (name, folder, collection). `tabId`: the tab whose content
   * it is (that tab then shows the new request); `doc`: the content (else the file at `path`).
   * Resolves to whether it was saved.
   */
  saveRequest: (req: SaveRequestAsk) => Promise<boolean>;
  /** A new, unsaved request tab of `kind` in folder `parent` (nothing is written until it is saved). */
  newRequest: (kind: import("../../utils/apiUx").RequestKind, parent: string) => void;
  /**
   * Changes an unsaved request's draft (its own proxy / certificate check: `withDraftProxy`,
   * `withDraftTls`); kept on this computer with the draft, its editor gets the new draft at once.
   */
  updateDraft: (id: string, change: (d: import("../../utils/apiUx").UnsavedDraft) => import("../../utils/apiUx").UnsavedDraft) => void;
  /** A tab's actions: its keyboard shortcuts, and saving when it is closed. */
  registerTab: (tabId: string, get: (() => TabActions) | null) => void;
  /** The pane's console (requests sent and script output, `ApiConsole.tsx`). */
  console?: import("../../utils/apiConsole").ConsoleStore;
}

/** What a tab does on the pane's shortcuts (Ctrl+Enter, Ctrl+S, Ctrl+Shift+S) and when it is closed with edits. */
export interface TabActions {
  send?: () => void;
  /** Saves; resolves to whether it was saved. */
  save?: () => Promise<boolean>;
  saveAs?: () => void;
}

export interface SaveRequestAsk {
  mode: "save" | "saveAs";
  /** The tab whose content it is (absent: from the tree, no tab). */
  tabId?: string;
  kind: import("../../utils/apiUx").RequestKind;
  /** The request on disk (save as of a saved request); for an unsaved one, its virtual path. */
  path: string;
  /** The content to write (with unsaved edits); absent: the file at `path`. */
  doc?: Record<string, unknown>;
}

export const ApiPaneContext = createContext<ApiPaneContextValue | null>(null);

/**
 * Registers a tab's actions with its pane: the pane runs them on its keyboard shortcuts while the
 * tab is the active one (wherever the focus is inside the pane), and `save` when the tab is closed.
 */
export function useTabActions(tabId: string, actions: TabActions): void {
  const { registerTab } = useApiPane();
  const ref = useRef(actions);
  ref.current = actions;
  useEffect(() => {
    registerTab(tabId, () => ref.current);
    return () => registerTab(tabId, null);
  }, [tabId, registerTab]);
}

export function useApiPane(): ApiPaneContextValue {
  const v = useContext(ApiPaneContext);
  if (!v) throw new Error("useApiPane outside an API pane");
  return v;
}

/** Variables of the request being edited (empty outside a request editor). */
export const VarIndexContext = createContext<VarIndex>(EMPTY_VAR_INDEX);

export const useVarIndex = () => useContext(VarIndexContext);

/**
 * Props of a request editor tab. The HTTP editor is `HttpEditor`; GraphQL, gRPC and WebSocket
 * editors implement the same props (see `editors.ts`). Everything else comes from
 * `useApiPane()`; `useApiDocument(path, onDirty)` loads, tracks and saves the request file.
 */
export interface RequestEditorProps {
  /** Stable id of the tab. */
  tabId: string;
  /** The request file, relative to the collection root (changes on rename / move). */
  path: string;
  kind: ApiItemKind;
  /** The tab is the one shown (hidden tabs stay mounted and keep their state). */
  visible: boolean;
  /** Unsaved changes: the tab shows a dot and closing it (or the pane) asks first. */
  onDirty: (dirty: boolean) => void;
  /** Not in the collection yet: its draft (edited in memory, kept on this computer until saved). */
  draft?: import("../../utils/apiUx").UnsavedDraft;
  /** Every edit of an unsaved request (the pane keeps it). */
  onDraftChange?: (doc: Record<string, unknown>) => void;
  /** Bumped when the tab now shows a file just written with its content: the editor reads it again. */
  rev?: number;
}

/** What the app gives API panes (`PaneExtras.apiHost`). */
export interface ApiPaneHost {
  /** Saved sessions (the route picker offers the SSH ones). */
  sessions: import("../../types/domain").SessionConfig[];
  /** Saved sessions with a connected SSH pane in this window (the backend reuses that connection). */
  openSessionIds: string[];
  /** The app's modal question. */
  ask: (req: ConfirmRequest) => Promise<ConfirmAnswer>;
  /** Updates fields of a saved session ("save route to session"); resolves to whether it was saved. */
  onSaveSession: (sessionId: string, patch: Partial<import("../../types/domain").SessionConfig>) => Promise<boolean>;
  /** Opens a collection (just imported) in a new API tab. */
  onOpenCollection?: (target: { collectionId?: string; folder?: string; name: string }) => void;
  /** Connected SSH panes of this window, saved sessions or not (routes through a pane, "run in terminal"). */
  sshPanes?: import("../../utils/apiRoute").SshPaneRef[];
  /** Opens a terminal session in a new tab; `reuseFrom`: the SSH pane whose connection it opens a shell on. */
  openTerminal?: (session: import("../../types/domain").SessionConfig, reuseFrom?: string) => void;
}
