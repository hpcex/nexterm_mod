import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import "../i18n";
import { HardwareView } from "../components/ServerMonitorHardware";

vi.mock("../components/ServerMonitorExtras", () => ({
  useHostText: () => ({
    text: [
      "@@memory", "usable=8589934592",
      "@@dimm", "slot=A", "size=4 GB",
      "@@dimm", "slot=A", "size=4 GB",
      "@@gpu", "bus=00000000:01:00.0", "model=NVIDIA",
      "@@pci", "bus=0000:01:00.0", "model=Duplicate",
      "@@pci", "bus=0000:02:00.0", "model=AMD",
      "@@disk", "device=sda", "bytes=1073741824",
      "@@disk", "device=sdb", "bytes=2147483648",
    ].join("\n"),
  }),
}));

it("shows single devices directly and numbers each set of collapsible devices from one", () => {
  const html = renderToStaticMarkup(<HardwareView paneId="test" actions={null} />);
  expect(html).toContain('<h4 class="section-heading">内存</h4>');
  expect(html).not.toContain("mon-summary-bar");
  expect(html).not.toContain("mon-note");
  expect(html).not.toContain("Duplicate");
  const rows = Array.from(html.matchAll(/<summary>(.*?)<\/summary>/g), ([, row]) =>
    Array.from(row.matchAll(/<span[^>]*>(.*?)<\/span>/g), ([, text]) => text)
  );
  expect(rows).toEqual([
    ["内存条 #1", "A", "4 GB"],
    ["内存条 #2", "A", "4 GB"],
    ["显卡 #1", "NVIDIA"],
    ["显卡 #2", "AMD"],
    ["磁盘 #1", "sda", "1.0 GB"],
    ["磁盘 #2", "sdb", "2.0 GB"],
  ]);
});
