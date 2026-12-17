// Pieces the WebSocket and gRPC editors share besides the composer and the log: where an
// inherited auth comes from, the confirmation in protected environments, header lists and the
// settings rows that only take effect when they are numbers.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiBackend } from "../../services/apiBackend";
import { authKind, inheritedAuth, type AuthKind, type AuthLevel } from "../../utils/apiAuth";
import { getIn } from "../../utils/apiJson";
import { needsProtectedConfirm } from "../../utils/apiSession";
import { findNode, folderChain } from "../../utils/apiTree";
import { useApiPane } from "./context";

/** Where the request's inherited auth comes from (read while the Auth tab shows it). */
export function useInheritedAuth(active: boolean, auth: unknown, path: string): { from: string; kind: AuthKind } | null {
  const { t } = useTranslation();
  const pane = useApiPane();
  const kindNow = authKind(auth);
  const [inherited, setInherited] = useState<{ from: string; kind: AuthKind } | null>(null);
  useEffect(() => {
    if (!active || kindNow !== "inherit") return;
    let live = true;
    void (async () => {
      const rootFile = await apiBackend.read(pane.root, "opencollection.yml").catch(() => null);
      const levels: AuthLevel[] = [{ kind: "collection", path: "", name: "", auth: getIn(rootFile?.json, ["request", "auth"]) }];
      for (const f of folderChain(path)) {
        const file = await apiBackend.read(pane.root, `${f}/folder.yml`).catch(() => null);
        levels.push({ kind: "folder", path: f, name: findNode(pane.snapshot.tree, f)?.name ?? f, auth: getIn(file?.json, ["request", "auth"]), hasFile: Boolean(file) });
      }
      const r = inheritedAuth(levels);
      if (live) setInherited({ from: r.from?.kind === "folder" ? t("api.auth.fromFolder", { name: r.from.name }) : t("api.auth.fromCollection"), kind: authKind(r.auth) });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, kindNow, path, pane.diskVersion]);
  return inherited;
}

/**
 * Asks before opening a connection / call in a protected environment (messages may change data,
 * and nothing tells which ones do). Resolves to whether to go on.
 */
export function useProtectedConfirm(): (message: string, okLabel: string) => Promise<boolean> {
  const { t } = useTranslation();
  const pane = useApiPane();
  return async (message, okLabel) => {
    if (!needsProtectedConfirm("CONNECT", pane.environment, pane.settings.protectedEnvironments)) return true;
    const a = await pane.ask({ title: t("api.protected.title"), message, okLabel, danger: true });
    return a.ok;
  };
}

/** `name: value` lines (handshake headers, gRPC metadata). */
export const PairList: React.FC<{ pairs: [string, string][] | undefined; empty?: string }> = ({ pairs, empty }) => {
  const { t } = useTranslation();
  if (!pairs?.length) return <div className="api-muted api-msg-none">{empty ?? t("api.msg.none")}</div>;
  return (
    <div className="api-tl-headers">
      {pairs.map(([k, v], i) => (
        <div key={i} className="api-tl-header">
          <span className="api-tl-hname">{k}:</span> <span>{v}</span>
        </div>
      ))}
    </div>
  );
};

/** A number setting in milliseconds (`0` and empty are the same). */
export const MsSetting: React.FC<{ label: string; hint?: string; value: unknown; readOnly?: boolean; onChange: (ms: number) => void }> = ({ label, hint, value, readOnly, onChange }) => (
  <div className="api-form-row">
    <span className="api-form-label">{label}</span>
    <div className="api-form-control">
      <input
        className="text-input api-num"
        type="number"
        min={0}
        step={100}
        disabled={readOnly}
        value={typeof value === "number" ? value : 0}
        onChange={(e) => onChange(Math.max(0, Math.round(Number(e.target.value) || 0)))}
      />
      {hint && <span className="api-form-hint">{hint}</span>}
    </div>
  </div>
);

/** Comma-separated tags of the request (`info.tags`), written when the field loses focus. */
export const TagsSetting: React.FC<{ tags: string[]; readOnly?: boolean; onChange: (tags: string[]) => void }> = ({ tags, readOnly, onChange }) => {
  const { t } = useTranslation();
  return (
    <div className="api-form-row">
      <span className="api-form-label">{t("api.settings.tags")}</span>
      <div className="api-form-control">
        <input
          className="text-input"
          disabled={readOnly}
          placeholder="smoke, users"
          title={t("apiUx.settings.commaList")}
          key={`tags:${tags.join(",")}`}
          defaultValue={tags.join(", ")}
          onBlur={(e) => onChange(e.target.value.split(",").map((s) => s.trim()).filter(Boolean))}
        />
      </div>
    </div>
  );
};
