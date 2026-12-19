import { describe, expect, it } from "vitest";
import { groupHardware, parseHardware } from "../utils/serverHardware";

describe("hardware inventory", () => {
  it("keeps repeated devices, trims values and drops unavailable placeholders", () => {
    expect(parseHardware("@@cpu\r\nmodel= Test CPU\r\nthreads=8\r\n@@board\r\nmodel=To Be Filled By O.E.M.\r\n@@dimm\nmodel=A=B\nslot=DIMM A\n@@dimm\nsize=16 GB\n@@end\nmodel=ignored")).toEqual([
      { kind: "cpu", fields: { model: "Test CPU", threads: "8" } },
      { kind: "dimm", fields: { model: "A=B", slot: "DIMM A" } },
      { kind: "dimm", fields: { size: "16 GB" } },
    ]);
  });

  it("deduplicates NVIDIA PCI devices without losing other graphics cards", () => {
    const devices = parseHardware("@@gpu\nbus=00000000:01:00.0\nmodel=NVIDIA\n@@pci\nbus=0000:01:00.0\nmodel=NVIDIA PCI\n@@pci\nbus=0000:02:00.0\nmodel=AMD");
    expect(devices.map((d) => d.fields.model)).toEqual(["NVIDIA", "AMD"]);
    expect(groupHardware(devices)).toEqual([{ kind: "gpu", items: devices }]);
  });

  it("does not treat missing bus addresses as a match", () => {
    const devices = parseHardware("@@gpu\nmodel=A\n@@pci\nmodel=B");
    expect(devices.map((d) => d.fields.model)).toEqual(["A", "B"]);
  });

  it("groups by device type in discovery order, keeping total memory separate from DIMMs", () => {
    const devices = parseHardware("@@memory\nusable=123\n@@dimm\nslot=A\n@@disk\ndevice=sda\n@@dimm\nslot=B\n@@disk\ndevice=sdb");
    expect(groupHardware(devices)).toEqual([
      { kind: "memory", items: [devices[0]] },
      { kind: "dimm", items: [devices[1], devices[3]] },
      { kind: "disk", items: [devices[2], devices[4]] },
    ]);
  });

  it("accepts empty and partial snapshots", () => {
    expect(parseHardware("")).toEqual([]);
    expect(parseHardware("@@memory\nbytes=8589934592\n@@board\n@@end")).toEqual([
      { kind: "memory", fields: { bytes: "8589934592" } },
    ]);
  });
});
