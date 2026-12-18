// Session editor fields of an API workbench session: where this session keeps its requests.
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen } from "lucide-react";
import { backend } from "../services/backend";
import { apiBackend } from "../services/apiBackend";
import type { ApiConfig } from "../types/domain";
import type { ApiFolderKind } from "../types/api";

export const ApiSessionFields: React.FC<{
  cfg: ApiConfig;
  onCfg: (cfg: ApiConfig) => void;
  sessionId: string;
  label: string;
}> = ({ cfg, onCfg, sessionId, label }) => {
  const { t } = useTranslation();
  // An empty string keeps the folder input visible until the user picks a directory.
  const location = cfg.folder !== undefined ? "folder" : "managed";
  const [folderKind, setFolderKind] = useState<ApiFolderKind | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  const folder = cfg.folder?.trim() ?? "";
  useEffect(() => {
    setFolderKind(null);
    setError("");
    if (location !== "folder" || !folder) return;
    let live = true;
    void apiBackend
      .folderKind(folder)
      .then((k) => live && setFolderKind(k))
      .catch(() => live && setFolderKind(null));
    return () => {
      live = false;
    };
  }, [location, folder]);

  const setLocation = (next: "managed" | "folder") => {
    setError("");
    onCfg(next === "folder" ? { folder: "" } : {});
  };

  const browse = async () => {
    const dir = await backend.pickDirectory(t("api.session.pickFolder"), folder || undefined);
    if (dir) onCfg({ folder: dir });
  };

  const createInFolder = async () => {
    if (!folder) return;
    setCreating(true);
    setError("");
    try {
      await apiBackend.prepareFolder(sessionId, label.trim() || "API", folder, true);
      setFolderKind("opencollection");
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="api-session-fields">
      <section className="api-session-block api-location-block">
        <div className="api-session-block-heading">
          <span>{t("api.session.location")}</span>
          <p className="api-session-block-hint">{t(`api.session.locHint.${location}`)}</p>
        </div>
        <div className="api-location-options" role="radiogroup" aria-label={t("api.session.location")}>
          {(["managed", "folder"] as const).map((l) => (
            <label key={l} className={`api-location-option ${location === l ? "selected" : ""}`}>
              <input type="radio" checked={location === l} onChange={() => setLocation(l)} />
              <span className="api-location-copy">
                <strong>{t(`api.session.loc.${l}`)}</strong>
              </span>
            </label>
          ))}
        </div>
      </section>

      {location === "folder" && (
        <div className="api-session-subsection">
          <div className="api-folder-picker">
            <label className="field">
              <span>{t("api.session.folder")}</span>
              <input
                type="text"
                className="text-input"
                spellCheck={false}
                placeholder="D:\\repo\\my-service\\api"
                value={cfg.folder ?? ""}
                onChange={(e) => onCfg({ folder: e.target.value })}
                pattern=".*\S.*"
                required
              />
            </label>
            <button type="button" className="btn-secondary api-session-inline-action" onClick={() => void browse()}>
              <FolderOpen size={13} /> {t("api.session.browse")}
            </button>
          </div>
          {folderKind && folderKind !== "opencollection" && (
            <div className="adv-hint api-folder-state">
              {t(`api.session.folderKind.${folderKind}`)}
              {folderKind === "other" && (
                <button type="button" className="btn-secondary btn-sm" onClick={() => void createInFolder()} disabled={creating}>
                  {t("api.session.createHere")}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {error && <p className="form-error">{error}</p>}
    </div>
  );
};
