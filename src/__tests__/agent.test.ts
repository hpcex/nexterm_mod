import { describe, expect, it } from "vitest";
import {contextLineState, mergeContextLine} from "../utils/agentHooks";
import { agentDisplayName, detectFromScreen, parseOsc7501 } from "../utils/agentStatus";
import { AGENT_STATE_SCRIPT, WINDOWS_AGENT_STATE_SCRIPT, anyInstalled, fromBase64, hasAgyHooks, hasOurHooks, hookStatus, mergeAgyHooks, mergeClaudeSettings, mergeCodexHooks, parseRemoteRead, posixHookCommand, remoteWrite, toBase64 } from "../utils/agentHooks";

describe("OSC 7501", () => {
  it("parses Herdr's format", () => {
    expect(parseOsc7501(":state=blocked:kind=permission:app=claude-code")).toEqual({ state: "blocked", kind: "permission", app: "claude" });
    expect(parseOsc7501(":state=clear:app=codex")).toEqual({ state: "clear", app: "codex" });
    expect(parseOsc7501(":state=bogus")).toBeNull();
    expect(parseOsc7501(":state=working:app=antigravity-cli")).toEqual({ state: "working", kind: undefined, app: "agy" });
    expect(agentDisplayName("agy")).toBe("Antigravity CLI");
  });
});

describe("screen detection", () => {
  it("follows working -> done, blocked, and agent exit", () => {
    const working = detectFromScreen(["✻ Thinking… (esc to interrupt)", "? for shortcuts"], undefined);
    expect(working?.state).toBe("working");
    expect(working?.app).toBe("claude");
    const done = detectFromScreen(["> ", "? for shortcuts"], working);
    expect(done?.state).toBe("done");
    expect(detectFromScreen(["Do you want to proceed?", "❯ 1. Yes"], done)?.state).toBe("blocked");
    expect(detectFromScreen(["user@host:~$ "], done)).toBeUndefined();
    expect(detectFromScreen(["> ", "? for shortcuts"], undefined)?.state).toBe("idle");
  });

  it("identifies the Antigravity banner even with a Gemini model selected", () => {
    const prompt = ["      ▄▀▀▄        Antigravity CLI 1.5.23", ">", "? for shortcuts     Gemini 3.1 Pro · low"];
    const idle = detectFromScreen(prompt, undefined);
    expect(idle).toMatchObject({ app: "agy", state: "idle" });
    const working = detectFromScreen(["⣟  Generating...", "esc to cancel"], idle);
    expect(working).toMatchObject({ app: "agy", state: "working" });
    expect(detectFromScreen(["nexterm/list_panes", "Allow calling this tool?", "> 1. Yes, allow tool call", "esc to cancel"], working))
      .toMatchObject({ app: "agy", state: "blocked", kind: "permission" });
  });
});

describe("hook config merge", () => {
  it("only writes the optional Claude context command on request and protects custom lines",()=>{
    for(const windows of [false,true]) {
      const installed=mergeClaudeSettings("{}",true,windows);
      expect(contextLineState(installed)).toBe("missing");
      const enabled=mergeContextLine(installed,true,windows);
      expect(contextLineState(enabled)).toBe("installed");
      expect(contextLineState(mergeClaudeSettings(enabled,false,windows))).toBe("missing");
      expect(mergeContextLine(enabled,false,windows)).toBe(installed);
      const custom=JSON.stringify({statusLine:{type:"command",command:"custom"}});
      expect(contextLineState(custom)).toBe("custom");
      expect(mergeContextLine(custom,true,windows)).toBe(custom);
      expect(mergeContextLine(custom,false,windows)).toBe(custom);
    }
  });
  it("adds our hooks, keeps others, and removes cleanly", () => {
    const original = JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
    const installed = mergeClaudeSettings(original, true);
    const doc = JSON.parse(installed);
    expect(doc.model).toBe("x");
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.PreToolUse[0].matcher).toBe("*");
    expect(hasOurHooks(installed)).toBe(true);
    // installing twice does not duplicate
    expect(JSON.parse(mergeClaudeSettings(installed, true)).hooks.Stop).toHaveLength(2);
    const removed = JSON.parse(mergeClaudeSettings(installed, false));
    expect(removed.hooks).toEqual({ Stop: [{ hooks: [{ type: "command", command: "say done" }] }] });
    expect(Object.keys(JSON.parse(mergeCodexHooks(null, true)).hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]);
    expect(() => mergeClaudeSettings("{ bad", true)).toThrow();
  });

  it("merges Antigravity's named hooks with flat lifecycle handlers", () => {
    const original = { custom: { Stop: [{ command: "custom-stop" }] } };
    const installed = mergeAgyHooks(JSON.stringify(original), true);
    const { "nexterm-agent-state": entry, custom } = JSON.parse(installed);
    expect(Object.keys(entry)).toEqual(["SessionStart", "PreInvocation", "Stop"]);
    expect(entry.PreInvocation).toEqual([
      { type: "command", command: 'sh "$HOME/.nexterm/agent-state.sh" agy PreInvocation', timeout: 5 },
    ]);
    expect(custom).toEqual(original.custom);
    expect(mergeAgyHooks(installed, true)).toBe(installed);
    expect(hasAgyHooks(installed)).toBe(true);
    expect(JSON.parse(mergeAgyHooks(installed, false))).toEqual(original);
    expect(mergeAgyHooks(null, true, true)).toContain(".nexterm/agent-state.ps1') agy Stop");
    expect(() => mergeAgyHooks('{"nexterm-agent-state":{"Stop":[{"command":"custom"}]}}', true)).toThrow();
  });

  it("round-trips remote reads", () => {
    const text = '{"中文": 1}';
    expect(fromBase64(toBase64(text))).toBe(text);
    const out = `@@WTN@@\n${toBase64(text)}\n@@WTN@@\n\n@@WTN@@\n\n@@WTN@@\n${toBase64("{}")}\n@@WTN@@\nclaude-dir\nagy-dir\nhas-base64\n`;
    expect(parseRemoteRead(out)).toEqual({
      claudeSettings: text, codexHooks: null, script: null, agyHooks: "{}",
      claudeDir: true, codexDir: false, agyDir: true, hasBase64: true,
    });
    expect(parseRemoteRead("@@WTN@@\n\n@@WTN@@\n\n@@WTN@@\n\n@@WTN@@\n\n@@WTN@@\n").agyHooks).toBeNull();
  });

  it("uses Antigravity's shared hooks.json for remote installs", () => {
    expect(remoteWrite("script", null, null, "{}")).toContain('"$HOME/.gemini/config"/hooks.json');
    const python = fromBase64(posixHookCommand(true).match(/b64decode\('([^']+)'\)/)![1]);
    expect(python).toContain("agy=home/'.gemini'/'config'/'hooks.json'");
  });
});

describe("hook install status", () => {
  it("reports installed / missing / absent / outdated", () => {
    const claude = mergeClaudeSettings("{}", true);
    const base = { claudeDir: true, codexDir: false, claudeSettings: claude, codexHooks: null };
    expect(hookStatus({ ...base, script: AGENT_STATE_SCRIPT })).toEqual({ claude: "installed", codex: "absent", agy: "absent", outdated: false });
    expect(hookStatus({ ...base, script: "old" })).toEqual({ claude: "installed", codex: "absent", agy: "absent", outdated: true });
    expect(hookStatus({ ...base, script: null }).claude).toBe("missing");
    expect(hookStatus({ ...base, codexDir: true, claudeSettings: "{}", script: null })).toEqual({ claude: "missing", codex: "missing", agy: "absent", outdated: false });
    const onlyAgy = hookStatus({ ...base, claudeDir: false, claudeSettings: null, agyDir: true, agyHooks: mergeAgyHooks(null, true), script: AGENT_STATE_SCRIPT });
    expect(onlyAgy).toEqual({ claude: "absent", codex: "absent", agy: "installed", outdated: false });
    expect(anyInstalled(onlyAgy)).toBe(true);
  });
});

describe("Windows hook migration", () => {
  it("preserves other commands in a mixed group and replaces old hooks", () => {
    const input = JSON.stringify({ hooks: { Stop: [{ hooks: [
      { type: "command", command: "custom" },
      { type: "command", command: 'sh "$HOME/.nexterm/agent-state.sh" claude Stop' },
    ] }] } });
    const updated = mergeClaudeSettings(input, true, true);
    const groups = JSON.parse(updated).hooks.Stop;
    expect(groups[0].hooks).toEqual([{ type: "command", command: "custom" }]);
    expect(groups[1].hooks[0].command).toContain(".nexterm/agent-state.ps1");
    expect(hasOurHooks(updated)).toBe(true);
    expect(JSON.parse(mergeClaudeSettings(updated, false, true)).hooks.Stop[0].hooks[0].command).toBe("custom");
    expect(hookStatus({ claudeDir: true, codexDir: false, claudeSettings: updated, codexHooks: null, script: WINDOWS_AGENT_STATE_SCRIPT, windows: true }).outdated).toBe(false);
  });
});
