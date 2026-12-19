import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { sftpSyncResources } from "../i18n.sftpSync";
import { SftpSyncButton, SyncDialog } from "../components/SftpSync";
import { backend } from "../services/backend";
import {
  allowedActions, defaultAction, newerAction, selection, syncError,
  type SyncEntry, type SyncRow,
} from "../utils/sftpSync";

const file = (size: number, mtime: number | null): SyncEntry => ({ kind: "file", size, mtime });
const local = file(12, 100);
const remote = file(10, 99);
const dir: SyncEntry = { kind: "dir", size: 4096, mtime: 100 };
const both = { path: "project/file", local, remote, blocked: null };
const upload = { ...both, path: "a", remote: null };
const download = { ...both, path: "b", local: null };
const empty = { ...download, path: "empty", remote: dir };
const blocked: SyncRow = { ...both, path: "link", blocked: "special" };

describe("directory sync decisions", () => {
  it("never overwrites a conflict by default and keeps empty folders", () => {
    const rows = [both, upload, download, empty, blocked];
    const actions = rows.map((row) => defaultAction(row, "both"));
    expect(actions).toEqual(["skip", "upload", "download", "download", "skip"]);
    expect(selection(rows, actions, "both")).toEqual({
      choices: [{ index: 1, direction: "upload" }, { index: 2, direction: "download" }, { index: 3, direction: "download" }],
      upload: 1, download: 2, overwrite: 0, bytes: 22,
    });
  });

  it("keeps row indices stable when skipping and only sends indices and directions", () => {
    const rows = [download, blocked, both, upload];
    const chosen = selection(rows, ["skip", "upload", "download", "skip"], "both");
    expect(chosen.choices).toEqual([{ index: 2, direction: "download" }]);
    expect(chosen.overwrite).toBe(1);
    expect(chosen.bytes).toBe(remote.size);
  });

  it("enforces one-way mode for defaults, per-file choices, and newer-file decisions", () => {
    expect(defaultAction(download, "upload")).toBe("skip");
    expect(defaultAction(upload, "download")).toBe("skip");
    expect(defaultAction(both, "upload")).toBe("skip");
    expect(allowedActions(both, "upload")).toEqual(["skip", "upload"]);
    expect(allowedActions(both, "download")).toEqual(["skip", "download"]);
    expect(allowedActions(blocked, "both")).toEqual(["skip"]);
    expect(selection([both, download], ["download", "upload"], "upload").choices).toHaveLength(0);
    expect(newerAction(both, "download")).toBe("skip");
    expect(newerAction(both, "upload")).toBe("upload");
    expect(newerAction({ ...both, remote: file(1, 105) }, "both")).toBe("download");
    expect(newerAction({ ...both, remote: file(1, 100) }, "both")).toBe("skip");
    expect(newerAction({ ...both, remote: file(1, null) }, "both")).toBe("skip");
    expect(newerAction(blocked, "both")).toBe("skip");
  });
});

const props = { paneId: "pane", title: "host", cwd: "/data", localDir: "C:\\folder", transfers: [], onQueued: vi.fn() };
afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage("zh-CN");
});

describe("SFTP sync entry points", () => {
  it("only offers sync after a successful SFTP listing", () => {
    for (const protocol of ["scp", "adb", "ftp", "ftps", "webdav", "s3"]) {
      expect(renderToStaticMarkup(<SftpSyncButton {...props} protocol={protocol} />)).toBe("");
    }
    expect(renderToStaticMarkup(<SftpSyncButton {...props} protocol="sftp" cwd="" />)).toBe("");
    expect(renderToStaticMarkup(<SftpSyncButton {...props} protocol="sftp" compact />)).toContain("icon-btn-xs");
    expect(renderToStaticMarkup(<SftpSyncButton {...props} protocol="sftp" />)).toContain("fx-cmd");
  });

  it.each(["en-US", "zh-CN"] as const)("renders a read-only setup in %s with no pre-scan apply", async (lang) => {
    await i18n.changeLanguage(lang);
    const scan = vi.spyOn(backend, "sftpSyncScan");
    const apply = vi.spyOn(backend, "sftpSyncApply");
    const copy = sftpSyncResources[lang].sftpSync;
    const html = renderToStaticMarkup(<SyncDialog {...props} onClose={vi.fn()} />);
    expect(html).toContain(copy.scan);
    expect(html).toContain(copy.note);
    expect(html).toContain(props.cwd);
    expect(html).toContain(props.localDir);
    expect(html).not.toContain(copy.apply.split("{{")[0]);
    expect(html).not.toContain("sftpSync.");
    expect(scan).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(syncError("sync.changed", i18n.t)).toBe(copy.errors.changed);
    expect(syncError("sync.backup: /dir/x.bak", i18n.t)).toBe(copy.errors.backup + ": /dir/x.bak");
    expect(syncError("Disk full", i18n.t)).toBe("Disk full");
  });
});
