import { describe, expect, it } from "vitest";
import { UI_DEFAULTS, mergeUiState, normalizeMonitorInterval } from "../hooks/usePersistentUiState";
import { addPanels, findPanel, isPanelVisible, movePanel } from "../utils/sidebarLayout";

describe("mergeUiState", () => {
  it("migrates open panels into a single right stack and takes its active tool's width", () => {
    const { sidebarLayout } = mergeUiState(UI_DEFAULTS, {
      senderOpen: true, filesOpen: true, panelWidths: { sftp: 520, sender: 410 },
    });
    expect(isPanelVisible(sidebarLayout, "files")).toBe(true);
    expect(isPanelVisible(sidebarLayout, "sender")).toBe(false);
    expect(sidebarLayout.right.width).toBe(520);
    expect(sidebarLayout.right.groups).toHaveLength(1);
    expect(sidebarLayout.right.groups[0].panels).toContain("sender");
  });

  it("restores nested folder folds independently of the sidebar visibility", () => {
    const collapsedSessionPaths = ["Prod", "Prod>East", "Dev>East"];
    const saved = JSON.parse(JSON.stringify({ ...UI_DEFAULTS, sidebarOpen: false, collapsedSessionPaths }));
    expect(mergeUiState(UI_DEFAULTS, saved).collapsedSessionPaths).toEqual(collapsedSessionPaths);
    expect(mergeUiState(UI_DEFAULTS, { ...UI_DEFAULTS, sidebarOpen: true }).collapsedSessionPaths).toEqual([]);
  });

  it("ignores invalid or duplicate collapsed folder paths", () => {
    const saved = { collapsedSessionPaths: ["Dev", null, " ", 4, "Dev"] };
    expect(mergeUiState(UI_DEFAULTS, saved).collapsedSessionPaths).toEqual(["Dev"]);
    expect(mergeUiState(UI_DEFAULTS, { collapsedSessionPaths: true }).collapsedSessionPaths).toEqual([]);
  });

  it.each([
    ["monitorOpen", "monitor", { monitorWidth: 420 }, 420],
    ["historyOpen", "history", { panelWidths: { history: 300.4 } }, 300],
    ["agentOpen", "agent", { panelWidths: { agent: 420 } }, 420],
    ["portForwardOpen", "forward", { panelWidths: { forward: 410 } }, 410],
    ["tmuxOpen", "tmux", { panelWidths: { tmux: "bad" } }, 360],
  ] as const)("migrates legacy %s with its width", (key, id, settings, width) => {
    const { sidebarLayout } = mergeUiState(UI_DEFAULTS, { ...settings, [key]: true });
    expect(isPanelVisible(sidebarLayout, "sessions")).toBe(true);
    expect(isPanelVisible(sidebarLayout, id)).toBe(true);
    expect(findPanel(sidebarLayout, id)?.side).toBe("right");
    expect(sidebarLayout.right.width).toBe(width);
  });

  it("adds Agent to an older dock layout without taking focus or replacing the saved width", () => {
    const saved = JSON.parse(JSON.stringify(UI_DEFAULTS.sidebarLayout));
    const right=saved.right;
    right.open=true;
    right.width=386;
    right.groups[0].panels=right.groups[0].panels.filter((id:string)=>id!=="agent");
    const ui=mergeUiState(UI_DEFAULTS,{sidebarLayout:saved,agentOpen:true,agentTasks:true,panelWidths:{agent:512}});
    expect(isPanelVisible(ui.sidebarLayout,"files")).toBe(true);
    expect(findPanel(ui.sidebarLayout,"agent")?.side).toBe("right");
    expect(ui.sidebarLayout.right.width).toBe(386);
    expect(ui.agentTasks).toBe(true);
    expect(mergeUiState(UI_DEFAULTS,{agentTasks:"true"}).agentTasks).toBe(false);
  });

  it("restores the old session sidebar separately and preserves the quick bar and monitor preferences", () => {
    const next = mergeUiState(UI_DEFAULTS, {
      sidebarOpen: false, sidebarWidth: 300, sidebarRecentOpen: false, sidebarFrequentOpen: false,
      quickBarOpen: false, quickBarRows: 3, monitorIntervalMs: 5000, monitorAlerts: { enabled: true },
    });
    expect(next.sidebarLayout.left).toMatchObject({ open: false, width: 300 });
    expect(next.sidebarLayout.right.open).toBe(false);
    expect(next).toMatchObject({
      sidebarRecentOpen: false, sidebarFrequentOpen: false, quickBarOpen: false, quickBarRows: 3,
      monitorIntervalMs: 5000, monitorAlerts: { enabled: true },
    });
  });

  it("ignores malformed values and keeps unsupported state out", () => {
    const next = mergeUiState(UI_DEFAULTS, { senderOpen: "yes", tmuxOpen: 1, sidebarWidth: 9999, other: true });
    expect(next.sidebarLayout.right.open).toBe(false);
    expect(next.sidebarLayout.left.width).toBe(4096);
    expect("other" in next).toBe(false);
    expect(mergeUiState(UI_DEFAULTS, null)).toBe(UI_DEFAULTS);
    expect(mergeUiState(UI_DEFAULTS, {}).sidebarLayout).toEqual(UI_DEFAULTS.sidebarLayout);
  });

  it("prefers a saved dock layout over legacy flags and keeps plugins registered while loading", () => {
    const plugin = "plugin:example:hosts";
    const cur = { ...UI_DEFAULTS, sidebarLayout: addPanels(UI_DEFAULTS.sidebarLayout, [plugin]) };
    const saved = movePanel(UI_DEFAULTS.sidebarLayout, "sessions", "right", "right", "before");
    const { sidebarLayout } = mergeUiState(cur, { sidebarLayout: saved, sidebarOpen: false });
    expect(findPanel(sidebarLayout, "sessions")?.side).toBe("right");
    expect(sidebarLayout.left.open).toBe(true);
    expect(findPanel(sidebarLayout, plugin)?.side).toBe("left");
  });

  it("restores the quick bar row count within limits", () => {
    expect(mergeUiState(UI_DEFAULTS, { quickBarRows: 3 }).quickBarRows).toBe(3);
    expect(mergeUiState(UI_DEFAULTS, { quickBarRows: 50 }).quickBarRows).toBe(8);
    expect(mergeUiState(UI_DEFAULTS, { quickBarRows: "2" }).quickBarRows).toBe(1);
  });

  it("migrates legacy sidebarCollapsed map into collapsedSessionPaths", () => {
    const next = mergeUiState(UI_DEFAULTS, {
      sidebarCollapsed: { "交换机": true, "核心": false, "异常": "yes" },
    });
    expect(next.collapsedSessionPaths).toEqual(["交换机"]);
    expect(mergeUiState(UI_DEFAULTS, { sidebarCollapsed: ["交换机"] }).collapsedSessionPaths).toEqual([]);
  });

  it("keeps a valid monitor refresh interval and falls back to 3s otherwise", () => {
    expect(UI_DEFAULTS.monitorIntervalMs).toBe(3000);
    expect(mergeUiState(UI_DEFAULTS, { monitorIntervalMs: 5000 }).monitorIntervalMs).toBe(5000);
    expect(mergeUiState(UI_DEFAULTS, { monitorIntervalMs: 0 }).monitorIntervalMs).toBe(0);
    expect(mergeUiState(UI_DEFAULTS, { monitorIntervalMs: 1234 }).monitorIntervalMs).toBe(3000);
    expect(normalizeMonitorInterval("x")).toBe(3000);
  });
});
