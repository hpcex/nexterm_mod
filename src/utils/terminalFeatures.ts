import type { IDisposable, Terminal } from "@xterm/xterm";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { AppSettings, AutofillField, ClipboardPermission, QuickCommand, SessionConfig, TerminalOptions } from "../types/domain";
import { metaKeyOf } from "../types/domain";
import { backend } from "../services/backend";
import { commandHistory, sameDirectory } from "./commandHistory";
import { paneCwd } from "./paneCwd";
import { safeForCompletion, sensitivePrompt } from "./completionSafety";
import { DirectoryCache, directoryMatches, directoryTarget, normalizeCwd, windowsPromptCwd } from "./directoryCompletion";
import { InputTracker, logicalStart } from "./inputTracker";
import {
  decideAction,
  manualItems,
  matchPrompt,
  noteRecentOnekey,
  promptField,
  rankMatches,
  recentOnekeys,
  type AutoSent,
  type CompiledOnekey,
  type OnekeyMatch,
} from "./onekey";
import { OutputFolder, type FoldHost } from "./outputFold";
import { ScreenOverlay } from "./screenOverlay";
import { computeCandidates, commandOfInput, loadCatalog, loadOptions, type Candidate, type CatalogEntry, type CommandOption } from "./autoComplete";
import { autoCompleteOf, historyOf, mouseOf, onekeyOf } from "./settingsDefaults";

/** Where a popup goes: under (or above) the cursor row, px inside the pane's terminal mount. */
interface CursorPlace {
  left: number;
  top: number;
  above: boolean;
}

/** OneKeys listed at a prompt (or opened by hand). */
export interface OnekeyPopupState extends CursorPlace {
  /** What can be sent; the list always ends with an "Add OneKey" row (index items.length). */
  items: OnekeyMatch[];
  /** -1: nothing picked. */
  selected: number;
  /** What the prompt asks for (null: opened by hand). */
  field: AutofillField | null;
  /** Opened by hand: every value of every OneKey, not tied to a prompt. */
  manual: boolean;
  /** The only match was sent automatically moments ago and the prompt came back. */
  repeated: boolean;
}

/** Shown for a moment after a OneKey was sent automatically. */
export interface OnekeySentState extends CursorPlace {
  name: string;
  field: AutofillField;
}

/** Output must be quiet this long before the line at the cursor is taken as a prompt. */
const PROMPT_QUIET_MS = 250;
const SENT_NOTICE_MS = 1500;

export interface SuggestionState {
  items: Candidate[];
  selected: number;
  visibleRows: number;
  /** Popup position inside the pane's terminal mount, px. */
  left: number;
  top: number;
  /** Open upwards (no room below the cursor). */
  above: boolean;
  /** Height of one terminal row, px. */
  rowHeight: number;
}

/** What the terminal features need from the pane that hosts them. */
export interface FeatureContext {
  paneId: string;
  settings: () => AppSettings;
  termOptions: () => TerminalOptions;
  scheme: () => string;
  sessionLabel: () => string;
  /** historyKeyOf(the pane's session). */
  sessionKey: () => string;
  session: () => SessionConfig;
  connected: () => boolean;
  quickCommands: () => QuickCommand[];
  colors: () => { fg: string; bg: string };
  /** Send as if typed (key options + sync input apply). */
  sendInput: (data: string) => void;
  /** Reply to this pane's program only, untouched (OSC 52 answers). */
  sendRaw: (data: string) => void;
  /** Paste, going through the multi-line confirmation. */
  requestPaste: (text: string) => void;
  openMenu: (ev: MouseEvent) => void;
  /** Font zoom changed: refit the terminal. */
  refit: () => void;
  /** Ask about a remote clipboard access. "always": allow for the rest of this session. */
  confirmClipboard: (kind: "read" | "write", preview: string) => Promise<"no" | "once" | "always">;
  onSuggestions: (s: SuggestionState | null) => void;
  /** The OneKeys this pane's session offers, rules compiled. */
  onekeys: () => CompiledOnekey[];
  /** The session's user name (ranks OneKeys with the same one first). */
  sessionUser: () => string;
  onOnekey: (s: OnekeyPopupState | null) => void;
  onOnekeySent: (s: OnekeySentState | null) => void;
  /** Have the backend type a OneKey's value (and Enter) into this pane. */
  fillOnekey: (id: string, field: AutofillField) => void;
  /** Open the credential manager on a new OneKey (`field`: what the prompt asked for). */
  onAddOnekey: (field: AutofillField | null) => void;
  fold: Omit<FoldHost, "onRemap">;
}

export interface TerminalFeatures extends IDisposable {
  folder: OutputFolder;
  tracker: InputTracker;
  /** Custom key handler step: false = the key was handled here. */
  onKey: (ev: KeyboardEvent) => boolean;
  /** Custom wheel handler step: a boolean ends the handling, undefined = carry on. */
  onWheel: (ev: WheelEvent) => boolean | undefined;
  /** The program gets right clicks (mouse tracking): no context menu. */
  appOwnsRightClick: (ev: { shiftKey: boolean }) => boolean;
  acceptSuggestion: (index: number) => void;
  closeSuggestions: () => void;
  resetCompletion: () => void;
  /** Send the listed OneKey value at `index`. */
  acceptOnekey: (index: number) => void;
  /** List every OneKey of the session at the cursor (just "Add OneKey" when it has none). */
  openOnekey: () => void;
  /** Settings or theme changed. `baseFontSize` = the font size before this pane's zoom. */
  update: (baseFontSize: number) => void;
  /** Whole buffer as plain text (wrapped rows joined). */
  plainText: () => string;
  /** Absolute buffer row under a mouse position. */
  rowAt: (clientY: number) => number | null;
  /**
   * A command entered without the keyboard (the MCP agent's run_command): command history
   * and the fold marker on the prompt line the cursor is on, as for a typed command.
   */
  recordCommand: (command: string) => void;
}

const MAX_SUGGESTIONS = 60;

function b64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function utf8ToB64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function installTerminalFeatures(
  term: Terminal,
  mount: HTMLElement,
  serializer: SerializeAddon,
  foldGutter: HTMLDivElement,
  ctx: FeatureContext
): TerminalFeatures {
  const subs: IDisposable[] = [];
  const tracker = new InputTracker(term);
  subs.push(tracker);

  let fontZoom = 0;
  let baseFont = term.options.fontSize ?? 14;

  // ------------------------------------------------------------ folding + display
  const folder = new OutputFolder(term, serializer, foldGutter, {
    ...ctx.fold,
    onRemap: () => tracker.reset(),
  });
  subs.push(folder);
  const overlay = new ScreenOverlay(term, overlayOptions(), () => tracker.inputStart);
  subs.push(overlay);

  function overlayOptions() {
    const s = ctx.settings();
    const { fg, bg } = ctx.colors();
    return { alternateRows: Boolean(s.alternateRowColors), whitespace: s.showWhitespace ?? "none", fg, bg };
  }

  // ------------------------------------------------------------ history + completion
  let catalog: CatalogEntry[] = [];
  let catalogScheme = "";
  let options: CommandOption[] = [];
  let optionsFor = "";
  let suggestions: SuggestionState | null = null;
  const directories = new DirectoryCache();
  let suggestedInput = "";
  let active = false;
  let privateInput = false;
  let disposed = false;
  let frame = 0;
  const cwd = () => normalizeCwd(paneCwd.get(ctx.paneId));

  const emit = () => ctx.onSuggestions(suggestions ? { ...suggestions } : null);
  const hideSuggestions = () => {
    window.clearTimeout(frame);
    if (suggestions) {
      suggestions = null;
      emit();
    }
  };
  const closeSuggestions = () => {
    active = false;
    hideSuggestions();
  };
  const resetCompletion = () => {
    closeSuggestions();
    tracker.reset();
    directories.clear();
    privateInput = false;
  };
  subs.push({ dispose: paneCwd.subscribe((id) => {
    if (id === ctx.paneId) closeSuggestions();
  }) });

  const ensureCatalog = () => {
    const scheme = ctx.scheme();
    if (scheme === catalogScheme) return;
    catalogScheme = scheme;
    void loadCatalog(scheme).then((list) => {
      if (catalogScheme === scheme) {
        catalog = list;
        refreshSoon();
      }
    });
  };

  const compute = () => {
    const cfg = autoCompleteOf(ctx.settings());
    const buf = term.buffer.active;
    if (!cfg.enabled || !ctx.connected() || privateInput || !tracker.typed || buf.type !== "normal" || document.activeElement !== term.textarea) {
      closeSuggestions();
      return;
    }
    if (!tracker.atLineEnd()) {
      closeSuggestions();
      return;
    }
    const input = tracker.read(true);
    if (input === null || input.trim().length < Math.max(1, cfg.threshold) || !safeForCompletion(input)) {
      hideSuggestions();
      return;
    }
    ensureCatalog();
    const token = /\s$/.test(input) ? "" : input.split(/\s+/).pop() ?? "";
    if (cfg.commandOptions && /\s/.test(input.trim()) && (token.startsWith("-") || token.startsWith("/"))) {
      const cmd = commandOfInput(input, catalog);
      if (cmd && cmd !== optionsFor) {
        optionsFor = cmd;
        options = [];
        void loadOptions(ctx.scheme(), cmd).then((list) => {
          if (optionsFor === cmd) {
            options = list;
            refreshSoon();
          }
        });
      }
    }
    const history = historyOf(ctx.settings());
    const scope = { key: ctx.sessionKey(), cwd: cwd(), perSession: history.perSession };
    const matches = cfg.history && history.enabled ? commandHistory.search(input, 40, scope) : [];
    const target = cfg.directory && scope.cwd && directoryTarget(input, ctx.session());
    let directory: string[] = [];
    if (target && scope.cwd) {
      const path = scope.cwd;
      const names = directories.get(
        JSON.stringify([scope.key, path]),
        () => backend.directoryCommands(ctx.paneId, path),
        () => { if (cwd() === path && ctx.sessionKey() === scope.key) refreshSoon(); }
      );
      directory = directoryMatches(target, names).slice(0, 16);
    }
    const items = computeCandidates(
      input,
      {
        localHistory: matches.filter((e) => sameDirectory(e, scope)),
        history: matches.filter((e) => !sameDirectory(e, scope)),
        directory,
        quickCommands: ctx.quickCommands(),
        catalog,
        options,
      },
      cfg,
      MAX_SUGGESTIONS
    );
    if (!items.length) {
      hideSuggestions();
      return;
    }
    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return;
    const sr = screen.getBoundingClientRect();
    const mr = mount.getBoundingClientRect();
    const cw = sr.width / term.cols;
    const rh = sr.height / term.rows;
    const visibleRows = Math.max(3, Math.min(20, cfg.visibleRows));
    const listHeight = Math.min(items.length, visibleRows) * 22 + 8;
    const cursorTop = sr.top - mr.top + buf.cursorY * rh;
    const above = cursorTop + rh + listHeight > mr.height && cursorTop > listHeight;
    const prevLabel = suggestions && suggestions.selected >= 0 ? suggestions.items[suggestions.selected]?.label : null;
    let selected = prevLabel ? items.findIndex((c) => c.label === prevLabel) : -1;
    if (selected < 0 && cfg.preselect) selected = 0;
    // Start the list at the input's first column, like WindTerm.
    const startCol = Math.max(0, buf.cursorX - input.length);
    suggestedInput = input;
    suggestions = {
      items,
      selected,
      visibleRows,
      left: Math.min(sr.left - mr.left + startCol * cw, Math.max(0, mr.width - 360)),
      top: above ? cursorTop : cursorTop + rh,
      above,
      rowHeight: rh,
    };
    emit();
  };

  function refreshSoon() {
    if (!active || disposed) return;
    window.clearTimeout(frame);
    frame = window.setTimeout(compute, 16);
  }

  const acceptSuggestion = (index: number) => {
    const item = suggestions?.items[index];
    if (!item) return;
    closeSuggestions();
    if (!ctx.connected() || !tracker.atLineEnd() || tracker.read(true) !== suggestedInput || !safeForCompletion(suggestedInput + item.insert)) return;
    ctx.sendInput(item.insert);
    term.focus();
  };

  subs.push(
    term.onData((data) => {
      if (!tracker.inputStart && term.buffer.active.type === "normal") {
        const prompt = promptLine()?.text ?? "";
        privateInput = sensitivePrompt(prompt) || promptField(prompt, ctx.onekeys()) === "password";
        const protocol = ctx.session().protocol;
        if (protocol === "powershell" || protocol === "cmd" || protocol === "custom") {
          const path = windowsPromptCwd(prompt);
          if (path) paneCwd.set(ctx.paneId, path);
          else if (protocol === "cmd" || /^PS [^>]+>\s*$/.test(prompt)) paneCwd.forget(ctx.paneId);
        }
      }
      // InputTracker splits pastes into lines. If one line contains a credential
      // (e.g. a PEM header), don't retain the surrounding lines independently.
      if (/[\r\n]/.test(data) && data.length > 1) {
        const lines = data.replace(/\x1b\[20[01]~/g, "").split(/[\r\n]+/);
        if (lines.some((line) => line && !safeForCompletion(line))) privateInput = true;
      }
      const done = tracker.input(data);
      if (done) {
        closeSuggestions();
        for (const d of done) {
          if (!privateInput && historyOf(ctx.settings()).enabled) commandHistory.add(d.command, ctx.sessionLabel(), ctx.sessionKey(), cwd());
          if (d.line >= 0) folder.markCommand(d.line);
        }
        return;
      }
      // An unhandled Esc also reaches onData while the first directory read is pending.
      active = !privateInput && tracker.typed && data !== "\x1b";
      if (active) refreshSoon();
      else closeSuggestions();
    }),
    term.onWriteParsed(() => {
      if (!active) return;
      if (!tracker.typed) closeSuggestions();
      else refreshSoon();
    }),
    term.onCursorMove(() => {
      if (suggestions) refreshSoon();
    }),
    term.buffer.onBufferChange(() => closeSuggestions())
  );
  const onBlur = () => window.setTimeout(() => {
    // Clicking the popup keeps it (it takes no focus).
    if (document.activeElement !== term.textarea) {
      closeSuggestions();
      closeOnekey();
    }
  }, 120);
  term.textarea?.addEventListener("blur", onBlur);

  // ------------------------------------------------------------ OneKeys
  // A prompt is the logical line at the cursor once output is quiet, the cursor at its end.
  // Each prompt line (row + text) is handled once: Esc / a send does not bring it back.
  let onekey: OnekeyPopupState | null = null;
  /** Id of the prompt line the list was opened for. */
  let onekeyLine = "";
  let promptTimer = 0;
  let sentTimer = 0;
  let handledLine = "";
  let lastAuto: AutoSent | null = null;

  const emitOnekey = () => ctx.onOnekey(onekey ? { ...onekey, items: [...onekey.items] } : null);
  function closeOnekey() {
    if (onekey) {
      onekey = null;
      emitOnekey();
    }
  }

  /** The cursor's logical line up to the cursor, and an id for it (start row + text). */
  const promptLine = (): { text: string; id: string } | null => {
    const buf = term.buffer.active;
    if (buf.type !== "normal") return null;
    const row = buf.baseY + buf.cursorY;
    const line = buf.getLine(row);
    // Typing (or a program) has text right of the cursor: not waiting at a prompt.
    if (!line || line.translateToString(true, buf.cursorX).trim()) return null;
    const start = logicalStart(buf, row);
    let text = "";
    for (let y = start; y < row; y++) text += buf.getLine(y)?.translateToString(false) ?? "";
    text += line.translateToString(false, 0, buf.cursorX);
    return { text, id: `${start}:${text}` };
  };

  const placeAtCursor = (rows: number): CursorPlace | null => {
    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return null;
    const buf = term.buffer.active;
    const sr = screen.getBoundingClientRect();
    const mr = mount.getBoundingClientRect();
    const cw = sr.width / term.cols;
    const rh = sr.height / term.rows;
    const height = rows * 24 + 34;
    const cursorTop = sr.top - mr.top + buf.cursorY * rh;
    const above = cursorTop + rh + height > mr.height && cursorTop > height;
    return {
      left: Math.max(0, Math.min(sr.left - mr.left + buf.cursorX * cw, mr.width - 320)),
      top: above ? cursorTop : cursorTop + rh,
      above,
    };
  };

  const showOnekey = (items: OnekeyMatch[], line: string, manual: boolean, repeated: boolean, field: AutofillField | null) => {
    // One more row: "Add OneKey" at the bottom.
    const place = placeAtCursor(Math.min(items.length, 8) + 1);
    if (!place) return;
    closeSuggestions();
    // With nothing to send, nothing is picked: Enter still answers the prompt as usual.
    onekey = { ...place, items, selected: items.length ? 0 : -1, manual, repeated, field };
    onekeyLine = line;
    emitOnekey();
  };

  const sendOnekey = (m: OnekeyMatch, auto: boolean) => {
    ctx.fillOnekey(m.key.id, m.field);
    noteRecentOnekey(ctx.sessionKey(), m.key.id);
    closeOnekey();
    if (!auto) return;
    const place = placeAtCursor(0);
    window.clearTimeout(sentTimer);
    ctx.onOnekeySent(place ? { ...place, name: m.key.name, field: m.field } : null);
    sentTimer = window.setTimeout(() => ctx.onOnekeySent(null), SENT_NOTICE_MS);
  };

  const ranked = (items: OnekeyMatch[]) => rankMatches(items, { sessionUser: ctx.sessionUser(), recent: recentOnekeys(ctx.sessionKey()) });

  const checkPrompt = () => {
    const prompt = promptLine();
    // The prompt the list was opened for is gone (answered by hand, scrolled on).
    if (onekey && !onekey.manual && onekeyLine !== prompt?.id) closeOnekey();
    const cfg = onekeyOf(ctx.settings());
    if (!cfg.enabled || !prompt || prompt.id === handledLine || document.activeElement !== term.textarea) return;
    const keys = ctx.onekeys();
    const matches = matchPrompt(prompt.text, keys);
    if (!matches.length) {
      // A login prompt with no OneKey to send: offer adding one.
      const field = promptField(prompt.text, keys);
      if (field) {
        handledLine = prompt.id;
        showOnekey([], prompt.id, false, false, field);
      }
      return;
    }
    handledLine = prompt.id;
    const items = ranked(matches);
    const action = decideAction(items, cfg.autoSend, lastAuto, Date.now());
    if (action === "send") {
      lastAuto = { id: items[0].key.id, field: items[0].field, at: Date.now() };
      sendOnekey(items[0], true);
    } else if (action !== "none") {
      showOnekey(items, prompt.id, false, action === "repeat", items[0].field);
    }
  };

  /** `index` = items.length: the "Add OneKey" row. */
  const acceptOnekey = (index: number) => {
    if (!onekey) return;
    const item = onekey.items[index];
    if (item) {
      sendOnekey(item, false);
      term.focus();
    } else if (index === onekey.items.length) {
      const field = onekey.field;
      closeOnekey();
      ctx.onAddOnekey(field);
    }
  };

  const openOnekey = () => {
    showOnekey(ranked(manualItems(ctx.onekeys())), promptLine()?.id ?? "", true, false, null);
  };

  subs.push(
    term.onWriteParsed(() => {
      window.clearTimeout(promptTimer);
      promptTimer = window.setTimeout(checkPrompt, PROMPT_QUIET_MS);
    }),
    // Typing or pasting answers the prompt by hand.
    term.onData(() => closeOnekey()),
    term.buffer.onBufferChange(() => closeOnekey())
  );

  // ------------------------------------------------------------ keys
  let altSide: "left" | "right" | null = null;

  const consume = (ev: KeyboardEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    return false;
  };

  const onKey = (ev: KeyboardEvent): boolean => {
    if (ev.code === "AltLeft" || ev.code === "AltRight") {
      altSide = ev.type === "keydown" ? (ev.code === "AltLeft" ? "left" : "right") : null;
      return true;
    }
    if (ev.type !== "keydown") return true;

    const plain = !ev.ctrlKey && !ev.altKey && !ev.metaKey;
    // OneKey list: arrows pick (the last row adds a OneKey), Enter / Tab send, Esc closes;
    // anything else is typed as usual (and closes it).
    if (onekey && plain) {
      const n = onekey.items.length + 1;
      switch (ev.key) {
        case "ArrowDown":
          onekey.selected = (onekey.selected + 1) % n;
          emitOnekey();
          return consume(ev);
        case "ArrowUp":
          onekey.selected = onekey.selected < 0 ? n - 1 : (onekey.selected - 1 + n) % n;
          emitOnekey();
          return consume(ev);
        case "Tab":
        case "Enter":
          // Nothing picked (only "Add" on offer): the key answers the prompt as usual.
          if (onekey.selected < 0) {
            closeOnekey();
            return true;
          }
          acceptOnekey(onekey.selected);
          return consume(ev);
        case "Escape":
          closeOnekey();
          return consume(ev);
        default:
          break;
      }
    }

    // Suggestion list navigation.
    if (!suggestions && plain && ev.key === "Escape") closeSuggestions();
    if (suggestions && plain) {
      const n = suggestions.items.length;
      switch (ev.key) {
        case "ArrowDown":
          suggestions.selected = (suggestions.selected + 1) % n;
          emit();
          return consume(ev);
        case "ArrowUp":
          if (suggestions.selected <= 0) {
            // Nothing picked: Up goes to the shell (its own history).
            closeSuggestions();
            return true;
          }
          suggestions.selected -= 1;
          emit();
          return consume(ev);
        case "PageDown":
          suggestions.selected = Math.min(n - 1, Math.max(0, suggestions.selected) + suggestions.visibleRows);
          emit();
          return consume(ev);
        case "PageUp":
          suggestions.selected = Math.max(0, suggestions.selected - suggestions.visibleRows);
          emit();
          return consume(ev);
        case "Tab":
        case "Enter":
          if (suggestions.selected >= 0) {
            acceptSuggestion(suggestions.selected);
            return consume(ev);
          }
          closeSuggestions();
          return true;
        case "Escape":
          closeSuggestions();
          return consume(ev);
        default:
          break;
      }
    }

    // Meta key mapping (WindTerm terminal.metaModifierKey).
    const meta = metaKeyOf(ctx.termOptions());
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key.length === 1) {
      const side = altSide ?? "left";
      const isMeta = meta === "alt" || (meta === "leftAlt" && side === "left") || (meta === "rightAlt" && side === "right");
      if (!isMeta) {
        ctx.sendInput(ev.key);
        return consume(ev);
      }
    }
    if (meta === "win" && ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.length === 1) {
      ctx.sendInput(`\x1b${ev.key}`);
      return consume(ev);
    }
    return true;
  };

  // ------------------------------------------------------------ mouse
  const tracking = () => term.modes.mouseTrackingMode !== "none";
  const synthetic = new WeakSet<Event>();

  /** Hand a mouse event back to xterm as Shift+click: local selection despite tracking. */
  const forwardLocal = (ev: MouseEvent) => {
    const clone = new MouseEvent(ev.type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      detail: ev.detail,
      screenX: ev.screenX,
      screenY: ev.screenY,
      clientX: ev.clientX,
      clientY: ev.clientY,
      button: ev.button,
      buttons: ev.buttons,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
      shiftKey: true,
    });
    synthetic.add(clone);
    ev.target?.dispatchEvent(clone);
  };

  const rowAt = (clientY: number): number | null => {
    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return null;
    const r = screen.getBoundingClientRect();
    const row = Math.floor(((clientY - r.top) / r.height) * term.rows);
    if (row < 0 || row >= term.rows) return null;
    return term.buffer.active.viewportY + row;
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (synthetic.has(ev)) return;
    const m = mouseOf(ctx.settings());
    const appWants = tracking() && !ev.shiftKey;
    if (ev.button === 1) {
      if (appWants && m.tracking.middleClick) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (m.middleClick === "paste") void backend.readClipboard().then((text) => text && ctx.requestPaste(text));
      else if (m.middleClick === "pasteSelection") {
        const sel = term.getSelection();
        if (sel) ctx.requestPaste(sel);
      } else if (m.middleClick === "menu") ctx.openMenu(ev);
      return;
    }
    if (ev.button === 2) {
      // Kept local: the context menu (contextmenu event) handles it.
      if (appWants && !m.tracking.rightClick) ev.stopPropagation();
      return;
    }
    if (ev.button !== 0) return;
    const double = ev.detail === 2;
    if (appWants) {
      if (double ? m.tracking.doubleClick : m.tracking.click) return;
      ev.preventDefault();
      ev.stopPropagation();
      forwardLocal(ev);
      return;
    }
    if (double && m.doubleClick !== "word") {
      if (m.doubleClick === "none") {
        ev.preventDefault();
        ev.stopPropagation();
      } else if (m.doubleClick === "line") {
        ev.preventDefault();
        ev.stopPropagation();
        const row = rowAt(ev.clientY);
        if (row !== null) term.selectLines(row, row);
      } else if (m.doubleClick === "wordCopy") {
        window.addEventListener(
          "mouseup",
          () => window.setTimeout(() => term.hasSelection() && void backend.writeClipboard(term.getSelection()), 0),
          { once: true }
        );
      }
    }
  };
  const onMouseMove = (ev: MouseEvent) => {
    if (synthetic.has(ev) || ev.buttons !== 0) return;
    if (tracking() && !mouseOf(ctx.settings()).tracking.move) ev.stopPropagation();
  };
  mount.addEventListener("mousedown", onMouseDown, true);
  mount.addEventListener("mousemove", onMouseMove, true);

  // Paste (Ctrl+V / Shift+Insert / the browser menu) goes through the confirmation.
  const onPaste = (ev: ClipboardEvent) => {
    const text = ev.clipboardData?.getData("text/plain") ?? "";
    ev.preventDefault();
    ev.stopPropagation();
    if (text) ctx.requestPaste(text);
  };
  mount.addEventListener("paste", onPaste, true);

  let wheelZoomAcc = 0;
  const onWheel = (ev: WheelEvent): boolean | undefined => {
    const m = mouseOf(ctx.settings());
    if (ev.ctrlKey && m.ctrlWheelZoom && ev.deltaY !== 0) {
      wheelZoomAcc += ev.deltaY;
      if (Math.abs(wheelZoomAcc) >= 50) {
        const step = wheelZoomAcc < 0 ? 1 : -1;
        wheelZoomAcc = 0;
        const next = Math.max(6, Math.min(48, baseFont + fontZoom + step));
        fontZoom = next - baseFont;
        term.options.fontSize = next;
        ctx.refit();
      }
      ev.preventDefault();
      return false;
    }
    if (tracking() && !m.tracking.wheel && !ev.shiftKey && ev.deltaY !== 0 && term.buffer.active.type === "normal") {
      const per = Math.max(1, ctx.settings().wheelScrollLines ?? 3);
      term.scrollLines(Math.sign(ev.deltaY) * per);
      ev.preventDefault();
      return false;
    }
    return undefined;
  };

  // ------------------------------------------------------------ OSC 52 clipboard
  const remembered: { read?: boolean; write?: boolean } = {};
  const allowed = async (kind: "read" | "write", preview: string): Promise<boolean> => {
    const s = ctx.settings();
    const perm: ClipboardPermission = (kind === "write" ? s.remoteClipboardWrite : s.remoteClipboardRead) ?? (kind === "write" ? "allow" : "ask");
    if (perm === "deny") return false;
    if (perm === "allow" || remembered[kind]) return true;
    const answer = await ctx.confirmClipboard(kind, preview);
    if (answer === "always") remembered[kind] = true;
    return answer !== "no";
  };
  subs.push(
    term.parser.registerOscHandler(52, (data) => {
      const semi = data.indexOf(";");
      if (semi < 0) return true;
      const target = data.slice(0, semi) || "c";
      const payload = data.slice(semi + 1);
      if (payload === "?") {
        void allowed("read", "").then(async (ok) => {
          if (!ok) return;
          const text = await backend.readClipboard();
          ctx.sendRaw(`\x1b]52;${target};${utf8ToB64(text)}\x07`);
        });
        return true;
      }
      let text = "";
      try {
        text = b64ToUtf8(payload);
      } catch {
        return true;
      }
      void allowed("write", text).then((ok) => ok && void backend.writeClipboard(text));
      return true;
    })
  );

  // ------------------------------------------------------------ misc
  const plainText = (): string => {
    const buf = term.buffer.active;
    const lines: string[] = [];
    let current = "";
    for (let y = 0; y < buf.length; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const next = buf.getLine(y + 1);
      const wraps = Boolean(next?.isWrapped);
      current += line.translateToString(!wraps);
      if (!wraps) {
        lines.push(current);
        current = "";
      }
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n") + "\n";
  };

  const update = (baseFontSize: number) => {
    baseFont = baseFontSize;
    if (fontZoom) term.options.fontSize = Math.max(6, Math.min(48, baseFont + fontZoom));
    overlay.update(overlayOptions());
    const s = ctx.settings();
    folder.setVisible(s.foldMargin !== false, Boolean(s.showWrapMarks));
    if (!autoCompleteOf(s).enabled) closeSuggestions();
  };
  update(baseFont);

  return {
    folder,
    tracker,
    onKey,
    onWheel,
    appOwnsRightClick: (ev) => tracking() && !ev.shiftKey && mouseOf(ctx.settings()).tracking.rightClick,
    acceptSuggestion,
    closeSuggestions,
    resetCompletion,
    acceptOnekey,
    openOnekey,
    update,
    plainText,
    rowAt,
    recordCommand: (command) => {
      const cmd = command.trim();
      if (!cmd) return;
      if (historyOf(ctx.settings()).enabled) commandHistory.add(command, ctx.sessionLabel(), ctx.sessionKey(), cwd());
      if (term.buffer.active.type === "normal") folder.markCommand(term.buffer.active.baseY + term.buffer.active.cursorY);
    },
    dispose: () => {
      disposed = true;
      directories.clear();
      window.clearTimeout(frame);
      window.clearTimeout(promptTimer);
      window.clearTimeout(sentTimer);
      term.textarea?.removeEventListener("blur", onBlur);
      mount.removeEventListener("mousedown", onMouseDown, true);
      mount.removeEventListener("mousemove", onMouseMove, true);
      mount.removeEventListener("paste", onPaste, true);
      subs.forEach((s) => s.dispose());
    },
  };
}
