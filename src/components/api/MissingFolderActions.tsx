// The session's collection folder does not exist (the session was synced from another
// computer, or the folder moved): choose another folder (saved into the session), or create a new
// collection where the session points.
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, FolderPlus, Loader2 } from "lucide-react";
import { apiBackend } from "../../services/apiBackend";
import { backend } from "../../services/backend";
import type { SessionConfig } from "../../types/domain";

export interface MissingFolderActionsProps {
  session: SessionConfig;
  /** The session is saved: a new folder can be written into it. */
  canSave: boolean;
  onSaveSession: (patch: Partial<SessionConfig>) => Promise<boolean>;
  onReconnect: () => void;
  toast: (m: string) => void;
}

export const MissingFolderActions: React.FC<MissingFolderActionsProps> = ({ session, canSave, onSaveSession, onReconnect, toast }) => {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const folder = session.api?.folder?.trim() ?? "";

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast(String(e));
    } finally {
      setBusy(false);
    }
  };

  const choose = () =>
    run(async () => {
      const dir = await backend.pickDirectory(t("api.more.missing.pick"));
      if (!dir) return;
      const kind = await apiBackend.folderKind(dir);
      if (kind === "bru") throw new Error(t("api.open.bru_format"));
      if (kind === "other") throw new Error(t("api.more.missing.notCollection", { folder: dir }));
      // An empty or new folder gets a collection.
      if (kind !== "opencollection") await apiBackend.createCollection(session.label.trim() || "API", dir);
      // The session now points there; saving it reopens the pane (`ApiPane` watches the folder).
      if (!(await onSaveSession({ api: { ...(session.api ?? {}), folder: dir, collectionId: undefined } }))) throw new Error(t("api.more.missing.notSaved"));
    });

  const create = () =>
    run(async () => {
      await apiBackend.createCollection(session.label.trim() || "API", folder);
      toast(t("api.more.missing.created", { folder }));
      onReconnect();
    });

  return (
    <div className="api-missing-actions">
      {canSave && (
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void choose()}>
          <FolderOpen size={12} /> {t("api.more.missing.choose")}
        </button>
      )}
      {folder && (
        <button type="button" className="btn-ghost btn-sm" disabled={busy} title={folder} onClick={() => void create()}>
          <FolderPlus size={12} /> {t("api.more.missing.create")}
        </button>
      )}
      {busy && <Loader2 size={12} className="spin" />}
    </div>
  );
};
