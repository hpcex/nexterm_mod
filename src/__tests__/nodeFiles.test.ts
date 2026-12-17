import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeStatus } from "../types/domain";
import { browserCaps } from "../utils/filesSession";
import { nodeDropDir, withDropLock, nodePromptTracker, canWriteNodeDir, sameDropSession, retainPendingDrops, nativePath, nodeCd, nodeCwd, nodeFileAccess, nodeInput, nodeShell, resolveNodePath } from "../utils/nodeFiles";
import { cwdFromOsc7 } from "../utils/sftpPaths";
import { collectDrop, enqueueDrop } from "../components/SftpPanel";
import { backend } from "../services/backend";
import { DEFAULT_SFTP } from "../utils/settingsDefaults";

function status(files?: string, os = "windows"): NodeStatus {
  const caps = files && files !== "off" ? ["pty", "files"] : ["pty"];
  return { id: "1234567890", online: true, rttMs: 1, hello: { os, version: "0", hostname: "box", arch: "x86", proto: 1, policy: { files, fileProtocol: 2 }, caps } };
}

const node = "1234567890";
describe("node file browser", () => {
  it("restricts files to Windows-native node shells", () => {
    expect(nodeShell({ node, protocol: "powershell" })).toBe("powershell");
    expect(nodeShell({ node, protocol: "cmd" })).toBe("cmd");
    expect(nodeShell({ node, protocol: "custom", shellCommand: " " }, status("read"))).toBe("powershell");
    expect(nodeShell({ node, protocol: "custom", shellCommand: "foo" }, status("read"))).toBeUndefined();
    expect(nodeShell({ node, protocol: "custom" }, status("read", "linux"))).toBeUndefined();
    expect(nodeShell({ protocol: "powershell" })).toBeUndefined();
    for (const protocol of ["ssh", "serial", "wsl", "gitbash", "adb", "files"] as const) {
      expect(nodeShell({ node, protocol }, status("read"))).toBeUndefined();
    }
  });

  it("distinguishes old, disabled, read-only and read-write nodes", () => {
    expect(nodeFileAccess(status())).toBe("upgrade");
    const old = status("read_write");
    old.hello!.policy = { files: "read_write" };
    expect(nodeFileAccess(old)).toBe("upgrade");
    expect(nodeFileAccess(status("off"))).toBe("off");
    expect(nodeFileAccess(status("read"))).toBe("read");
    expect(nodeFileAccess(status("read_write"))).toBe("write");
    expect(browserCaps("node_read")).toMatchObject({ editLocal: false, chmod: false, symlink: false });
    expect(browserCaps("node")).toMatchObject({ editLocal: true, chmod: false, symlink: false });
  });

  it("maps OSC 7, native paths, drive roots and typed completions", () => {
    expect(nodeCwd(cwdFromOsc7("file:///D:/实验%20文件")!)).toBe("/D:/实验 文件");
    expect(nodeCwd("c:\\")).toBe("/C:");
    expect(nodeCwd("/C:")).toBe("/C:");
    expect(nativePath("/C:")).toBe("C:\\");
    expect(nativePath("/D:/实验 文件")).toBe("D:\\实验 文件");
    expect(nodeInput("D:\\test\\")).toBe("/D:/test/");
    expect(resolveNodePath("d:\\a\\..\\b", "/C:", "/C:/Users/test")).toBe("/D:/b");
    expect(resolveNodePath("..", "/C:", "/C:/Users/test")).toBe("/");
    expect(resolveNodePath("~\\dir", "/D:", "/C:/Users/test")).toBe("/C:/Users/test/dir");
    for (const bad of ["D:folder", "HKCU:\\", "/home", "\\\\host\\share", "C:\\..\\bad", "C:\\a\nb"]) {
      expect(nodeCwd(bad)).toBeUndefined();
    }
  });

  it("quotes PowerShell literals and avoids CMD variable expansion", () => {
    expect(nodeCd("powershell", "/D:/[data]/a'b")).toBe("Set-Location -LiteralPath 'D:\\[data]\\a''b'\r");
    expect(nodeCd("cmd", "/C:/a & b")).toBe('cd /d "C:\\a & b"\r');
    for (const p of ["/", "/D:/bad\rname", '/D:/a"b']) expect(nodeCd("powershell", p)).toBeUndefined();
    expect(nodeCd("cmd", "/C:/%name%")).toBeUndefined();
    expect(nodeCd("cmd", "/C:/!name!")).toBeUndefined();
  });
});

afterEach(() => vi.restoreAllMocks());

it("stages a terminal drop with an empty directory and a file in the selected node folder", async () => {
  const stage = vi.spyOn(backend, "sftpStage").mockResolvedValue("C:\\stage");
  const enqueue = vi.spyOn(backend, "transferEnqueue").mockResolvedValue([]);
  const write = vi.spyOn(backend, "writeTerminal");
  const file = { name: "abc.txt", size: 3 } as File;
  const folder = (name: string, entries: unknown[]) => ({
    name, isDirectory: true, createReader: () => ({ readEntries: (ok: (batch: unknown[]) => void) => ok(entries.splice(0)) }),
  });
  const root = folder("资料", [folder("empty", []), { name: file.name, isFile: true, file: (ok: (f: File) => void) => ok(file) }]);
  const items = await collectDrop({ items: [{ webkitGetAsEntry: () => root }] } as unknown as DataTransfer);
  await enqueueDrop(items, "pane", "/D:/target", DEFAULT_SFTP);
  expect(stage.mock.calls.map(args => args.slice(1, 3))).toEqual([["资料/empty", null], ["资料/abc.txt", file]]);
  expect(enqueue).toHaveBeenCalledWith([expect.objectContaining({
    instanceId: "pane", direction: "upload", localPath: "C:\\stage\\资料", remotePath: "/D:/target/资料",
    options: expect.objectContaining({ cleanup: "C:\\stage" }),
  })]);
  expect(write).not.toHaveBeenCalled();
});

describe("node upload lifecycle", () => {
  it("invalidates an old OSC 7 when a custom prompt changes providers", () => {
    const state = nodePromptTracker();
    state.report();
    expect(state.clearOnMark("A")).toBe(false);
    expect(nodeDropDir("powershell", "custom > ", "/D:/a")).toBe("/D:/a");
    expect(state.clearOnMark("C")).toBe(true);
    state.clearOnMark("D;0");
    expect(state.clearOnMark("A")).toBe(true);
    expect(nodeDropDir("powershell", "custom > ", undefined)).toBeUndefined();
    expect(nodeDropDir("powershell", "PS HKCU:\\> ", "/D:/a")).toBeUndefined();
    expect(nodeDropDir("cmd", "unknown>", "/D:/a")).toBeUndefined();
    expect(nodeDropDir("cmd", "C:\\work>", undefined)).toBe("/C:/work");
    expect(nodeCwd(cwdFromOsc7("file:///D:/a%23b%20%25")!)).toBe("/D:/a#b %");
  });

  it("rejects writes to virtual, disconnected and read-only targets", () => {
    expect(canWriteNodeDir("/D:", true, false)).toBe(false);
    expect(canWriteNodeDir("/", false, false)).toBe(false);
    expect(canWriteNodeDir("", false, false)).toBe(false);
    expect(canWriteNodeDir("/D:/Shared", false, true)).toBe(false);
    expect(canWriteNodeDir("/D:/Shared", false, false)).toBe(true);
    const original = { reconnectCount: 1, session: { node }, status: "connected" };
    expect(sameDropSession(original, original)).toBe(true);
    expect(sameDropSession({ ...original, reconnectCount: 2 }, original)).toBe(false);
    expect(sameDropSession({ ...original, session: { node: "other" } }, original)).toBe(false);
    expect(sameDropSession({ ...original, status: "disconnected" }, original)).toBe(false);
  });

  it("keeps other panes' drops independent during selection, staging and reconnect", async () => {
    const a = { id: "a", session: { node }, status: "connected", reconnectCount: 1 };
    const b = { ...a, id: "b" };
    const both = new Map([["a", a], ["b", b]]);
    expect(retainPendingDrops(both, () => true)).toBe(both);
    const one = retainPendingDrops(both, item => item !== a);
    expect([...one.values()]).toEqual([b]);
    const live = new Map(both).set("b", { ...b, reconnectCount: 2 });
    const current = retainPendingDrops(both, item => sameDropSession(live.get(item.id), item));
    expect([...current.values()]).toEqual([a]);
    await withDropLock("a", async () => {
      expect(await withDropLock("b", async () => {})).toBe(true);
      expect(await withDropLock("a", async () => {})).toBe(false);
    });
  });

  const item = { name: "a", bytes: 9, files: [{ rel: "a", file: { name: "a", size: 9 } as File }] };
  it("deduplicates a pending batch, reports progress and pins the initial pane generation", async () => {
    vi.spyOn(backend, "nodeFileSession").mockResolvedValue({ epoch: "original", path: "/D:/Target" });
    let finish!: () => void;
    const stage = vi.spyOn(backend, "sftpStage").mockImplementation((_token, _rel, _file, progress) => new Promise(resolve => {
      progress?.(9);
      finish = () => resolve("C:\\stage");
    }));
    const queue = vi.spyOn(backend, "transferEnqueue").mockResolvedValue([]);
    const progress = vi.fn();
    const task = () => enqueueDrop([item], "one", "/d:/target", DEFAULT_SFTP, progress, {
      epoch: "original", current: () => true, error: "changed",
    });
    const pending = withDropLock("one", task);
    await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce());
    expect(await withDropLock("one", task)).toBe(false);
    expect(progress).toHaveBeenLastCalledWith({ done: 9, total: 9 });
    finish();
    expect(await pending).toBe(true);
    expect(queue).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ remotePath: "/D:/Target/a" })], "original");
  });

  it("discards staged files on reconnect, and refuses virtual locations before staging", async () => {
    const check = vi.spyOn(backend, "nodeFileSession").mockResolvedValueOnce({epoch:"v1",path:null})
      .mockResolvedValue({epoch:"v1",path:"/D:/target"});
    let live = true;
    const stage = vi.spyOn(backend, "sftpStage").mockImplementation(async () => { live = false; return "C:\\stage"; });
    const discard = vi.spyOn(backend, "sftpDiscardStage").mockResolvedValue();
    const queue = vi.spyOn(backend, "transferEnqueue").mockResolvedValue([]);
    const task = () => enqueueDrop([item], "one", "/D:/target", DEFAULT_SFTP, vi.fn(), {
      epoch: "v1", current: () => live, error: "changed",
    });
    await expect(task()).rejects.toThrow("changed");
    expect(stage).not.toHaveBeenCalled();
    await expect(task()).rejects.toThrow("changed");
    expect(check).toHaveBeenCalledTimes(2);
    expect(discard).toHaveBeenCalledWith([stage.mock.calls[0][0]]);
    expect(queue).not.toHaveBeenCalled();
  });
});
