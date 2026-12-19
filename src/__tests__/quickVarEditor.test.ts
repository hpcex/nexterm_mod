import { describe, expect, it } from "vitest";
import type { QuickCommand } from "../types/domain";
import {
  applyQuickVarCompletion,
  insertQuickVar,
  knownQuickVarNames,
  quickVarCompletion,
} from "../utils/quickCommands";

const qc = (command: string, extra: Partial<QuickCommand> = {}): QuickCommand => ({
  id: command,
  label: command,
  group: "",
  command,
  appendNewline: false,
  ...extra,
});

describe("quick command variable completion", () => {
  it("offers names after {{, known ones before built-ins", () => {
    const c = quickVarCompletion("cp {{", 5, ["源路径", "目标路径"]);
    expect(c?.start).toBe(5);
    expect(c?.items.slice(0, 3)).toEqual(["源路径", "目标路径", "$cwd"]);
  });

  it("filters by prefix, then by contained text", () => {
    expect(quickVarCompletion("cd {{$c", 7, [])?.items).toEqual(["$cwd", "$clipboard"]);
    expect(quickVarCompletion("{{路径", 4, ["源路径", "路径A"])?.items).toEqual(["路径A", "源路径"]);
    expect(quickVarCompletion("{{ti", 4, [])?.items).toEqual(["$time", "$timestamp"]);
  });

  it("stays quiet outside a variable", () => {
    expect(quickVarCompletion("echo {", 6, [])).toBeNull();
    expect(quickVarCompletion("{{a}} x", 7, ["a"])).toBeNull();
    expect(quickVarCompletion("{{a:", 4, [])).toBeNull();
    expect(quickVarCompletion("{{a b", 5, [])).toBeNull();
    expect(quickVarCompletion("docker ps --format '{{.", 23, [])).toBeNull();
    expect(quickVarCompletion("{{zzz", 5, [])).toBeNull();
  });

  it("does not offer the name already typed in full", () => {
    expect(quickVarCompletion("{{$cwd", 6, [])).toBeNull();
  });

  it("completes and closes the braces", () => {
    const text = "cd {{$c";
    const c = quickVarCompletion(text, text.length, [])!;
    expect(applyQuickVarCompletion(text, c, "$cwd")).toEqual({ text: "cd {{$cwd}}", caret: 11 });
  });

  it("replaces a name the caret is inside and keeps existing braces and defaults", () => {
    const text = "cp {{sr}} /x";
    const c = quickVarCompletion(text, 6, ["src"])!;
    expect(c.end).toBe(7);
    expect(applyQuickVarCompletion(text, c, "src")).toEqual({ text: "cp {{src}} /x", caret: 8 });
    const withDefault = "{{d:/tmp}}";
    const d = quickVarCompletion(withDefault, 3, ["dst"])!;
    expect(applyQuickVarCompletion(withDefault, d, "dst").text).toBe("{{dst:/tmp}}");
  });
});

describe("inserting quick command variables", () => {
  it("inserts over the selection and leaves the caret after it", () => {
    expect(insertQuickVar("cd  && ls", 3, 3, "$cwd")).toEqual({ text: "cd {{$cwd}} && ls", selStart: 11, selEnd: 11 });
    expect(insertQuickVar("cp old", 3, 6, "src")).toEqual({ text: "cp {{src}}", selStart: 10, selEnd: 10 });
  });

  it("reuses an unclosed {{ before the caret", () => {
    expect(insertQuickVar("echo {{", 7, 7, "$host")).toEqual({ text: "echo {{$host}}", selStart: 14, selEnd: 14 });
    expect(insertQuickVar("echo {{ ", 8, 8, "x", true)).toEqual({ text: "echo {{x}}", selStart: 7, selEnd: 8 });
  });

  it("selects a placeholder name to type over", () => {
    expect(insertQuickVar("ping ", 5, 5, "变量名", true)).toEqual({ text: "ping {{变量名}}", selStart: 7, selEnd: 10 });
  });

  it("collects the names commands use, most used first, without built-ins", () => {
    const list = [qc("ssh {{host2}} {{$user}}"), qc("ping {{ip}}"), qc("curl {{ip}}:{{port}}"), qc("{{x}}", { kind: "action" })];
    expect(knownQuickVarNames(list)).toEqual(["ip", "host2", "port"]);
  });
});
