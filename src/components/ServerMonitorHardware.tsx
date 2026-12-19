import React, { useMemo } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { backend } from "../services/backend";
import { formatBytes } from "../utils/serverStats";
import { groupHardware, parseHardware, type HardwareDevice } from "../utils/serverHardware";
import { useHostText } from "./ServerMonitorExtras";

const HardwareFields: React.FC<{ device: HardwareDevice }> = ({ device }) => {
  const { t } = useTranslation();
  return (
    <div className="mon-kv mon-hardware-fields">
      {Object.entries(device.fields).map(([key, value]) => (
        <React.Fragment key={key}>
          <span>{t(`monitor.hardware.${key}`)}</span>
          <span className="mono">{["bytes", "usable"].includes(key) ? formatBytes(Number(value)) : value}</span>
        </React.Fragment>
      ))}
    </div>
  );
};

const HardwareGroup: React.FC<{ kind: string; items: HardwareDevice[] }> = ({ kind, items }) => {
  const { t } = useTranslation();
  const label = t(`monitor.hardware.${kind}`);
  if (items.length === 1) {
    return (
      <section className="mon-section-card">
        <h4 className="section-heading">{label}</h4>
        <HardwareFields device={items[0]} />
      </section>
    );
  }
  return (
    <section className="mon-section-card mon-hardware-group">
      {items.map((device, index) => {
        const { slot, device: name, model, bus, bytes, size, vram } = device.fields;
        const identity = slot || name || model || bus;
        const capacity = bytes ? formatBytes(Number(bytes)) : size || vram;
        return (
          <details key={`${bus || identity || ""}:${index}`}>
            <summary>
              <ChevronRight size={12} />
              <span>{label} #{index + 1}</span>
              <span className="mon-hardware-id" title={identity}>{identity}</span>
              {capacity && <span className="mono">{capacity}</span>}
            </summary>
            <HardwareFields device={device} />
          </details>
        );
      })}
    </section>
  );
};

export const HardwareView: React.FC<{ paneId: string; actions: HTMLElement | null }> = ({ paneId, actions }) => {
  const { t } = useTranslation();
  // Inventory loads on entry or explicit refresh, independently of the live sampling rate.
  const { text, error, loading, refresh } = useHostText(() => backend.serverStatsHardware(paneId), paneId, 0);
  const groups = useMemo(() => groupHardware(parseHardware(text ?? "")), [text]);
  return (
    <div className="mon-subview">
      {actions && createPortal(
        <button
          type="button"
          className="icon-btn-xs"
          title={t("monitor.refresh")}
          aria-label={t("monitor.refresh")}
          onClick={() => void refresh(false)}
          disabled={loading}
        >
          <RefreshCw size={13} className={loading ? "spin" : ""} />
        </button>,
        actions
      )}
      {error && <p className="adv-hint">{error}</p>}
      {text === null && !error && <div className="side-panel-empty">{t("monitor.loading")}</div>}
      {text !== null && (
        <div className="mon-scroll">
          {!groups.length && <div className="side-panel-empty">{t("monitor.hardware.empty")}</div>}
          {groups.map(({ kind, items }) => <HardwareGroup key={kind} kind={kind} items={items} />)}
          {!groups.some((g) => g.kind === "dimm") && (
            <p className="mon-note">{t("monitor.hardware.memoryAccess")}</p>
          )}
        </div>
      )}
    </div>
  );
};
