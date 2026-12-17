// The pane's temporary forwards ("open in browser through the route"): a local port per remote
// address, listed in a toolbar popover with open / copy / save as a port forwarding rule of the
// route's SSH session / stop.
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, ExternalLink, Globe, Save, Square } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";

export interface ApiForward {
  id: string;
  /** `host:port` */
  target: string;
  localPort: number;
  /** The page first opened through it (keeps its scheme and path). */
  localUrl?: string;
}

export const ForwardsMenu: React.FC<{
  forwards: ApiForward[];
  onChanged: () => void;
  toast: (m: string) => void;
  /** "Save as port forwarding rule" of the route's SSH session. */
  onSaveRule?: (f: ApiForward) => void;
  /** Why the route has no SSH session to save the rule to. */
  saveRuleBlocked?: string;
}> = ({ forwards, onChanged, toast, onSaveRule, saveRuleBlocked }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState<{ top: number; left: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(null);
    window.addEventListener("mousedown", down);
    return () => window.removeEventListener("mousedown", down);
  }, [open]);

  if (!forwards.length) return null;
  const local = (f: ApiForward) => `127.0.0.1:${f.localPort}`;
  return (
    <div ref={box} className="api-forwards">
      <button
        type="button"
        className={`btn-ghost btn-xs ${open ? "active" : ""}`}
        title={t("api.forward.title")}
        onClick={(e) => {
          // Fixed, so the toolbar's overflow does not clip it; kept inside the window.
          const r = e.currentTarget.getBoundingClientRect();
          // Stopped elsewhere meanwhile (an SSH pane's port forward panel): list them again.
          if (!open) onChanged();
          setOpen((o) => (o ? null : { top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 436)) }));
        }}
      >
        <Globe size={13} /> <span className="api-count">{forwards.length}</span>
      </button>
      {open && (
        <div className="api-forwards-pop" style={open}>
          <div className="api-forwards-head">{t("api.forward.title")}</div>
          {forwards.map((f) => (
            <div key={f.id} className="api-forwards-row">
              <span className="api-forwards-target api-break" title={f.target}>
                {f.target}
              </span>
              <span className="api-muted">→ {local(f)}</span>
              <span className="api-spacer" />
              <button type="button" className="btn-ghost btn-xs" title={t("api.forward.open")} onClick={() => void backend.openExternal(f.localUrl ?? `${/:(443|8443)$/.test(f.target) ? "https" : "http"}://${local(f)}/`)}>
                <ExternalLink size={12} />
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                title={t("api.forward.copy")}
                onClick={() => void backend.writeClipboard(local(f)).then(() => toast(t("api.forward.copied")))}
              >
                <Copy size={12} />
              </button>
              {onSaveRule && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  title={saveRuleBlocked ? `${t("apiLinks.forward.saveRule")}\n${saveRuleBlocked}` : t("apiLinks.forward.saveRule")}
                  disabled={Boolean(saveRuleBlocked)}
                  onClick={() => onSaveRule(f)}
                >
                  <Save size={12} />
                </button>
              )}
              <button
                type="button"
                className="btn-ghost btn-xs"
                title={t("api.forward.stop")}
                onClick={() =>
                  void apiBackend
                    .forwardStop(f.id)
                    .catch((e) => toast(String(e)))
                    .finally(onChanged)
                }
              >
                <Square size={11} />
              </button>
            </div>
          ))}
          <div className="api-muted api-forwards-note">{t("api.forward.note")}</div>
        </div>
      )}
    </div>
  );
};
