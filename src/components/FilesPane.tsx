import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronDown, ChevronRight, Copy, FolderTree, KeyRound, Loader2, Route, RotateCw, SquareTerminal, X } from "lucide-react";
import { backend } from "../services/backend";
import type { SftpSettings, TerminalLeafNode } from "../types/domain";
import { filesConfigOf, filesHostKey, filesTargetSummary, isSshFiles } from "../utils/filesSession";
import { connReason, tidyConnError } from "../utils/dbConnError";
import { FileExplorer } from "./FileExplorer";
import type { PaneExtras, ReconnectCredentials } from "./TerminalPane";
import type { ConfirmAnswer, ConfirmRequest } from "./ConfirmDialog";
import type { PreviewRequest } from "./FilePreview";
import { AiControlBanner } from "./AiControlBanner";
import "../styles/db.css";
import { viaRouteText } from "../utils/apiRoute";
import type { ViaRoute } from "../types/domain";

/** What a file pane needs from the app besides the usual pane extras. */
export interface FilesPaneHost {
  settings: SftpSettings;
  onSettings: (patch: Partial<SftpSettings>) => void;
  ask: (req: ConfirmRequest) => Promise<ConfirmAnswer>;
  onPreview: (req: PreviewRequest) => void;
  /** SFTP / SCP sessions: open an SSH terminal tab with the same login. */
  onOpenTerminal: (leaf: TerminalLeafNode) => void;
}

interface FilesPaneProps {
  leaf: TerminalLeafNode;
  visible: boolean;
  isActive: boolean;
  extras: PaneExtras;
  host: FilesPaneHost;
  onActivate: (paneId: string) => void;
  onReconnectPane: (paneId: string, creds?: ReconnectCredentials) => void;
}

/**
 * A file manager session (SFTP / SCP / FTP / FTPS / WebDAV / S3): the SSH file browser as the
 * pane's whole content. The backend keeps the connection (`src-tauri/src/files/`); the browser
 * reaches it through the same `sftp_*` commands and transfer queue as the side panel.
 */
export const FilesPane: React.FC<FilesPaneProps> = ({ leaf, visible, isActive, extras, host, onActivate, onReconnectPane }) => {
  const { t } = useTranslation();
  const paneId = leaf.paneId;
  const session = leaf.session;
  const cfg = filesConfigOf(session);
  const ssh = isSshFiles(cfg);
  const [start, setStart] = useState<string | null>(null);
  /** The saved SSH session gone through, as the backend reached it. */
  const [route, setRoute] = useState<ViaRoute | undefined>(undefined);
  const [authOpen, setAuthOpen] = useState(false);
  const [userInput, setUserInput] = useState(session.username);
  const [passwordInput, setPasswordInput] = useState("");
  const [remember, setRemember] = useState(true);
  const title = useMemo(() => filesTargetSummary(session), [session]);
  const aiControl = extras.aiControls[paneId];

  // ---- connect (again on every reconnect)
  useEffect(() => {
    if (authOpen) return;
    let alive = true;
    void backend
      .filesConnect(paneId, session)
      .then((info) => {
        if (!alive) return;
        setStart(info.start || cfg.path || "");
        setRoute(info.route);
      })
      // The pane shows failures from `terminal-state`; a superseded attempt is not one.
      .catch((e) => alive && console.warn("files connect failed", e));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, leaf.reconnectCount, authOpen]);

  // Closing the tab drops the connection.
  useEffect(() => () => backend.filesDisconnect(paneId), [paneId]);

  // No saved secret and the login was refused: ask for it (once per attempt). Key logins and
  // S3 keys are fixed in the session settings instead.
  const askedFor = useRef(-1);
  useEffect(() => {
    if (leaf.status !== "error" || askedFor.current === leaf.reconnectCount) return;
    if (session.password || session.credentialId || session.authType === "privatekey" || cfg.backend === "s3") return;
    if (connReason(leaf.statusMessage ?? "") !== "auth") return;
    askedFor.current = leaf.reconnectCount;
    setUserInput(session.username);
    setAuthOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaf.status, leaf.reconnectCount]);

  const failed = leaf.status === "disconnected" || leaf.status === "error";
  const ready = start !== null && leaf.status === "connected";
  const canLogin = cfg.backend !== "s3";

  const hostKey = useMemo(() => filesHostKey(session), [session]);

  const submitAuth = (e: React.FormEvent) => {
    e.preventDefault();
    setAuthOpen(false);
    const password = passwordInput;
    setPasswordInput("");
    onReconnectPane(paneId, { username: userInput.trim(), password, remember });
  };

  const openLogin = () => {
    setUserInput(session.username);
    setAuthOpen(true);
  };

  return (
    <div
      className={`db-pane files-pane ${aiControl?.mode === "active" ? "pane-ai-held" : ""}`}
      tabIndex={-1}
      onMouseDown={() => onActivate(paneId)}
      data-active={isActive || undefined}
      style={{ display: visible ? "flex" : "none" }}
    >
      {aiControl && <AiControlBanner control={aiControl} onControl={(mode) => extras.onAiControl(leaf, mode)} />}
      <div className="db-pane-body files-pane-body">
        {start !== null ? (
          <FileExplorer
            paneId={paneId}
            title={title}
            connected={ready}
            hostKey={hostKey}
            start={start}
            settings={host.settings}
            onSettings={host.onSettings}
            ask={host.ask}
            onToast={extras.onToast}
            onPreview={host.onPreview}
            reloadKey={leaf.reconnectCount}
            dualPane={ssh}
            toolbarExtra={
              (ssh && ready) || route ? (
                <>
                  {route && (
                    <span className="via-route-chip" title={t("via.route", { route: viaRouteText(t, route) })}>
                      <Route size={13} /> <span>{t("via.route", { route: viaRouteText(t, route) })}</span>
                    </span>
                  )}
                  {ssh && ready && (
                    <button type="button" className="fx-cmd fx-labeled" title={t("files.openTerminal")} onClick={() => host.onOpenTerminal(leaf)}>
                      <SquareTerminal size={15} /> <span>{t("files.openTerminalShort")}</span>
                    </button>
                  )}
                </>
              ) : undefined
            }
          />
        ) : (
          <div className="db-connecting">
            {!failed ? (
              <div className="db-conn-wait">
                <FolderTree size={30} />
                <span>
                  <Loader2 size={13} className="spin" /> {t("files.connecting", { target: title })}
                </span>
              </div>
            ) : !authOpen ? (
              <FilesConnectError
                name={session.label || title}
                target={title}
                message={leaf.statusMessage ?? ""}
                ended={leaf.status === "disconnected"}
                onReconnect={() => onReconnectPane(paneId)}
                onLogin={canLogin ? openLogin : undefined}
              />
            ) : null}
          </div>
        )}
      </div>

      {authOpen && (
        <div className="pane-auth-overlay" onMouseDown={(e) => e.stopPropagation()}>
          <form className="pane-auth-card" onSubmit={submitAuth}>
            <div className="pane-auth-header">
              <KeyRound size={16} />
              <span>
                {t("files.authTitle")} — {title}
              </span>
            </div>
            <input type="text" className="text-input" autoFocus={!userInput.trim()} placeholder={t("db.user")} value={userInput} onChange={(e) => setUserInput(e.target.value)} />
            <input
              type="password"
              className="text-input"
              autoFocus={Boolean(userInput.trim())}
              placeholder={t("db.password")}
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
            />
            <div className="pane-auth-footer">
              <label className="checkbox-row">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                <span>{t("pane.rememberPwd")}</span>
              </label>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setAuthOpen(false)}>
                {t("db.cancel")}
              </button>
              <button type="submit" className="btn-primary btn-sm">
                {t("pane.connectNow")}
              </button>
            </div>
          </form>
        </div>
      )}

      {failed && !authOpen && start !== null && (
        <div className="db-conn-strip" title={leaf.statusMessage ? tidyConnError(leaf.statusMessage) : undefined}>
          <AlertTriangle size={14} />
          <span className="db-conn-strip-text">
            {leaf.status === "error" ? t("pane.connFailed") : t("pane.sessionEnded")}
            {leaf.statusMessage ? ` · ${t(`db.connErr.${connReason(leaf.statusMessage)}`)}` : ""}
          </span>
          <div className="banner-actions">
            {canLogin && (
              <button type="button" className="btn-ghost btn-xs" onClick={openLogin}>
                {t("desktop.enterCredentials")}
              </button>
            )}
            <button type="button" className="btn-primary btn-xs" onClick={() => onReconnectPane(paneId)}>
              <RotateCw size={12} /> {t("pane.reconnect")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

/** Why the connection failed, with the server's text behind a toggle (like the database pane's card). */
const FilesConnectError: React.FC<{
  name: string;
  target: string;
  message: string;
  ended: boolean;
  onReconnect: () => void;
  onLogin?: () => void;
}> = ({ name, target, message, ended, onReconnect, onLogin }) => {
  const { t } = useTranslation();
  const [details, setDetails] = useState(false);
  const text = tidyConnError(message);
  const raw = connReason(message);
  // "database" / "replicaSet" do not apply to file servers.
  const reason = ended && !message ? "ended" : raw === "database" || raw === "replicaSet" ? "other" : raw;
  return (
    <div className="db-conn-card" role="alert">
      <div className="db-conn-card-head">
        <span className="db-conn-card-logo">
          <FolderTree size={30} />
          <span className="db-conn-card-x">
            <X size={10} strokeWidth={3} />
          </span>
        </span>
        <div className="db-conn-card-titles">
          <strong>{t("db.connErr.title", { name })}</strong>
          <span className="db-conn-card-target">{target}</span>
        </div>
      </div>
      <div className="db-conn-card-reason">
        <AlertTriangle size={15} />
        <div>
          <strong>{t(`db.connErr.${reason}`)}</strong>
          <p>{t(`files.connErr.${reason}`, { target, defaultValue: t(`db.connErr.hint.${reason}`, { target }) })}</p>
        </div>
      </div>
      {text && (
        <div className="db-conn-card-details">
          <button type="button" className="db-conn-card-toggle" onClick={() => setDetails((v) => !v)}>
            {details ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {t("db.connErr.details")}
          </button>
          {details && (
            <div className="db-conn-card-raw">
              <pre>{text}</pre>
              <button type="button" className="btn-ghost btn-xs" title={t("db.connErr.copy")} onClick={() => void backend.writeClipboard(text)}>
                <Copy size={12} />
              </button>
            </div>
          )}
        </div>
      )}
      <div className="db-conn-card-actions">
        {onLogin && (
          <button type="button" className="btn-ghost btn-sm" onClick={onLogin}>
            <KeyRound size={13} /> {t("desktop.enterCredentials")}
          </button>
        )}
        <button type="button" className="btn-primary btn-sm" onClick={onReconnect} autoFocus>
          <RotateCw size={13} /> {t("pane.reconnect")}
        </button>
      </div>
    </div>
  );
};
