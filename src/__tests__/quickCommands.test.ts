import { describe, expect, it } from "vitest";
import type { QuickCommand } from "../types/domain";
import {
  QUICKBAR_ALL_GROUP,
  QUICKBAR_MAX_ROWS,
  commandsOf,
  fillQuickVariables,
  fromEditor,
  moveInGroup,
  parseQuickIcon,
  quickBarHeight,
  quickBarRowsAfterDrag,
  quickGroups,
  quickBuiltinValue,
  quickPayload,
  quickVariables,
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

describe("quick command variables", () => {
  it("finds variables once each, with defaults and built-ins", () => {
    expect(quickVariables("cp -r {{源始路径}} {{目标路径:/tmp}} {{源始路径}}")).toEqual([
      { name: "源始路径" },
      { name: "目标路径", defaultValue: "/tmp" },
    ]);
    expect(quickVariables("cd {{ $cwd }} && echo {{$date}}")).toEqual([
      { name: "$cwd", builtin: "cwd" },
      { name: "$date", builtin: "date" },
    ]);
    // A default given only on a later occurrence still counts; an empty default is kept.
    expect(quickVariables("{{a}} {{a:1}} {{b:}}")).toEqual([{ name: "a", defaultValue: "1" }, { name: "b", defaultValue: "" }]);
  });

  it("leaves templates of other tools alone", () => {
    expect(quickVariables("docker ps --format '{{.Names}} {{json .}}' {{$nope}} {{}}")).toEqual([]);
    const cmd = qc("a", "g", { command: "docker inspect -f '{{.State}}' {{id}}" });
    expect(quickPayload(cmd, { id: "web" })).toBe("docker inspect -f '{{.State}}' web");
  });

  it("fills values into the payload as typed", () => {
    const cmd = qc("a", "g", { command: "cp -r {{src}} {{dst:/tmp}}", appendNewline: true });
    expect(quickPayload(cmd, { src: "/a b", dst: "/tmp" })).toBe("cp -r /a b /tmp\r");
    // No value: the placeholder is sent as written.
    expect(fillQuickVariables("echo {{x}}", {})).toBe("echo {{x}}");
    // Values are not unescaped even when the command decodes escapes, and `$&` is literal.
    const esc = qc("a", "g", { command: "echo {{v}}\r", escapes: true });
    expect(quickPayload(esc, { v: "a\tb $&" })).toBe("echo a\tb $&\r");
  });

  it("gives built-in values from the terminal", () => {
    const now = new Date(2026, 0, 2, 3, 4, 5);
    expect(quickBuiltinValue("date", { now })).toBe("2026-01-02");
    expect(quickBuiltinValue("time", { now })).toBe("03:04:05");
    expect(quickBuiltinValue("timestamp", { now })).toBe(String(Math.floor(now.getTime() / 1000)));
    expect(quickBuiltinValue("host", { host: "10.0.0.1" })).toBe("10.0.0.1");
    expect(quickBuiltinValue("port", { port: 22 })).toBe("22");
    expect(quickBuiltinValue("cwd", {})).toBeUndefined();
    expect(quickBuiltinValue("user", { user: "" })).toBeUndefined();
  });
});
