import { useEffect, useId, useRef, useState } from "react";
import { CircleAlert, CircleHelp, CircleStop, HardDrive, HardDriveDownload, LoaderCircle, SquareTerminal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { backend, type RdpConsoleStatus } from "../services/backend";
import { canMountConsole, driveState, shouldOpenConsole, type DriveState } from "../utils/rdpTerminal";
import type { PaneExtras } from "./TerminalPane";

const OFF: RdpConsoleStatus = { console: "off", consoleDrive: "off" };
/** Poll interval while a console is mounted or running. */
const POLL_MS = 600;

const VIEW: Record<DriveState, { icon: typeof CircleAlert; hint: string }> = {
  off: { icon: HardDriveDownload, hint: "mountHint" },
  mounting: { icon: LoaderCircle, hint: "mounting" },
  mounted: { icon: HardDrive, hint: "mountedHint" },
  starting: { icon: LoaderCircle, hint: "startingHint" },
  ready: { icon: SquareTerminal, hint: "open" },
  error: { icon: CircleAlert, hint: "errorHint" },
  manual: { icon: CircleAlert, hint: "manualHint" },
  unavailableDrive: { icon: CircleAlert, hint: "failedHint" },
};

interface Props {
  pane: string;
  extras: Pick<PaneExtras, "linkedPowerShell" | "onRdpPowerShell" | "onToast">;
  visible: boolean;
  active: boolean;
  /** An agent controls the desktop. */
  held: boolean;
}

function DriveHelp({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [command, setCommand] = useState("");

  useEffect(() => {
    if (!open || command) return;
    let live = true;
    backend.rdpConsoleCommand().then((text) => { if (live) setCommand(text); }, () => {});
    return () => { live = false; };
  }, [open, command]);

  function dismiss() {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!open) return;
    if (!visible) {
      setOpen(false);
      return;
    }
    panel.current?.focus({ preventScroll: true });
    function outside(event: Event) {
      const target = event.target;
      if (target instanceof Node && !button.current?.contains(target) && !panel.current?.contains(target)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open, visible]);

  return (
    <>
      <button type="button" ref={button} className="rdp-drive-help"
        title={t("desktop.shell.help")} aria-label={t("desktop.shell.help")}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}>
        <CircleHelp size={15} aria-hidden />
      </button>
      {open && visible && (
        <section id={id} ref={panel} className="rdp-drive-guide" role="dialog" tabIndex={-1}
          aria-labelledby={id + "-title"} aria-describedby={id + "-intro"}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              event.preventDefault();
              dismiss();
            }
          }}
          onKeyUp={(event) => event.stopPropagation()}>
          <header>
            <SquareTerminal size={16} aria-hidden />
            <h3 id={id + "-title"}>{t("desktop.shell.helpTitle")}</h3>
            <button type="button" title={t("desktop.shell.closeHelp")} aria-label={t("desktop.shell.closeHelp")}
              onClick={dismiss}><X size={15} /></button>
          </header>
          <div className="rdp-drive-guide-body" tabIndex={0}>
            <div id={id + "-intro"} className="rdp-drive-intro">
              <p>{t("desktop.shell.helpIntro")}</p>
              <p>{t("desktop.shell.helpAI")}</p>
            </div>
            <ol>
              <li>{t("desktop.shell.helpMount")}</li>
              <li>{t("desktop.shell.helpLaunch")}</li>
              <li>{t("desktop.shell.helpReady")}</li>
            </ol>
            {command && <code dir="ltr" className="rdp-drive-command">{command}</code>}
            <details className="rdp-drive-signature">
              <summary>{t("desktop.shell.signatureTitle")}</summary>
              <p>{t("desktop.shell.signatureLocal")} <code dir="ltr">nexterm-rdp-console.ps1</code></p>
              <p>{t("desktop.shell.signatureRequired")}</p>
            </details>
          </div>
        </section>
      )}
    </>
  );
}

/** The RDP toolbar's remote PowerShell control: mount, progress, open, stop. */
export function RdpDriveControl({ pane, extras, visible, active, held }: Props) {
  const { t } = useTranslation();
  const [status, setStatus] = useState(OFF);
  const [busy, setBusy] = useState(false);
  /** Bumped by every action and on unmount: stale replies are ignored. */
  const generation = useRef(0);
  /** Open the tab once when the console the user mounted becomes ready. */
  const autoOpen = useRef(false);
  const linked = extras.linkedPowerShell(pane);
  const state = driveState(status);
  const canMount = canMountConsole(state);
  const canOpen = state === "ready";
  const watching = status.console !== "off";

  useEffect(() => () => { generation.current++; }, []);

  useEffect(() => {
    if (!visible || busy) return;
    const version = generation.current;
    let cancelled = false;
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await backend.rdpConsoleControl(pane, "status");
        if (cancelled || version !== generation.current) return;
        if (next.console === "off" && next.consoleDrive === "off") autoOpen.current = false;
        setStatus(next);
      } catch {
        // The desktop pane shows connection errors and remounts this control on reconnect.
      } finally {
        if (!cancelled && watching && version === generation.current) timer = window.setTimeout(refresh, POLL_MS);
      }
    }
    void refresh();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pane, visible, watching, busy]);

  async function act(action: "mount" | "stop" | "open") {
    if (busy || (held && action !== "stop")) return;
    const version = ++generation.current;
    autoOpen.current = false;
    setBusy(true);
    try {
      if (action === "open") {
        await extras.onRdpPowerShell(pane);
      } else {
        const next = await backend.rdpConsoleControl(pane, action);
        if (version !== generation.current) return;
        autoOpen.current = action === "mount";
        setStatus(next);
      }
    } catch (error) {
      if (version === generation.current) extras.onToast(String(error));
    } finally {
      if (version === generation.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (linked) autoOpen.current = false;
    if (!busy && shouldOpenConsole(autoOpen.current, canOpen, visible && active, held, !!linked)) {
      void act("open");
    }
  });

  const { icon: Icon, hint: stateHint } = VIEW[state];
  const label = t("desktop.shell." + state);
  const actionHint = t("desktop.shell." + (held ? "held" : linked && canOpen ? "focus" : stateHint));
  const runtime = status.consolePty ? t("desktop.shell.ptyRuntime", { pty: status.consolePty }) : "";
  const hint = canOpen && runtime ? actionHint + "\n" + runtime : actionHint;
  const stopLabel = t("desktop.shell." + (state === "mounting" || state === "starting" ? "cancel" : "stop"));
  const content = <><Icon size={14} aria-hidden /><span className="rdp-drive-label">{label}</span></>;
  return (
    <div className="rdp-drive" data-state={state} aria-busy={busy}>
      {canMount || canOpen ? (
        <button type="button" className="rdp-drive-main" title={hint}
          aria-label={canMount ? label : hint} disabled={busy || held}
          onClick={() => void act(canMount ? "mount" : "open")}>{content}</button>
      ) : (
        <span role="status" className="rdp-drive-main" aria-label={label} title={hint}>{content}</span>
      )}
      {watching && (
        <button type="button" className="rdp-drive-stop" title={stopLabel} aria-label={stopLabel}
          disabled={busy} onClick={() => void act("stop")}>
          {state === "ready" ? <CircleStop size={14} /> : <X size={14} />}
        </button>
      )}
      <DriveHelp visible={visible} />
    </div>
  );
}
