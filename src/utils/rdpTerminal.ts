import { isTerminalSession, type RdpTerminalLink, type SessionConfig, type TerminalLeafNode, type WorkspaceState } from "../types/domain";
import type { RdpConsoleStatus } from "../services/backend";
import { allLeaves, findGroupOfPane, findLeaf, mapGroups, tabTitle } from "./layout";

/** Session ids of PowerShell tabs linked to an RDP pane (`desktop::RDP_CONSOLE_PREFIX`). */
export const RDP_CONSOLE_PREFIX = "rdp-console:";

/** "waiting" is shown as the drive's progress. */
export type DriveState = Exclude<RdpConsoleStatus["console"], "waiting"> | "mounting" | "mounted" | "unavailableDrive";

/** One toolbar state from the console and drive phases. */
export function driveState(status: RdpConsoleStatus): DriveState {
  if (status.console !== "waiting") return status.console;
  if (status.consoleDrive === "unavailable") return "unavailableDrive";
  return status.consoleDrive;
}

export function canMountConsole(state: DriveState) {
  return state === "off" || state === "unavailableDrive" || state === "error" || state === "manual";
}

/** Auto-open once after the user requests a console on this login. Switching
 * back to the desktop or closing a terminal must not steal focus again. */
export function shouldOpenConsole(pending: boolean, ready: boolean, visible: boolean, held: boolean, linked: boolean) {
  return pending && ready && visible && !held && !linked;
}

/** A linked tab has a separate grant and never takes part in input broadcast. */
export function isSyncTerminal(leaf: TerminalLeafNode) {
  return !leaf.rdpLink && isTerminalSession(leaf.session);
}

export function linkedTab(root: WorkspaceState["root"], pane: string) {
  return allLeaves(root).find((l) => l.rdpLink?.pane === pane && (l.status === "connecting" || l.status === "connected"));
}

/** The session of a linked tab. Nothing (credentials, startup commands) is taken from the desktop session. */
export function terminalForDesktop(root: WorkspaceState["root"], link: RdpTerminalLink): SessionConfig | null {
  const desktop = findLeaf(root, link.pane);
  if (!desktop || desktop.status !== "connected" || desktop.session.protocol !== "rdp" || !link.console || !link.connection) return null;
  return {
    id: RDP_CONSOLE_PREFIX + link.console, label: `${tabTitle(desktop)} · PowerShell`, group: "",
    protocol: "powershell", host: desktop.session.host, port: desktop.session.port,
    authType: "none", username: "", term: "xterm-256color", keepAliveSecs: 0,
  };
}

/** Adds the linked tab right after its RDP tab, in the same group (no split).
 * Checked again inside React's updater in case the RDP pane went away. */
export function insertLinkedTab(ws: WorkspaceState, child: TerminalLeafNode): WorkspaceState {
  const link = child.rdpLink;
  if (!link || linkedTab(ws.root, link.pane)) return ws;
  const session = terminalForDesktop(ws.root, link);
  if (!session || session.id !== child.session.id || child.session.protocol !== session.protocol || child.session.node != null) return ws;
  const group = findGroupOfPane(ws.root, link.pane);
  if (!group) return ws;
  const tabs = [...group.tabs];
  tabs.splice(tabs.findIndex((l) => l.paneId === link.pane) + 1, 0, child);
  return {
    ...ws,
    root: mapGroups(ws.root, (g) => g.id === group.id ? { ...g, tabs, activeTabId: child.paneId } : g),
    activeGroupId: group.id,
  };
}
