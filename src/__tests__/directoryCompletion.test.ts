import { afterEach, describe, expect, it, vi } from "vitest";
import { backend } from "../services/backend";
import type { HistoryEntry, ProtocolType, SessionConfig } from "../types/domain";
import { computeCandidates } from "../utils/autoComplete";
import { CommandHistoryStore, historyKeyOf, historyMatches } from "../utils/commandHistory";
import { safeForCompletion, sensitivePrompt } from "../utils/completionSafety";
import { DirectoryCache, directoryMatches, directoryTarget, normalizeCwd, windowsPromptCwd } from "../utils/directoryCompletion";
import { DEFAULT_AUTOCOMPLETE } from "../utils/settingsDefaults";
import { cwdFromOsc7 } from "../utils/sftpPaths";

const here = { key: "ssh://me@server:22", cwd: "/work", perSession: false };
const entry = (command: string, cwd?: string, key = here.key, count = 1): HistoryEntry =>
  ({ command, key, cwd, count, time: Date.now() });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("directory-aware history", () => {
  it("preserves older local matches, then host, then global, with per-scope frequency and deduplication", () => {
    const entries = [
      entry("git local", "/work"),
      entry("git frequent", "/work", here.key, 30),
      entry("git other host", "/work", "other", 9999),
      ...Array.from({ length: 201 }, (_, i) => entry("git away " + i, "/other", here.key, 1000)),
      entry("git local", "/other", "other", 80000),
    ];
    expect(historyMatches(entries, "git ", 3, here).map((e) => e.command)).toEqual(["git frequent", "git local", "git away 200"]);
    const all = historyMatches(entries, "git ", 300, here);
    expect(all.filter((e) => e.command === "git local")).toEqual([entries[0]]);
    expect(all[all.length - 1].key).toBe("other");
    expect(historyMatches(entries, "git ", 300, { ...here, perSession: true }).every((e) => e.key === here.key)).toBe(true);
  });

  it("suppresses relative programs, scripts and wrappers outside the current host and folder", () => {
    const relative = [
      "./deploy", "..\\run.cmd", "sudo ./x", "scripts/run", "app.exe", "python3 -u run.py", "node src/tool.js",
      "bash 'run test.sh'", "pwsh -File run.ps1", "env TEST=true python3.11 foo.py", "cd src && bash run",
    ];
    const shared = ["git status", "/usr/bin/check", "python -m pytest", "sh /opt/build.sh", "ls -la", "curl https://example.com"];
    const entries = [
      ...relative.map((c) => entry(c, "/Work")),
      ...relative.map((c) => entry(c, "/work", "other")),
      ...shared.map((c) => entry(c, "/old")),
      entry("./here", "/work"),
      entry("./legacy"),
    ];
    const result = historyMatches(entries, "", 50, here).map((e) => e.command);
    expect(result[0]).toBe("./here");
    expect(result.slice(1).sort()).toEqual(shared.sort());
    expect(historyMatches(entries, "./", 50, { ...here, cwd: undefined }).map((e) => e.command)).toEqual(["./legacy"]);
  });

  it("round-trips cwd, counts, removals, old JSON and broadcasts without merging folders", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const legacy = { command: "echo ok      time", time: Date.now(), count: 3 };
    vi.spyOn(backend, "loadDataFile").mockResolvedValue([legacy, entry("echo host"), entry("git status", "C:/old")]);
    const listen = vi.spyOn(backend, "onBroadcast");
    const broadcast = vi.spyOn(backend, "broadcast");
    const save = vi.spyOn(backend, "saveDataFile").mockResolvedValue(undefined);
    const store = new CommandHistoryStore();
    const ready = store.load();
    store.add("git status", "Dev", here.key, "C:\\New\\");
    await ready;
    store.add("git status", "Dev", here.key, "c:/new");
    expect(store.all().map((e) => e.command)).toEqual(["echo ok", "echo host", "git status", "git status"]);
    expect(store.all()[3].count).toBe(2);
    expect(broadcast.mock.calls[1][1]).toMatchObject({ change: { entry: { cwd: "c:/new" } } });
    const receive = listen.mock.calls[0][1];
    receive({ from: "term-2", change: { op: "add", entry: entry("git status", "/third") } });
    receive({ from: "term-2", change: { op: "remove", key: here.key, command: "git status", cwd: "C:/old" } });
    store.remove("git status", here.key, "C:/NEW");
    store.add("export API_TOKEN=private", "Dev", here.key, "/third");
    store.add(" hidden", "Dev", here.key, "/third");
    expect(store.all().length).toBe(3);
    expect(broadcast).toHaveBeenCalledTimes(3);
    store.flush();
    expect(save).toHaveBeenCalledWith("command_history", [expect.objectContaining({ command: "echo ok" }), entryLike("echo host"), entryLike("git status", "/third")]);
  });

  it("keeps local and node sessions separate", () => {
    const s = { protocol: "powershell" } as SessionConfig;
    expect(historyKeyOf(s)).not.toEqual(historyKeyOf({ ...s, node: "1234567890" }));
  });
});

function entryLike(command: string, cwd?: string) {
  return expect.objectContaining({ command, cwd });
}

describe("directory candidates", () => {
  const matches = (input: string, names: string[], protocol: ProtocolType = "ssh") => {
    const target = directoryTarget(input, { protocol });
    return target ? directoryMatches(target, names) : [];
  };

  it("uses exact absolute paths, OSC 7 percent decoding and standard Windows prompts", () => {
    expect(normalizeCwd(cwdFromOsc7("file:///C:/项目/a%20b/")!)).toBe("C:/项目/a b");
    expect(cwdFromOsc7("file://box/tmp/100%2520 ")).toBe("/tmp/100%20 ");
    expect(windowsPromptCwd("PS D:\\dev\\项目> ")).toBe("D:/dev/项目");
    expect(windowsPromptCwd("C:\\>")).toBe("C:/");
    expect(windowsPromptCwd("\\\\server\\share>")).toBeUndefined();
    expect(normalizeCwd("/")).toBe("/");
    expect(normalizeCwd("/work/Case\\ x/")).toBe("/work/Case\\ x");
    expect(normalizeCwd("/work/\n")).toBeUndefined();
    expect(normalizeCwd("../")).toBeUndefined();
  });

  it("triggers only at supported command positions and skips node-local shells", () => {
    for (const s of ["git", "echo ./", "git add ", "./sub/", "python /opt/", "python -c ", "cat foo"]) {
      expect(directoryTarget(s, { protocol: "ssh" })).toBeUndefined();
    }
    expect(directoryTarget("./", { protocol: "adb" })).toBeUndefined();
    expect(directoryTarget("./", { protocol: "wsl", node: "123" })).toBeUndefined();
    expect(directoryTarget("./", { protocol: "ssh", node: "123" })).toBeDefined();
  });

  it("escapes spaces and quotes, preserves case and typed text, filters interpreter extensions", () => {
    const names = ["Build.exe", "run me.py", "run.sh", "run'it.py", "测试.sh", "run", "a(b).sh"];
    expect(matches("python3 ru", names, "wsl")).toEqual(["python3 run\\ me.py", "python3 run\\'it.py"]);
    expect(matches("python3 'ru", names)).toEqual(["python3 'run me.py'"]);
    expect(matches("sudo ./测", names)).toEqual(["sudo ./测试.sh"]);
    expect(matches("bash ./a", names)).toEqual(["bash ./a\\(b\\).sh"]);
    expect(matches("./b", names)).toEqual([]);
    expect(matches(".\\b", names, "powershell")).toEqual([".\\build.exe"]);
    expect(matches(".\\run", ["run me.ps1"], "powershell")).toEqual([".\\run\x60 me.ps1"]);
    expect(matches('& ".\\ru', ["run me.ps1"], "powershell")).toEqual(['& ".\\run me.ps1"']);
    expect(matches("bu", names, "cmd")).toEqual(["build.exe"]);
    expect(matches('"ru', ["run me.cmd"], "cmd")).toEqual(['"run me.cmd"']);
    expect(matches("./ru", names, "gitbash")).toContain("./run");
  });

  it("rejects control input, expansion, path traversal and secret contents across sources", () => {
    expect(matches("./", ["../foo", "a\nb", "foo\t", "x|y", "x$(id).sh", ".env", "abc;ls", "bad\u202esh", "one&two.cmd"])).toEqual([]);
    const bad = [
      "echo a\rb", "echo x\ncmd", "echo \x1b[2J", "echo abc\t", " secret", "mysql -pabc",
      "sshpass -p test ssh me", "echo password=test", "curl -u me:pass", "docker login --password example",
      "export MY_API_KEY='x'", "set DB_PASSWORD=foo", "curl https://user:secret@example.test",
      "curl -H 'Authorization: Bearer token'", "npm --token abc", "echo ghp_123456789012345",
      "git clone https://token@example.com/x", "set -gx GIT_TOKEN value", "echo value | docker login --password-stdin",
    ];
    for (const cmd of bad) expect(safeForCompletion(cmd), cmd).toBe(false);
    expect(sensitivePrompt("[sudo] password for user: ")).toBe(true);
    expect(sensitivePrompt("Enter passphrase for key 'C:\\Users\\me\\id': ")).toBe(true);
    expect(sensitivePrompt("请输入密码：")).toBe(true);
    expect(sensitivePrompt("PS C:\\> ")).toBe(false);
    expect(historyMatches(bad.map((s) => entry(s, "/work")), "", 40, here)).toEqual([]);
    const src = {
      history: bad.map((s) => entry(s)), catalog: [], options: [],
      quickCommands: bad.map((command) => ({ command, label: "test", id: "1", group: "", appendNewline: true })),
    };
    expect(computeCandidates("echo", src, DEFAULT_AUTOCOMPLETE)).toEqual([]);
  });

  it("merges and deduplicates without erasing input or appending Enter", () => {
    const src = {
      history: [entry("./build")], localHistory: [entry("./test")], directory: ["./build", "./test", "./run"],
      quickCommands: [], catalog: [], options: [],
    };
    const items = computeCandidates("./", src, DEFAULT_AUTOCOMPLETE);
    expect(items.map((i) => [i.insert, i.kind])).toEqual([["test", "history"], ["build", "directory"], ["run", "directory"]]);
    expect(computeCandidates("./", src, { ...DEFAULT_AUTOCOMPLETE, directory: false }).map((i) => i.kind)).toEqual(["history", "history"]);
  });

  it("coalesces in-flight reads and caches both success and failure until expiry", async () => {
    vi.useFakeTimers();
    const cache = new DirectoryCache();
    const refresh = vi.fn();
    const read = vi.fn().mockResolvedValue(["demo"]).mockRejectedValueOnce(new Error("offline"));
    const get = (key: string) => cache.get(key, read, refresh);
    get("one");
    get("one");
    await vi.advanceTimersByTimeAsync(4000);
    expect(get("one")).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1001);
    get("one");
    await vi.advanceTimersByTimeAsync(10);
    expect(get("one")).toEqual(["demo"]);
    expect(get("two")).toEqual([]);
    cache.clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(get("one")).toEqual([]);
    await vi.advanceTimersByTimeAsync(16000);
    expect(get("one")).toEqual([]);
    expect(read).toHaveBeenCalledTimes(5);
  });
});
