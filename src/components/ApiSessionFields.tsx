// Session editor fields of an API workbench session: where its collection is (Nexterm's data
// folder, a folder on disk, or the drafts collection) and the environment it opens with.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Plus } from "lucide-react";
import { backend } from "../services/backend";
import { apiBackend } from "../services/apiBackend";
import type { ApiConfig } from "../types/domain";
import type { ApiFolderKind, ApiManagedCollection } from "../types/api";
import { apiLocation } from "../utils/apiSession";

export const ApiSessionFields: React.FC<{
  cfg: ApiConfig;
  onCfg: (cfg: ApiConfig) => void;
  /** Suggested name for a new collection (the session's name). */
  label: string;
}> = ({ cfg, onCfg, label }) => {
  const { t } = useTranslation();
  const location = apiLocation(cfg);
  const [collections, setCollections] = useState<ApiManagedCollection[]>([]);
  const [folderKind, setFolderKind] = useState<ApiFolderKind | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void apiBackend.collections().then(setCollections).catch(() => setCollections([]));
  }, []);

  const folder = cfg.folder?.trim() ?? "";
  useEffect(() => {
    if (location !== "folder" || !folder) {
      setFolderKind(null);
      return;
    }
    let live = true;
    void apiBackend
      .folderKind(folder)
      .then((k) => live && setFolderKind(k))
      .catch(() => live && setFolderKind(null));
    return () => {
      live = false;
    };
  }, [location, folder]);

  const setLocation = (next: "drafts" | "managed" | "folder") => {
    setError("");
    if (next === "drafts") onCfg({ environment: cfg.environment });
    else if (next === "managed") onCfg({ environment: cfg.environment, collectionId: cfg.collectionId || collections[0]?.id || "" });
    else onCfg({ environment: cfg.environment, folder: cfg.folder ?? "" });
  };

  const createManaged = async () => {
    setCreating(true);
    setError("");
    try {
      const c = await apiBackend.createCollection(label.trim() || t("api.session.newCollectionName"));
      setCollections((list) => [...list, c].sort((a, b) => a.name.localeCompare(b.name)));
      onCfg({ ...cfg, folder: undefined, collectionId: c.id });
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  const browse = async () => {
    const dir = await backend.pickDirectory(t("api.session.pickFolder"), folder || undefined);
    if (dir) onCfg({ ...cfg, collectionId: undefined, folder: dir });
  };

  const createInFolder = async () => {
    if (!folder) return;
    setCreating(true);
    setError("");
    try {
      await apiBackend.createCollection(label.trim() || t("api.session.newCollectionName"), folder);
      setFolderKind("opencollection");
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="api-session-fields">
      <div className="field">
        <span>{t("api.session.location")}</span>
        <div className="seg-row" role="radiogroup">
          {(["managed", "folder", "drafts"] as const).map((l) => (
            <label key={l} className="radio-row">
              <input type="radio" checked={location === l} onChange={() => setLocation(l)} />
              <span>{t(`api.session.loc.${l}`)}</span>
            </label>
          ))}
        </div>
        <p className="adv-hint field-hint-inline">{t(`api.session.locHint.${location}`)}</p>
      </div>

      {location === "managed" && (
        <div className="form-grid-2">
          <label className="field">
            <span>{t("api.session.collection")}</span>
            <select className="text-input" value={cfg.collectionId ?? ""} onChange={(e) => onCfg({ ...cfg, folder: undefined, collectionId: e.target.value })} required>
              {!cfg.collectionId && <option value="">{t("api.session.chooseCollection")}</option>}
              {cfg.collectionId && !collections.some((c) => c.id === cfg.collectionId) && <option value={cfg.collectionId}>{cfg.collectionId}</option>}
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <div className="field field-actions">
            <span>&nbsp;</span>
            <button type="button" className="btn btn-sm" onClick={() => void createManaged()} disabled={creating}>
              <Plus size={13} /> {t("api.session.newCollection")}
            </button>
          </div>
        </div>
      )}

      {location === "folder" && (
        <>
          <div className="form-grid-3">
            <label className="field col-span-2">
              <span>{t("api.session.folder")}</span>
              <input
                type="text"
                className="text-input"
                spellCheck={false}
                placeholder="D:\\repo\\my-service\\api"
                value={cfg.folder ?? ""}
                onChange={(e) => onCfg({ ...cfg, collectionId: undefined, folder: e.target.value })}
                required
              />
            </label>
            <div className="field field-actions">
              <span>&nbsp;</span>
              <button type="button" className="btn btn-sm" onClick={() => void browse()}>
                <FolderOpen size={13} /> {t("api.session.browse")}
              </button>
            </div>
          </div>
          {folderKind && folderKind !== "opencollection" && (
            <div className="adv-hint api-folder-state">
              {t(`api.session.folderKind.${folderKind}`)}
              {(folderKind === "empty" || folderKind === "other") && (
                <button type="button" className="btn btn-sm" onClick={() => void createInFolder()} disabled={creating}>
                  {t("api.session.createHere")}
                </button>
              )}
            </div>
          )}
        </>
      )}

      <label className="field">
        <span>{t("api.session.environment")}</span>
        <input
          type="text"
          className="text-input"
          spellCheck={false}
          placeholder={t("api.session.environmentPlaceholder")}
          value={cfg.environment ?? ""}
          onChange={(e) => onCfg({ ...cfg, environment: e.target.value || undefined })}
        />
      </label>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
};
