import { describe, expect, it } from "vitest";
import type { PaneGroup, RdpTerminalLink, SessionConfig, TerminalLeafNode, WorkspaceState } from "../types/domain";
import { findGroupOfPane, removeTab } from "../utils/layout";
import { canMountConsole, driveState, insertLinkedTab, isSyncTerminal, linkedTab, shouldOpenConsole, terminalForDesktop } from "../utils/rdpTerminal";
import type { RdpConsoleStatus } from "../services/backend";
import { snapshotWorkspace } from "../utils/workspaceSnapshot";

const base: SessionConfig = {
  id: "rdp", label: "Desktop", protocol: "rdp", host: "remote.example", port: 3389, username: "user",
  password: "desktop-only", group: "Servers", authType: "password", term: "xterm", keepAliveSecs: 0,
};
const link: RdpTerminalLink = {pane: "desktop", connection: "login-1", console: "view-1"};
const tab = (paneId: string, session = base): TerminalLeafNode =>
  ({kind: "leaf", paneId, session, status: "connected", rows: 30, cols: 110, reconnectCount: 0});
const group = (id: string, ...tabs: TerminalLeafNode[]): PaneGroup =>
  ({kind: "group", id, tabs, activeTabId: tabs[0].paneId});
const left = group("left",tab("before"),tab(link.pane),tab("after"));
const right = group("right",tab("other"));
const ws: WorkspaceState = {
  root: {kind: "split", id: "old", direction: "horizontal", ratio: 0.61, first:left, second:right},
  activeGroupId: "right",
};
const shell = terminalForDesktop(ws.root,link)!;
const child = {...tab("ps",shell),rdpLink:link};

describe("PowerShell tab attached to a specific RDP login", () => {
  it("distinguishes drive and console progress", () => {
    const status: RdpConsoleStatus = {console: "waiting", consoleDrive: "mounting"};
    expect(driveState(status)).toBe("mounting");
    expect(driveState({...status, consoleDrive: "mounted"})).toBe("mounted");
    for (const console of ["starting", "ready", "error", "manual", "off"] as const) {
      expect(driveState({...status, console})).toBe(console);
    }
    expect(driveState({...status, consoleDrive: "unavailable"})).toBe("unavailableDrive");
    expect(["off", "error", "manual", "unavailableDrive"].every((s) => canMountConsole(s as never))).toBe(true);
    expect(["mounting", "mounted", "starting", "ready"].some((s) => canMountConsole(s as never))).toBe(false);
  });
  it("opens once when ready and never takes focus from an unrelated tab", () => {
    expect(shouldOpenConsole(true, true, true, false, false)).toBe(true);
    expect(shouldOpenConsole(false, true, true, false, false)).toBe(false);
    expect(shouldOpenConsole(true, false, true, false, false)).toBe(false);
    expect(shouldOpenConsole(true, true, false, false, false)).toBe(false);
    expect(shouldOpenConsole(true, true, true, true, false)).toBe(false);
    expect(shouldOpenConsole(true, true, true, false, true)).toBe(false);
  });
  it("inserts next to its RDP tab, preserving both group widths and all other tabs", () => {
    const next = insertLinkedTab(ws, child);
    expect(next.activeGroupId).toBe("left");
    if (next.root?.kind !== "split") throw Error("lost group");
    expect(next.root.ratio).toBe(0.61);
    expect(next.root.second).toBe(right);
    const target = findGroupOfPane(next.root,child.paneId)!;
    expect(target.activeTabId).toBe(child.paneId);
    expect(target.tabs.map((t)=>t.paneId)).toEqual(["before","desktop","ps","after"]);
    expect(target.tabs[1]).toBe(left.tabs[1]);
    expect(linkedTab(next.root,link.pane)).toBe(child);
    expect(insertLinkedTab(next,{...child,paneId:"ps2"})).toBe(next);
    expect(linkedTab(removeTab(next.root,"ps"),link.pane)).toBeUndefined();
  });
  it("does not create any split in a single-group workspace", () => {
    const next=insertLinkedTab({root:left,activeGroupId:left.id},child);
    expect(next.root?.kind).toBe("group");
    expect(findGroupOfPane(next.root,"ps")?.id).toBe(left.id);
  });
  it("keeps linked tabs out of synchronized input", () => {
    expect(isSyncTerminal(tab("desktop"))).toBe(false);
    expect(isSyncTerminal(tab("ordinary", { ...shell, id: "local" }))).toBe(true);
    expect(isSyncTerminal(child)).toBe(false);
  });

  it("never derives terminal credentials or startup commands from the desktop", () => {
    const result=terminalForDesktop(ws.root,link)!;
    expect(result.label).toBe("Desktop · PowerShell");
    expect(result.node).toBeUndefined();
    expect(result.password).toBeUndefined();
    expect(result.startupCommand).toBeUndefined();
    expect(result.id).toBe("rdp-console:view-1");
  });
  it("rejects substituted profiles and empty console identities", () => {
    expect(terminalForDesktop(ws.root, {...link, console:""})).toBeNull();
    expect(terminalForDesktop(ws.root, {...link, connection:""})).toBeNull();
    for (const s of [
      { ...shell, id: "local" }, base, { ...shell, node: "9876543210" },
      { ...shell, protocol: "cmd" as const }, { ...shell, node: "" },
    ]) {
      expect(insertLinkedTab(ws,{...child,session:s})).toBe(ws);
    }
  });
  it("fails closed on a removed, wrong or disconnected parent", () => {
    for (const root of [null,group("g",tab("desktop",shell)),group("g",{...tab("desktop"),status:"disconnected"})]) {
      const state={root,activeGroupId:null};
      expect(insertLinkedTab(state,child)).toBe(state);
    }
  });
  it("does not turn a linked tab into an unattended ordinary terminal on restore", () => {
    const state=insertLinkedTab(ws,child);
    const snap=snapshotWorkspace(state,["rdp","remote"]);
    if (snap.root?.kind!=="split" || snap.root.first.kind!=="group") throw Error("missing group");
    expect(snap.root.first.tabs).toHaveLength(3);
    expect(snap.root.first.active).toBe(1);
    expect(JSON.stringify(snap)).not.toContain("login-1");
    expect(JSON.stringify(snap)).not.toContain('"remote"');
  });
});
