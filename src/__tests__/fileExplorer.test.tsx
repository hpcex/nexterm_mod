import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { FileEntries, type FileView } from "../components/FileEntries";
import { FileExplorer } from "../components/FileExplorer";
import { DEFAULT_SFTP } from "../utils/settingsDefaults";

function explorer(storage: Record<string, string>, dualPane = true) {
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage[key] ?? null });
  return renderToStaticMarkup(
    <FileExplorer
      paneId="test"
      title="Files"
      connected
      hostKey="server"
      start="/"
      settings={DEFAULT_SFTP}
      onSettings={vi.fn()}
      ask={vi.fn()}
      onToast={vi.fn()}
      onPreview={vi.fn()}
      reloadKey={0}
      dualPane={dualPane}
    />
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("file explorer layout", () => {
  it("keeps the local browser opt-in and respects the session capability", () => {
    expect(explorer({})).not.toContain("fx-dual-local");
    expect(explorer({ "nexterm.explorer.dualPane": "1" }, false)).not.toContain("fx-dual-local");
  });

  it("restores independent views with one queue below both status bars", () => {
    const html = explorer({
      "nexterm.explorer.dualPane": "1",
      "nexterm.explorer.localView": JSON.stringify({ mode: "icons" }),
      "nexterm.explorer.view": JSON.stringify({ mode: "details" }),
    });
    const [local, remote] = html.split('class="fx fx-remote"');
    expect(local).toContain("fx-view-icons");
    expect(remote).toContain("fx-view-details");
    expect(html.match(/class="fx-viewseg"/g)).toHaveLength(2);
    expect(html.match(/class="fx-status"/g)).toHaveLength(2);
    expect(html.match(/class="fx-queue"/g)).toHaveLength(1);
    expect(html.indexOf('class="fx-queue"')).toBeGreaterThan(html.lastIndexOf('class="fx-status"'));
  });

  it("keeps the transfer list hidden when closed", () => {
    const html = explorer({ "nexterm.explorer.dualPane": "1", "nexterm.explorer.view": JSON.stringify({ queueOpen: false }) });
    expect(html).not.toContain('class="fx-queue"');
    expect(html).toContain("fx-status-btn");
  });

  it.each(["details", "icons"] as const)("renders selected, draggable local files in %s mode", (mode: FileView["mode"]) => {
    const path = "C:\\report.pdf";
    const html = renderToStaticMarkup(
      <FileEntries
        entries={[{ name: "report.pdf", path, kind: "file", size: 2048, linkDir: false }]}
        selected={new Set([path])}
        view={{ mode, iconSize: "large" }}
        sort={{ key: "name", desc: false }}
        setSort={vi.fn()}
        entryProps={() => ({ draggable: true })}
      />
    );
    expect(html).toContain(mode === "details" ? "fx-row selected" : "fx-tile selected");
    expect(html).toContain(mode === "details" ? "fx-col-size" : "fx-grid-large");
    expect(html).toContain("report.pdf");
    expect(html).toContain('draggable="true"');
  });
});
