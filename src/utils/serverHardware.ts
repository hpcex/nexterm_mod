export interface HardwareDevice {
  kind: string;
  fields: Record<string, string>;
}

/** Sections can repeat (DIMMs, GPUs and disks). Keep values containing "=" intact. */
export function parseHardware(text: string): HardwareDevice[] {
  const devices: HardwareDevice[] = [];
  let current: HardwareDevice | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      const kind = line.slice(2).trim();
      current = ["cpu", "memory", "dimm", "board", "gpu", "pci", "disk"].includes(kind)
        ? { kind, fields: {} }
        : null;
      if (current) devices.push(current);
      continue;
    }
    const separator = line.indexOf("=");
    if (!current || separator < 1) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    if (value && !/^(unknown|not specified|none|default string|to be filled by o\.e\.m\.|n\/a|\[n\/a\])$/i.test(value)) {
      current.fields[key] = value;
    }
  }
  const busId = (value = "") => value.toLowerCase().replace(/^0{4}([0-9a-f]{4}:)/, "$1");
  const gpuBuses = new Set(devices.filter((d) => d.kind === "gpu" && d.fields.bus).map((d) => busId(d.fields.bus)));
  return devices.filter((d) =>
    Object.keys(d.fields).length > 0 && !(d.kind === "pci" && gpuBuses.has(busId(d.fields.bus))),
  );
}

/** Both NVIDIA and PCI display records belong to the same numbered list. */
export function groupHardware(devices: HardwareDevice[]) {
  const groups = new Map<string, HardwareDevice[]>();
  for (const device of devices) {
    const kind = device.kind === "pci" ? "gpu" : device.kind;
    const items = groups.get(kind);
    if (items) items.push(device);
    else groups.set(kind, [device]);
  }
  return [...groups].map(([kind, items]) => ({ kind, items }));
}
