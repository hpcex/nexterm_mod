import { describe, expect, it } from "vitest";
import type { QuickCommand } from "../types/domain";
import {
  QUICKBAR_ALL_GROUP,
  QUICKBAR_MAX_ROWS,
  commandsOf,
  fromEditor,
  moveInGroup,
  parseQuickIcon,
  quickBarHeight,
  quickBarRowsAfterDrag,
  quickGroups,
  quickPayload,
  remapQuickBarSessionGroups,
  rememberQuickBarGroup,
  resolveQuickBarGroup,
  toEditor,
} from "../utils/quickCommands";

const qc = (id: string, group: string, extra: Partial<QuickCommand> = {}): QuickCommand => ({
  id,
  label: id,
  group,
  command: "",
  appendNewline: false,
  ...extra,
});

describe("quick command text", () => {
  it("sends line breaks as Enter and adds Enter when asked", () => {
    expect(quickPayload(qc("a", "g", { command: "ls -l", appendNewline: true }))).toBe("ls -l\r");
    expect(quickPayload(qc("a", "g", { command: "a\nb\r\nc" }))).toBe("a\rb\rc");
    // Imported WindTerm text already ends with CR: no second Enter.
    expect(quickPayload(qc("a", "g", { command: "ip link\r", appendNewline: true }))).toBe("ip link\r");
  });

  it("decodes backslash escapes when sending, like WindTerm", () => {
    // Off unless the command asks for it (WindTerm imports): backslashes go out as typed.
    expect(quickPayload(qc("a", "g", { command: "printf 'a\\nb' C:\\tools" }))).toBe("printf 'a\\nb' C:\\tools");
    const plain = qc;
    const qcEsc = (id: string, group: string, extra: Partial<QuickCommand> = {}) => plain(id, group, { escapes: true, ...extra });
    expect(quickPayload(qcEsc("a", "g", { command: "ls\\r" }))).toBe("ls\r");
    expect(quickPayload(qcEsc("a", "g", { command: "a\\nb\\tc\\x03\\e[A" }))).toBe("a\rb\tc\x03\x1b[A");
    expect(quickPayload(qcEsc("a", "g", { command: "echo \\\\n \\. \\x4" }))).toBe("echo \\n \\. \\x4");
    // An escaped CR at the end counts as Enter: no second one.
    expect(quickPayload(qcEsc("a", "g", { command: "ip link\\r", appendNewline: true }))).toBe("ip link\r");
    // The editor keeps the escapes as written.
    expect(toEditor(qc("a", "g", { command: "ls\\r" })).text).toBe("ls\\r");
  });

  it("round-trips through the editor", () => {
    const imported = qc("a", "g", { command: "export A=1\rexport B=2\r" });
    const ed = toEditor(imported);
    expect(ed).toEqual({ text: "export A=1\nexport B=2", enter: true });
    const back = fromEditor(ed.text, ed.enter);
    expect(quickPayload({ ...imported, ...back })).toBe("export A=1\rexport B=2\r");
  });
});

describe("quick command icons", () => {
  it("reads WindTerm icons and falls back for unknown ones", () => {
    expect(parseQuickIcon("session::wifi-darkturquoise")).toEqual({ shape: "wifi", color: "darkturquoise" });
    expect(parseQuickIcon("pinwheel-coral")).toEqual({ shape: "pinwheel", color: "coral" });
    expect(parseQuickIcon("nonsense-#12345g")).toEqual({ shape: "tag", color: "coral" });
    expect(parseQuickIcon(undefined).shape).toBe("tag");
  });
});

describe("quick command groups", () => {
  const list = [qc("b", "快速"), qc("a", "运维"), qc("c", "快速"), qc("d", "")];

  it("keeps the saved group order, then groups only commands use", () => {
    expect(quickGroups(list, { groups: ["运维", "空分组"] }, "自定义")).toEqual(["运维", "空分组", "快速", "自定义"]);
  });

  it("lists a group's commands in order or by label", () => {
    expect(commandsOf(list, "快速", "自定义").map((c) => c.id)).toEqual(["b", "c"]);
    expect(commandsOf(list, "快速", "自定义", true).map((c) => c.id)).toEqual(["b", "c"].sort());
    expect(commandsOf(list, "自定义", "自定义").map((c) => c.id)).toEqual(["d"]);
  });

  it("moves a command within its group only", () => {
    const moved = moveInGroup(list, "c", -1, "自定义");
    expect(moved.map((c) => c.id)).toEqual(["c", "a", "b", "d"]);
    expect(moveInGroup(list, "b", -1, "自定义")).toBe(list);
    expect(moveInGroup(list, "a", 1, "自定义")).toBe(list);
  });
});

describe("quick bar rows", () => {
  it("keeps the single-row height and grows by one chip row each", () => {
    expect(quickBarHeight(1)).toBe(38);
    expect(quickBarHeight(2)).toBe(68);
    expect(quickBarHeight(0)).toBe(38);
    expect(quickBarHeight(99)).toBe(quickBarHeight(QUICKBAR_MAX_ROWS));
  });

  it("snaps a drag of the top edge to whole rows", () => {
    expect(quickBarRowsAfterDrag(1, -10)).toBe(1);
    expect(quickBarRowsAfterDrag(1, -16)).toBe(2);
    expect(quickBarRowsAfterDrag(1, -60)).toBe(3);
    expect(quickBarRowsAfterDrag(3, 60)).toBe(1);
    expect(quickBarRowsAfterDrag(1, 200)).toBe(1);
    expect(quickBarRowsAfterDrag(1, -2000)).toBe(QUICKBAR_MAX_ROWS);
  });
});

describe("quick bar per-session group memory", () => {
  const groups = ["默认", "A组", "B组"];

  it("remembers and restores a separate group per session", () => {
    let bar = rememberQuickBarGroup(undefined, "id:sess-a", "A组");
    bar = rememberQuickBarGroup(bar, "id:sess-b", "B组");

    expect(resolveQuickBarGroup(bar, groups, "默认", "id:sess-a")).toEqual({ group: "A组", isAll: false });
    expect(resolveQuickBarGroup(bar, groups, "默认", "id:sess-b")).toEqual({ group: "B组", isAll: false });
    // Session without a remembered group falls back to the global default or first group.
    expect(resolveQuickBarGroup(bar, groups, "默认", "id:sess-c")).toEqual({ group: "默认", isAll: false });
  });

  it("remembers the global default when no session is active", () => {
    const bar = rememberQuickBarGroup(undefined, null, "B组");
    expect(resolveQuickBarGroup(bar, groups, "默认", null)).toEqual({ group: "B组", isAll: false });
    expect(resolveQuickBarGroup(bar, groups, "默认", "id:new")).toEqual({ group: "B组", isAll: false });
  });

  it("supports All mode and falls back safely if a group is removed", () => {
    const bar = rememberQuickBarGroup(undefined, "id:sess-a", QUICKBAR_ALL_GROUP);
    expect(resolveQuickBarGroup(bar, groups, "默认", "id:sess-a")).toEqual({ group: QUICKBAR_ALL_GROUP, isAll: true });
    // Only one group left: All collapses to that single group.
    expect(resolveQuickBarGroup(bar, ["默认"], "默认", "id:sess-a")).toEqual({ group: "默认", isAll: false });
  });

  it("remaps remembered groups on rename and cleans them up on delete", () => {
    let bar = rememberQuickBarGroup(undefined, "id:sess-a", "A组");
    bar = rememberQuickBarGroup(bar, null, "A组");

    const renamed = remapQuickBarSessionGroups(bar, "A组", "核心交换机");
    expect(resolveQuickBarGroup(renamed, ["默认", "核心交换机"], "默认", "id:sess-a")).toEqual({
      group: "核心交换机",
      isAll: false,
    });
    expect(renamed.defaultGroup).toBe("核心交换机");

    const deleted = remapQuickBarSessionGroups(renamed, "核心交换机", null);
    expect(deleted.sessionGroups).toEqual({});
    expect(deleted.defaultGroup).toBeUndefined();
    expect(resolveQuickBarGroup(deleted, ["默认", "B组"], "默认", "id:sess-a")).toEqual({
      group: "默认",
      isAll: false,
    });
  });
});
