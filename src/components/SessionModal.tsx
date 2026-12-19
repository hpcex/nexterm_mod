import React, { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, FolderOpen, X } from "lucide-react";
import { backend, isTauriRuntime } from "../services/backend";
import { apiBackend } from "../services/apiBackend";
import { SessionAdvanced, advancedToSession, initialAdvanced } from "./SessionAdvanced";
import { ProtocolBadge } from "./ProtocolBadge";
import { GroupInput } from "./GroupInput";
import { IconPickerButton } from "./IconPicker";
import { AdbSessionFields } from "./AdbSessionFields";
import { DbProxyFields, DbSessionFields } from "./DbSessionFields";
import { FilesCharsetField, FilesSessionFields } from "./FilesSessionFields";
import { ApiSessionFields } from "./ApiSessionFields";
import { DEFAULT_FILES, FILES_DEFAULT_PORTS, filesBackendLabel, filesDefaultPort, filesTargetSummary, isSshFiles } from "../utils/filesSession";
import { SESSION_CATEGORIES, categoryOf, currentKindKey, kindKey, kindsOf, type SessionCategory, type SessionKind } from "../utils/sessionKinds";
import { DbEngineIcon } from "./DbEngineIcon";
import { FilesBackendIcon } from "./ProtocolBadge";
import { DB_ENGINE_LABELS, DEFAULT_DB, dbDefaultPort, dbFallbackLabel } from "../utils/dbSession";
import { useCloseGuard } from "./useCloseGuard";
import { PasswordInput } from "./PasswordInput";
import { CredentialManager } from "./CredentialManager";
import { CredentialPicker } from "./CredentialPicker";
import { NodePicker } from "./NodePicker";
import { ViaSessionPicker } from "./ViaSessionPicker";
import { takesVia } from "../utils/viaSession";
import { nodeAdbVia, protocolUsesNode } from "../utils/nodes";
import { useCredentials } from "../services/credentials";
import { resolveLogin } from "../utils/credentials";
import { formatEnvText, parseEnvText } from "../utils/sessionEnv";
import { apiFolderOwner } from "../utils/apiSession";
import {
  ApiConfig,
  DEFAULT_DESKTOP,
  type AdbConfig,
  type DbConfig,
  type ProxyConfig,
  hasDataType,
  isDesktopProtocol,
  type AuthType,
  type DesktopConfig,
  type FilesConfig,
  type DataType,
  type JumpHostConfig,
  type ProtocolType,
  type SerialConfig,
  type SessionConfig,
} from "../types/domain";

const BAUD_RATES = [
  300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800,
  921600, 1000000, 1500000, 2000000, 3000000,
];

const REMOTE: ProtocolType[] = ["ssh", "tcp", "telnet", "rdp", "vnc"];
/** Default port per network protocol: switching protocol replaces a port left at another's default. */
const DEFAULT_PORTS: Partial<Record<ProtocolType, number>> = { ssh: 22, telnet: 23, rdp: 3389, vnc: 5900, adb: 5555 };
const LOCAL: ProtocolType[] = ["powershell", "cmd", "wsl", "gitbash", "custom"];
/** Shells that shell integration loads into, so `env` reaches them. */
const ENV_PROTOCOLS: ProtocolType[] = ["ssh", "wsl", "gitbash"];

interface SessionModalProps {
  initial?: SessionConfig | null;
  /** `initial` only prefills the form of a new session (e.g. from a quick connect address). */
  isNew?: boolean;
  /** Saved sessions (where OneKeys are offered, in the credential manager). */
  sessions?: SessionConfig[];
  /** Groups of the saved sessions, offered while typing a group. */
  groups?: string[];
  /** Group of a new session (created from a group's menu). */
  defaultGroup?: string;
  onClose: () => void;
  onSave: (session: SessionConfig, connectNow: boolean) => void;
  /** Connect without saving; offered only for a new session. */
  onConnect?: (session: SessionConfig) => void;
  /**
   * Settings of an open tab (tab / pane menu): same form, but the protocol is fixed and the
   * footer offers "apply to this tab" and "save to profile" instead of save / connect.
   */
  pane?: PaneMode;
}

export interface PaneMode {
  /** The tab's title, shown in the header. */
  title: string;
  /** The tab has a saved profile (same id). */
  isSaved: boolean;
  /** Offer to store the password the tab logged in with (quick tab, password login). */
  canRememberPassword: boolean;
  onApply: (session: SessionConfig, saveProfile: boolean, rememberPassword: boolean) => Promise<void>;
}

function makeUuid(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const SessionModal: React.FC<SessionModalProps> = ({
  initial,
  isNew = false,
  groups = [],
  defaultGroup,
  sessions = [],
  onClose,
  onSave,
  onConnect,
  pane,
}) => {
  const { t } = useTranslation();
  const [newId] = useState(makeUuid);
  const [label, setLabel] = useState(initial?.label ?? "");
  const [icon, setIcon] = useState<string | undefined>(initial?.icon);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const labelInputId = useId();
  const formId = useId();
  const [group, setGroup] = useState(
    initial?.group ?? defaultGroup ?? t("sessionModal.defaultGroup")
  );
  const [protocol, setProtocol] = useState<ProtocolType>(
    initial?.protocol ?? "ssh"
  );
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState<number>(initial?.port || 22);
  const [username, setUsername] = useState(initial?.username ?? "");
  const [authType, setAuthType] = useState<AuthType>(
    initial?.authType ?? "password"
  );
  const [password, setPassword] = useState(initial?.password ?? "");
  const [privateKeyPath, setPrivateKeyPath] = useState(
    initial?.privateKeyPath ?? ""
  );
  const [passphrase, setPassphrase] = useState(initial?.passphrase ?? "");
  const [term, setTerm] = useState(initial?.term ?? "xterm-256color");
  const [keepAliveSecs, setKeepAliveSecs] = useState<number>(
    initial?.keepAliveSecs ?? 60
  );
  const [startupCommand, setStartupCommand] = useState(
    initial?.startupCommand ?? ""
  );
  const [sftpCommand, setSftpCommand] = useState(initial?.sftpCommand ?? "");
  const [envText, setEnvText] = useState(() => formatEnvText(initial?.env));
  const parsedEnv = parseEnvText(envText);
  const [workingDir, setWorkingDir] = useState(initial?.workingDir ?? "");
  const [shellCommand, setShellCommand] = useState(initial?.shellCommand ?? "");

  const [serialCfg, setSerialCfg] = useState<SerialConfig>({
    baudRate: initial?.serial?.baudRate ?? 115200,
    dataBits: initial?.serial?.dataBits ?? 8,
    parity: initial?.serial?.parity ?? "none",
    stopBits: initial?.serial?.stopBits ?? 1,
    flowControl: initial?.serial?.flowControl ?? "none",
    localEcho: initial?.serial?.localEcho ?? false,
  });
  const [dataType, setDataType] = useState<DataType>(initial?.dataType === "binary" ? "binary" : "text");
  const [autoLog, setAutoLog] = useState<boolean>(initial?.autoLog ?? false);
  const [antiIdleSecs, setAntiIdleSecs] = useState<number>(initial?.antiIdleSecs ?? 0);
  const [antiIdleString, setAntiIdleString] = useState(initial?.antiIdleString ?? "");
  const [advanced, setAdvanced] = useState(() => initialAdvanced(initial));
  const [desktop, setDesktopCfg] = useState<DesktopConfig>({ ...DEFAULT_DESKTOP, ...(initial?.desktop ?? {}) });
  const setDesktop = (patch: Partial<DesktopConfig>) => setDesktopCfg((d) => ({ ...d, ...patch }));
  const isDesktop = isDesktopProtocol(protocol);
  const [adbCfg, setAdbCfg] = useState<AdbConfig>({ serial: "", connect: "usb", view: "shell", ...(initial?.adb ?? {}) });
  const setAdb = (patch: Partial<AdbConfig>) => setAdbCfg((c) => ({ ...c, ...patch }));
  const [dbCfg, setDbCfg] = useState<DbConfig>({ ...DEFAULT_DB, ...(initial?.db ?? {}) });
  const setDb = (patch: Partial<DbConfig>) => setDbCfg((c) => ({ ...c, ...patch }));
  const isDb = protocol === "database";
  const [filesCfg, setFilesCfg] = useState<FilesConfig>({ ...DEFAULT_FILES, ...(initial?.files ?? {}) });
  const setFiles = (patch: Partial<FilesConfig>) => setFilesCfg((c) => ({ ...c, ...patch }));
  const isFiles = protocol === "files";
  const [apiCfg, setApiCfg] = useState<ApiConfig>(() => (!isNew && initial?.api?.folder ? { folder: initial.api.folder } : {}));
  const isApi = protocol === "api";
  const sessionId = isApi && isNew ? newId : initial?.id ?? newId;
  /** SFTP / SCP: an SSH login (private keys, SSH credentials). */
  const sshLike = protocol === "ssh" || (isFiles && isSshFiles(filesCfg));
  // Databases and file sessions: SOCKS / HTTP proxy (no ProxyCommand), set in their own fields.
  const [dbProxy, setDbProxy] = useState<ProxyConfig>(
    (initial?.protocol === "database" || initial?.protocol === "files") && initial.proxy ? initial.proxy : { kind: "none", host: "", port: 1080 }
  );
  const [serialPorts, setSerialPorts] = useState<string[]>([]);
  const [node, setNode] = useState<string | null>(initial?.node ?? null);
  // A saved SSH session to go through: replaces the node, jump host and proxy.
  const [via, setVia] = useState(initial?.via ?? "");
  const viaOn = takesVia(protocol, protocol === "database" ? dbCfg.engine : undefined) && via ? via : "";

  useEffect(() => {
    if (protocol !== "serial") return;
    // Through a node: the ports of the node's machine.
    if (node) void backend.nodeSerialPorts(node).then(setSerialPorts);
    else void backend.listSerialPorts().then(setSerialPorts);
  }, [protocol, node]);

  const [jumpEnabled, setJumpEnabled] = useState(
    Boolean(initial?.jumpHost?.enabled)
  );
  const [jumpHost, setJumpHost] = useState(initial?.jumpHost?.host ?? "");
  const [jumpPort, setJumpPort] = useState<number>(
    initial?.jumpHost?.port ?? 22
  );
  const [jumpUser, setJumpUser] = useState(
    initial?.jumpHost?.username ?? ""
  );
  const [jumpAuth, setJumpAuth] = useState<AuthType>(
    initial?.jumpHost?.authType ?? "password"
  );
  const [jumpPassword, setJumpPassword] = useState(
    initial?.jumpHost?.password ?? ""
  );
  const [jumpKeyPath, setJumpKeyPath] = useState(
    initial?.jumpHost?.privateKeyPath ?? ""
  );

  // Saved credentials, instead of a login stored in the session.
  const { list: credentials, loaded: credentialsLoaded } = useCredentials();
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [credentialId, setCredentialId] = useState(initial?.credentialId ?? "");
  const [jumpCredentialId, setJumpCredentialId] = useState(initial?.jumpHost?.credentialId ?? "");
  const login = resolveLogin(sshLike ? "ssh" : protocol, credentialId, { username, authType }, credentials);
  const jumpLogin = resolveLogin("ssh", jumpCredentialId, { username: jumpUser, authType: jumpAuth }, credentials);
  const picker = (forJump: boolean) => (
    <CredentialPicker
      protocol={forJump || sshLike ? "ssh" : protocol}
      list={credentials}
      loaded={credentialsLoaded}
      value={forJump ? jumpCredentialId : credentialId}
      onChange={forJump ? setJumpCredentialId : setCredentialId}
      onManage={() => setCredentialsOpen(true)}
    />
  );

  const sshLogin = (
    <>
            {picker(false)}
            <div className="form-grid-2">
              <label className="field">
                <span>{t("sessionModal.username")}</span>
                <input
                  type="text"
                  className="text-input"
                  value={login.username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={login.usernameLocked}
                  required
                />
              </label>
              <label className="field">
                <span>{t("sessionModal.authType")}</span>
                <select className="text-input" value={login.authType} disabled={Boolean(login.credentialId)} onChange={(e) => setAuthType(e.target.value as AuthType)}>
                  <option value="password">{t("sessionModal.authPwd")}</option>
                  <option value="privatekey">{t("sessionModal.authKey")}</option>
                </select>
              </label>
            </div>
            {login.credentialId ? null : authType === "password" ? (
              <label className="field">
                <span>{t("sessionModal.pwdLabel")}</span>
                <PasswordInput value={password} onChange={setPassword} />
              </label>
            ) : (
              <div className="form-grid-2">
                <label className="field">
                  <span>{t("sessionModal.keyFile")}</span>
                  <div className="input-with-btn">
                    <input
                      type="text"
                      className="text-input"
                      placeholder="~/.ssh/id_ed25519"
                      value={privateKeyPath}
                      onChange={(e) => setPrivateKeyPath(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void pickKeyFile(false)}
                      title={t("sessionModal.selectKeyTitle")}
                    >
                      <FolderOpen size={14} />
                    </button>
                  </div>
                </label>
                <label className="field">
                  <span>{t("sessionModal.passphrase")}</span>
                  <PasswordInput value={passphrase} onChange={setPassphrase} />
                </label>
              </div>
            )}
          </>
  );

  const pickKeyFile = async (forJump: boolean) => {
    const picked = await backend.pickFile(t("sessionModal.selectKeyTitle"));
    if (picked) {
      if (forJump) setJumpKeyPath(picked);
      else setPrivateKeyPath(picked);
    }
  };

  /** Going through a saved SSH session clears the other routes (they are exclusive). */
  const pickVia = (id: string) => {
    setVia(id);
    if (!id) return;
    setNode(null);
    setJumpEnabled(false);
    setDbProxy((p) => ({ ...p, kind: "none" }));
  };

  const fallbackLabel = (): string =>
    protocol === "ssh"
      ? login.username
        ? `${login.username}@${host}`
        : host
      : protocol === "serial"
      ? `${host} (${serialCfg.baudRate})`
      : protocol === "tcp" || protocol === "telnet"
      ? `${protocol === "tcp" ? "TCP" : "Telnet"} ${host}:${port}`
      : protocol === "adb"
      ? adbCfg.connect === "wlan"
        ? `ADB ${host}`
        : `ADB ${adbCfg.serial || "auto"}`
      : isFiles
      ? filesTargetSummary({ host, port, username: login.username, files: filesCfg })
      : isDb
      ? dbFallbackLabel({ host, port, username: login.username, db: dbCfg })
      : isApi
      ? "API"
      : isDesktop
      ? `${protocol.toUpperCase()} ${host}${port && port !== DEFAULT_PORTS[protocol] ? `:${port}` : ""}`
      : protocol.toUpperCase();

  const buildResult = (): SessionConfig => {
    const jumpCfg: JumpHostConfig | null =
      (protocol === "ssh" || isDesktop || isFiles || (isDb && dbCfg.engine !== "sqlite")) && !viaOn && jumpEnabled && jumpHost.trim()
        ? {
            enabled: true,
            host: jumpHost.trim(),
            port: Number(jumpPort) || 22,
            username: jumpLogin.username.trim(),
            authType: jumpLogin.authType,
            password: jumpLogin.credentialId ? undefined : jumpPassword || undefined,
            privateKeyPath: jumpLogin.credentialId ? undefined : jumpKeyPath.trim() || undefined,
            passphrase: jumpLogin.credentialId ? undefined : initial?.jumpHost?.passphrase ?? undefined,
            credentialId: jumpLogin.credentialId,
          }
        : null;

    return {
      id: sessionId,
      label: label.trim() || fallbackLabel(),
      group: group.trim(),
      icon,
      notes: notes.trim() ? notes.trimEnd() : undefined,
      protocol,
      host: host.trim(),
      port: protocol === "serial" || isApi || (protocol === "adb" && adbCfg.connect !== "wlan") || (isDb && dbCfg.engine === "sqlite") ? 0 : protocol === "adb" ? Number(port) || 5555 : isDb ? Number(port) || dbDefaultPort(dbCfg.engine, dbCfg.variant) : isFiles ? Number(port) || filesDefaultPort(filesCfg) : Number(port) || DEFAULT_PORTS[protocol] || 0,
      username: login.username.trim(),
      authType: sshLike ? login.authType : isFiles ? "password" : "none",
      // A credential replaces the session's own secrets.
      password: login.credentialId ? undefined : password || (initial?.password === "" ? "" : undefined),
      privateKeyPath: login.credentialId ? undefined : privateKeyPath.trim() || undefined,
      passphrase: login.credentialId ? undefined : passphrase || undefined,
      credentialId: login.credentialId,
      jumpHost: jumpCfg,
      term: term.trim() || "xterm-256color",
      keepAliveSecs: Number(keepAliveSecs) || 0,
      startupCommand: startupCommand.trim() || undefined,
      sftpCommand: (protocol === "ssh" || (isFiles && filesCfg.backend === "sftp")) && sftpCommand.trim() ? sftpCommand.trim() : undefined,
      env: ENV_PROTOCOLS.includes(protocol) && parsedEnv.vars.length ? parsedEnv.vars : undefined,
      workingDir: workingDir.trim() || undefined,
      shellCommand: shellCommand.trim() || undefined,
      serial: protocol === "serial" ? serialCfg : null,
      dataType: hasDataType(protocol) && dataType === "binary" ? "binary" : undefined,
      autoLog,
      antiIdleSecs: Number(antiIdleSecs) > 0 ? Number(antiIdleSecs) : undefined,
      antiIdleString: Number(antiIdleSecs) > 0 && antiIdleString ? antiIdleString : undefined,
      ...advancedToSession(advanced, protocol),
      desktop: isDesktop ? { ...desktop, domain: protocol === "rdp" ? desktop.domain.trim() : "" } : null,
      adb: protocol === "adb" ? { ...adbCfg, serial: adbCfg.connect === "wlan" ? "" : adbCfg.serial } : null,
      // Only SSH / Telnet / TCP go through a node; other sessions keep no `node` field.
      node: protocolUsesNode(protocol, protocol === "database" ? dbCfg.engine : undefined) && node && !viaOn ? node : undefined,
      via: viaOn || undefined,
      db: isDb ? dbCfg : null,
      files: isFiles ? { ...filesCfg, path: filesCfg.path.trim(), basePath: filesCfg.basePath.trim(), region: filesCfg.region.trim(), bucket: filesCfg.bucket.trim() } : null,
      ...(isFiles
        ? {
            privateKeyPath: sshLike && !login.credentialId && login.authType === "privatekey" ? privateKeyPath.trim() || undefined : undefined,
            passphrase: sshLike && !login.credentialId && login.authType === "privatekey" ? passphrase || undefined : undefined,
            proxy: !viaOn && dbProxy.kind !== "none" && dbProxy.kind !== "command" && dbProxy.host.trim() ? { ...dbProxy, command: null } : null,
            tunnels: [],
            x11: null,
            skipHostKeyCheck: false,
            onekeys: undefined,
            env: undefined,
            startupCommand: undefined,
            charset: filesCfg.backend === "ftp" || filesCfg.backend === "ftps" ? advanced.charset : "",
          }
        : {}),
      api: isApi ? (apiCfg.folder?.trim() ? { folder: apiCfg.folder.trim() } : {}) : null,
      ...(isApi
        ? {
            host: "",
            username: "",
            password: undefined,
            privateKeyPath: undefined,
            passphrase: undefined,
            credentialId: undefined,
            proxy: null,
            tunnels: [],
            x11: null,
            env: undefined,
            startupCommand: undefined,
            antiIdleSecs: undefined,
            antiIdleString: undefined,
            autoLog: false,
            onekeys: undefined,
          }
        : {}),
      ...(isDb
        ? {
            host: dbCfg.engine === "sqlite" ? "" : host.trim(),
            proxy: !viaOn && dbCfg.engine !== "sqlite" && dbProxy.kind !== "none" && dbProxy.kind !== "command" && dbProxy.host.trim() ? { ...dbProxy, command: null } : null,
            tunnels: [],
            x11: null,
          }
        : {}),
    };
  };

  // Unsaved edits: the form as it would be saved, against how it opened.
  const currentJson = JSON.stringify(buildResult());
  const initialJson = useRef(currentJson);
  const [rememberPassword, setRememberPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { requestClose, prompt } = useCloseGuard(currentJson !== initialJson.current || rememberPassword, () => {
    if (!saving) onClose();
  }, !credentialsOpen);

  const submit = async (mode?: string) => {
    if (saving) return;
    const result = buildResult();
    setError("");
    try {
      if (isApi) {
        const folder = result.api?.folder;
        if (folder) {
          const owner = apiFolderOwner(sessions, result.id, folder);
          if (owner) {
            setError(t("api.session.folderInUse", { name: owner.label }));
            return;
          }
          if (isTauriRuntime() && (isNew || folder !== initial?.api?.folder)) {
            setSaving(true);
            await apiBackend.prepareFolder(result.id, result.label, folder);
          }
        } else if (mode === "only" || (pane && !pane.isSaved && mode === "apply")) {
          result.api = { drafts: true, pane: initial?.api?.pane };
        }
      }
      if (pane) {
        setSaving(true);
        await pane.onApply(result, mode === "save", rememberPassword);
        onClose();
      } else if (mode === "only" && onConnect) onConnect(result);
      else onSave(result, mode === "1");
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
    }
  };

  // Options most sessions never touch stay folded, unless this session uses them.
  const [moreOpen, setMoreOpen] = useState(
    () =>
      Boolean(initial?.jumpHost?.enabled || initial?.startupCommand || initial?.sftpCommand || initial?.env?.length || initial?.autoLog || initial?.antiIdleSecs) ||
      (initial?.term ?? "xterm-256color") !== "xterm-256color"
  );

  const isRemote = REMOTE.includes(protocol);
  const isLocal = LOCAL.includes(protocol);

  /** Ports some kind uses by default: switching kind replaces a port left at one of these. */
  const portIsDefault = () =>
    !port ||
    Object.values(DEFAULT_PORTS).includes(port) ||
    FILES_DEFAULT_PORTS.includes(port) ||
    (isDb && port === dbDefaultPort(dbCfg.engine, dbCfg.variant));

  const pickKind = (k: SessionKind) => {
    const keepPort = !portIsDefault();
    setProtocol(k.protocol);
    if (k.protocol === "database") {
      if (k.engine !== dbCfg.engine || !isDb) {
        if (k.engine !== dbCfg.engine) setDbCfg((c) => ({ ...c, engine: k.engine, variant: "", options: null }));
        if (!keepPort || !isDb) setPort(dbDefaultPort(k.engine, k.engine === dbCfg.engine ? dbCfg.variant : ""));
      }
      return;
    }
    if (k.protocol === "files") {
      const next = { ...filesCfg, backend: k.backend };
      setFilesCfg(next);
      if (!keepPort || !isFiles) setPort(filesDefaultPort(next));
      return;
    }
    const fallback = DEFAULT_PORTS[k.protocol];
    if (fallback && !keepPort) setPort(fallback);
  };

  const [category, setCategory] = useState<SessionCategory>(() => categoryOf(initial?.protocol ?? "ssh"));
  const selectedKey = currentKindKey(protocol, dbCfg.engine, filesCfg.backend);
  const pickCategory = (c: SessionCategory) => {
    setCategory(c);
    // The first kind of the category, unless the session already is one of them.
    if (categoryOf(protocol) !== c) pickKind(kindsOf(c)[0]);
  };
  const kindLabel = (k: SessionKind) =>
    k.protocol === "database" ? DB_ENGINE_LABELS[k.engine] : k.protocol === "files" ? filesBackendLabel(k.backend) : t(`sessionForm.proto.${k.protocol}`);
  const kindIcon = (k: SessionKind) =>
    k.protocol === "database" ? (
      <span className="proto-badge proto-database">
        <DbEngineIcon db={{ engine: k.engine, variant: "" }} size={16} />
      </span>
    ) : k.protocol === "files" ? (
      <FilesBackendIcon backend={k.backend} size={16} />
    ) : (
      <ProtocolBadge protocol={k.protocol} size={16} />
    );

  // The API editor scrolls its fields independently of the actions. Form ownership
  // keeps native validation and the clicked submitter working outside the scroll area.
  const footer = (
    <div className="modal-footer">
      <button type="button" className="btn-ghost" onClick={requestClose} disabled={saving}>
        {t("sessionModal.cancel")}
      </button>
      {pane ? (
        <>
          <button type="submit" form={formId} className="btn-secondary" data-connect="apply" disabled={saving}>
            {t("sessionForm.applyToTab")}
          </button>
          <button type="submit" form={formId} className="btn-primary" data-connect="save" disabled={saving}>
            {t(pane.isSaved ? "sessionForm.updateProfile" : "sessionForm.saveProfile")}
          </button>
        </>
      ) : (
        <>
          {onConnect && (!initial || isNew) && (
            <button type="submit" form={formId} className="btn-secondary" data-connect="only" disabled={saving}>
              {t(isApi && apiCfg.folder === undefined ? "api.session.quick" : "sessionModal.connectOnly")}
            </button>
          )}
          <button type="submit" form={formId} className="btn-secondary" disabled={saving}>
            {t("sessionModal.saveOnly")}
          </button>
          <button type="submit" form={formId} className="btn-primary" data-connect="1" disabled={saving}>
            {t("sessionModal.saveAndConnect")}
          </button>
        </>
      )}
    </div>
  );

  return (
    <>
    <div className="modal-backdrop" onMouseDown={saving ? undefined : requestClose}>
      <div className={`modal-panel modal-lg session-form ${isApi ? "api-session-modal" : ""}`} role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            {pane
              ? `${t("sessionForm.paneSettings")} · ${pane.title}`
              : initial && !isNew
              ? t("sessionModal.editTitle")
              : t("sessionModal.newTitle")}
          </h3>
          <button type="button" className="icon-btn" onClick={requestClose} title={t("sessionModal.cancel")} disabled={saving}>
            <X size={16} />
          </button>
        </div>
        {prompt}

        <form
          id={formId}
          className="modal-body"
          onSubmit={(e) => {
            e.preventDefault();
            const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLElement | null;
            void submit(submitter?.dataset.connect);
          }}
        >
          <div className="proto-categories seg-tabs" role="tablist" aria-label={t("sessionModal.protocol")}>
            {SESSION_CATEGORIES.map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={category === c}
                // An open tab keeps its protocol: a terminal can't turn into a desktop pane.
                disabled={Boolean(pane) && categoryOf(protocol) !== c}
                title={pane && categoryOf(protocol) !== c ? t("sessionForm.protocolFixed") : undefined}
                className={category === c ? "active" : ""}
                onClick={() => pickCategory(c)}
              >
                {t(`sessionForm.category.${c}`)}
              </button>
            ))}
          </div>
          {!isApi && (
            <div className="proto-picker" role="radiogroup" aria-label={t(`sessionForm.category.${category}`)}>
              {kindsOf(category).map((k) => {
                const key = kindKey(k);
                // An open tab keeps its protocol; a database or file tab may still switch engine / protocol.
                const fixed = Boolean(pane) && k.protocol !== protocol;
                return (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={selectedKey === key}
                    disabled={fixed}
                    title={fixed ? t("sessionForm.protocolFixed") : undefined}
                    className={`proto-tile ${selectedKey === key ? "active" : ""}`}
                    onClick={() => pickKind(k)}
                  >
                    {kindIcon(k)}
                    <span>{kindLabel(k)}</span>
                  </button>
                );
              })}
            </div>
          )}

          <section className={`form-section ${isApi ? "api-session-connection" : ""}`}>
            <h4>{t("sessionForm.connection")}</h4>
            {takesVia(protocol, isDb ? dbCfg.engine : undefined) ? (
              <div className="form-grid-2">
                <NodePicker protocol={protocol} dbEngine={isDb ? dbCfg.engine : undefined} value={node} onChange={setNode} disabledReason={viaOn ? t("via.nodeOff") : undefined} />
                <ViaSessionPicker sessions={sessions} value={via} onChange={pickVia} />
              </div>
            ) : (
              <NodePicker protocol={protocol} dbEngine={isDb ? dbCfg.engine : undefined} value={node} onChange={setNode} />
            )}
            {isFiles && (
              <FilesSessionFields
                cfg={filesCfg}
                onCfg={setFiles}
                host={host}
                port={port}
                onHost={setHost}
                onPort={setPort}
                onUsername={setUsername}
                login={sshLike ? sshLogin : (
                  <>
                    {picker(false)}
                    <div className="form-grid-2">
                      <label className="field">
                        <span>{filesCfg.backend === "s3" ? t("files.form.accessKey") : t("sessionModal.username")}</span>
                        <input
                          type="text"
                          className="text-input"
                          value={login.username}
                          disabled={login.usernameLocked}
                          placeholder={filesCfg.backend === "ftp" || filesCfg.backend === "ftps" ? "anonymous" : ""}
                          onChange={(e) => setUsername(e.target.value)}
                          required={filesCfg.backend === "s3"}
                        />
                      </label>
                      {!login.credentialId && (
                        <label className="field">
                          <span>{filesCfg.backend === "s3" ? t("files.form.secretKey") : t("sessionModal.pwdLabel")}</span>
                          <PasswordInput value={password} onChange={setPassword} />
                        </label>
                      )}
                    </div>
                  </>
                )}
              />
            )}
            {isRemote && (
              <div className="form-grid-3">
                <label className="field col-span-2">
                  <span>{t("sessionModal.host")}</span>
                  <input
                    type="text"
                    className="text-input"
                    placeholder={t("sessionModal.hostPlaceholder")}
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    autoFocus={!initial}
                    required
                  />
                </label>
                <label className="field">
                  <span>{t("sessionModal.port")}</span>
                  <input
                    type="number"
                    className="text-input"
                    value={port}
                    min={1}
                    max={65535}
                    onChange={(e) => setPort(Number(e.target.value))}
                    required
                  />
                </label>
              </div>
            )}

            {isApi && <ApiSessionFields sessionId={sessionId} cfg={apiCfg} onCfg={(cfg) => { setError(""); setApiCfg(cfg); }} label={label} />}

            {isDb && (
              <DbSessionFields
                cfg={dbCfg}
                onCfg={setDb}
                host={host}
                port={port}
                onHost={setHost}
                onPort={setPort}
                onUrl={(p) => {
                  setHost(p.host);
                  setPort(p.port);
                  if (p.username) setUsername(p.username);
                  if (p.password !== undefined) setPassword(p.password);
                  setDbCfg(p.db);
                }}
                login={
                  dbCfg.engine === "sqlite" ? null : (
                    <>
                      {picker(false)}
                      <div className="form-grid-2">
                        <label className="field">
                          <span>{t("sessionModal.username")}</span>
                          <input
                            type="text"
                            className="text-input"
                            value={login.username}
                            disabled={login.usernameLocked}
                            placeholder={dbCfg.engine === "postgres" ? "postgres" : dbCfg.engine === "mysql" ? "root" : dbCfg.engine === "sqlserver" ? "sa" : ""}
                            onChange={(e) => setUsername(e.target.value)}
                          />
                        </label>
                        {!login.credentialId && (
                          <label className="field">
                            <span>{t("sessionModal.pwdLabel")}</span>
                            <PasswordInput value={password} onChange={setPassword} />
                          </label>
                        )}
                      </div>
                    </>
                  )
                }
              />
            )}

            {protocol === "adb" && (
              <AdbSessionFields cfg={adbCfg} onCfg={setAdb} host={host} port={port} onHost={setHost} onPort={setPort} via={nodeAdbVia(node)} />
            )}

            {protocol === "serial" && (
              <div className="form-grid-2">
                <label className="field">
                  <span>{t("sessionModal.serialPort")}</span>
                  <input
                    type="text"
                    className="text-input"
                    list="serial-port-list"
                    placeholder="COM3"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    required
                  />
                  <datalist id="serial-port-list">
                    {serialPorts.map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                </label>
                <label className="field">
                  <span>{t("sessionModal.baudRate")}</span>
                  <input
                    type="number"
                    className="text-input"
                    list="baud-rate-list"
                    min={50}
                    value={serialCfg.baudRate}
                    onChange={(e) => setSerialCfg({ ...serialCfg, baudRate: Number(e.target.value) || 115200 })}
                    required
                  />
                  <datalist id="baud-rate-list">
                    {BAUD_RATES.map((b) => (
                      <option key={b} value={b} />
                    ))}
                  </datalist>
                </label>
              </div>
            )}

            {hasDataType(protocol) && (
              <div className="form-grid-2">
                <label className="field" title={t("sessionModal.dataTypeTip")}>
                  <span>{t("sessionModal.dataType")}</span>
                  <select className="text-input" value={dataType} onChange={(e) => setDataType(e.target.value as DataType)}>
                    <option value="text">{t("sessionModal.dataTypeText")}</option>
                    <option value="binary">{t("sessionModal.dataTypeBinary")}</option>
                  </select>
                </label>
                {dataType === "binary" && <p className="adv-hint field-hint-inline">{t("sessionModal.dataTypeTip")}</p>}
              </div>
            )}

            {protocol === "ssh" && sshLogin}

            {protocol === "telnet" && (
              <>
                {picker(false)}
                <div className="form-grid-2">
                  <label className="field">
                    <span>{t("sessionModal.username")}</span>
                    <input
                      type="text"
                      className="text-input"
                      value={login.username}
                      disabled={login.usernameLocked}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  {!login.credentialId && (
                    <label className="field">
                      <span>{t("sessionModal.telnetPwdLabel")}</span>
                      <PasswordInput value={password} onChange={setPassword} />
                    </label>
                  )}
                </div>
                <p className="adv-hint">{t("sessionModal.telnetLoginTip")}</p>
              </>
            )}

            {isDesktop && (
              <>
                {picker(false)}
                <div className={protocol === "rdp" && !login.credentialId ? "form-grid-3" : "form-grid-2"}>
                  <label className="field" title={protocol === "vnc" ? t("desktop.vncUserTip") : undefined}>
                    <span>{protocol === "vnc" ? t("desktop.vncUser") : t("sessionModal.username")}</span>
                    <input
                      type="text"
                      className="text-input"
                      value={login.username}
                      disabled={login.usernameLocked}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  {protocol === "rdp" && (
                    <label className="field">
                      <span>{t("desktop.domain")}</span>
                      <input
                        type="text"
                        className="text-input"
                        placeholder={t("desktop.domainPlaceholder")}
                        value={desktop.domain}
                        onChange={(e) => setDesktop({ domain: e.target.value })}
                      />
                    </label>
                  )}
                  {!login.credentialId && (
                    <label className="field">
                      <span>{t("sessionModal.pwdLabel")}</span>
                      <PasswordInput value={password} onChange={setPassword} />
                    </label>
                  )}
                </div>
                <div className="form-grid-3">
                  <label className="field">
                    <span>{t("desktop.resolution")}</span>
                    <select
                      className="text-input"
                      value={desktop.resize}
                      onChange={(e) => setDesktop({ resize: e.target.value as DesktopConfig["resize"] })}
                    >
                      <option value="fit-window">{t("desktop.fitWindow")}</option>
                      <option value="fixed">{t("desktop.fixedSize")}</option>
                    </select>
                  </label>
                  {desktop.resize === "fixed" ? (
                    <label className="field">
                      <span>{t("desktop.size")}</span>
                      <div className="input-with-btn">
                        <input
                          type="number"
                          className="text-input"
                          min={200}
                          max={8192}
                          value={desktop.width}
                          onChange={(e) => setDesktop({ width: Number(e.target.value) || DEFAULT_DESKTOP.width })}
                        />
                        <input
                          type="number"
                          className="text-input"
                          min={200}
                          max={8192}
                          value={desktop.height}
                          onChange={(e) => setDesktop({ height: Number(e.target.value) || DEFAULT_DESKTOP.height })}
                        />
                      </div>
                    </label>
                  ) : (
                    <span />
                  )}
                  <label className="field">
                    <span>{t("desktop.scaleMode")}</span>
                    <select
                      className="text-input"
                      value={desktop.scale}
                      onChange={(e) => setDesktop({ scale: e.target.value as DesktopConfig["scale"] })}
                    >
                      <option value="fit">{t("desktop.scale.fit")}</option>
                      <option value="actual">{t("desktop.scale.actual")}</option>
                      <option value="stretch">{t("desktop.scale.stretch")}</option>
                    </select>
                  </label>
                </div>
                <div className="form-grid-3">
                  {protocol === "rdp" && (
                    <label className="field">
                      <span>{t("desktop.colorDepth")}</span>
                      <select
                        className="text-input"
                        value={desktop.colorDepth}
                        onChange={(e) => setDesktop({ colorDepth: Number(e.target.value) as DesktopConfig["colorDepth"] })}
                      >
                        <option value={32}>{t("desktop.depth32")}</option>
                        <option value={16}>{t("desktop.depth16")}</option>
                      </select>
                    </label>
                  )}
                  {protocol === "rdp" && (
                    <label className="field">
                      <span>{t("desktop.audio")}</span>
                      <select
                        className="text-input"
                        value={desktop.audio === "local" ? "local" : "off"}
                        onChange={(e) => setDesktop({ audio: e.target.value as DesktopConfig["audio"] })}
                      >
                        <option value="local">{t("desktop.audioLocal")}</option>
                        <option value="off">{t("desktop.audioOff")}</option>
                      </select>
                    </label>
                  )}
                  <label className="field" title={t("desktop.windowsKeysTip")}>
                    <span>{t("desktop.windowsKeys")}</span>
                    <select
                      className="text-input"
                      value={desktop.windowsKeys}
                      disabled={protocol === "vnc" && desktop.viewOnly}
                      onChange={(e) => setDesktop({ windowsKeys: e.target.value as DesktopConfig["windowsKeys"] })}
                    >
                      <option value="remote">{t("desktop.windowsKeysRemote")}</option>
                      <option value="fullscreen">{t("desktop.windowsKeysFullscreen")}</option>
                      <option value="local">{t("desktop.windowsKeysLocal")}</option>
                    </select>
                  </label>
                  {protocol !== "rdp" && (
                    <>
                      <span />
                      <span />
                    </>
                  )}
                </div>
                <div className="desktop-checks">
                  {protocol === "rdp" && (
                    <label className="checkbox-row" title={t("desktop.nlaTip")}>
                      <input type="checkbox" checked={desktop.nla} onChange={(e) => setDesktop({ nla: e.target.checked })} />
                      <span>{t("desktop.nla")}</span>
                    </label>
                  )}
                  <label className="checkbox-row" title={protocol === "vnc" ? t("desktop.vncClipboardTip") : undefined}>
                    <input type="checkbox" checked={desktop.clipboard} onChange={(e) => setDesktop({ clipboard: e.target.checked })} />
                    <span>{t("desktop.clipboard")}</span>
                  </label>
                  {protocol === "rdp" && (
                    <label className="checkbox-row" title={t("desktop.clipboardFilesTip")}>
                      <input
                        type="checkbox"
                        checked={desktop.clipboard && desktop.clipboardFiles}
                        disabled={!desktop.clipboard}
                        onChange={(e) => setDesktop({ clipboardFiles: e.target.checked })}
                      />
                      <span>{t("desktop.clipboardFiles")}</span>
                    </label>
                  )}
                  {protocol === "vnc" && (
                    <label className="checkbox-row">
                      <input type="checkbox" checked={desktop.viewOnly} onChange={(e) => setDesktop({ viewOnly: e.target.checked })} />
                      <span>{t("desktop.viewOnly")}</span>
                    </label>
                  )}
                </div>
              </>
            )}

            {protocol === "custom" && (
              <label className="field">
                <span>{t("sessionModal.customCmd")}</span>
                <input
                  type="text"
                  className="text-input"
                  placeholder={node ? t("sessionModal.customCmdNodeHint") : "C:\\Program Files\\Git\\bin\\bash.exe --login -i"}
                  value={shellCommand}
                  onChange={(e) => setShellCommand(e.target.value)}
                  required={!node}
                />
              </label>
            )}

            {isLocal && (
              <label className="field">
                <span>{t("sessionModal.workingDir")}</span>
                <input
                  type="text"
                  className="text-input"
                  placeholder={t("sessionModal.workingDirPlaceholder")}
                  value={workingDir}
                  onChange={(e) => setWorkingDir(e.target.value)}
                />
              </label>
            )}
          </section>

          <section className={`form-section ${isApi ? "api-session-meta" : ""}`}>
            <h4>{t("sessionForm.nameAndGroup")}</h4>
            <div className="form-grid-2">
              <label className="field" htmlFor={labelInputId}>
                <span>{t("sessionForm.label")}</span>
                <div className="field-with-icon">
                  <IconPickerButton
                    value={icon}
                    onChange={setIcon}
                    fallback={<ProtocolBadge protocol={protocol} db={isDb ? dbCfg : undefined} files={isFiles ? filesCfg : undefined} size={15} />}
                  />
                  <input
                    id={labelInputId}
                    type="text"
                    className="text-input"
                    placeholder={fallbackLabel() || t("sessionModal.labelPlaceholder")}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </div>
              </label>
              <label className="field">
                <span>{t("sessionForm.group")}</span>
                <GroupInput
                  value={group}
                  onChange={setGroup}
                  groups={groups}
                  placeholder={t("sessionModal.groupPlaceholder")}
                />
              </label>
            </div>
            <label className="field">
              <span>{t("sessionForm.notes")}</span>
              <textarea
                className="text-input"
                rows={3}
                placeholder={t(isApi ? "api.session.notes" : "sessionForm.notesPlaceholder")}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
          </section>

          {!isApi && (
          <section className={`form-section form-more ${moreOpen ? "open" : ""}`}>
            <button type="button" className="form-more-toggle" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
              <ChevronRight size={14} />
              <span>{t("sessionForm.more")}</span>
              {!moreOpen && (
                <em>{t(protocol === "ssh" ? "sessionForm.moreHintSsh" : isDesktop ? "desktop.moreHint" : isDb ? "db.form.moreHint" : isFiles ? "files.form.moreHint" : "sessionForm.moreHint")}</em>
              )}
            </button>

            {moreOpen && (
              <div className="form-more-body">
                {protocol === "serial" && (
                  <div className="form-grid-4">
                    <label className="field">
                      <span>{t("sessionModal.dataBits")}</span>
                      <select
                        className="text-input"
                        value={serialCfg.dataBits}
                        onChange={(e) => setSerialCfg({ ...serialCfg, dataBits: Number(e.target.value) })}
                      >
                        {[8, 7, 6, 5].map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>{t("sessionModal.parity")}</span>
                      <select
                        className="text-input"
                        value={serialCfg.parity}
                        onChange={(e) => setSerialCfg({ ...serialCfg, parity: e.target.value as SerialConfig["parity"] })}
                      >
                        <option value="none">{t("sessionModal.parityNone")}</option>
                        <option value="odd">{t("sessionModal.parityOdd")}</option>
                        <option value="even">{t("sessionModal.parityEven")}</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>{t("sessionModal.stopBits")}</span>
                      <select
                        className="text-input"
                        value={serialCfg.stopBits}
                        onChange={(e) => setSerialCfg({ ...serialCfg, stopBits: Number(e.target.value) })}
                      >
                        <option value={1}>1</option>
                        <option value={2}>2</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>{t("sessionModal.flowControl")}</span>
                      <select
                        className="text-input"
                        value={serialCfg.flowControl}
                        onChange={(e) =>
                          setSerialCfg({ ...serialCfg, flowControl: e.target.value as SerialConfig["flowControl"] })
                        }
                      >
                        <option value="none">{t("sessionModal.flowNone")}</option>
                        <option value="software">XON/XOFF</option>
                        <option value="hardware">RTS/CTS</option>
                      </select>
                    </label>
                    <label className="checkbox-row" title={t("sessionModal.localEchoTip")}>
                      <input
                        type="checkbox"
                        checked={serialCfg.localEcho === true}
                        onChange={(e) => setSerialCfg({ ...serialCfg, localEcho: e.target.checked })}
                      />
                      <span>{t("sessionModal.localEcho")}</span>
                    </label>
                  </div>
                )}

                {viaOn && <p className="adv-hint">{t("via.othersOff")}</p>}
                {((isDb && dbCfg.engine !== "sqlite") || isFiles) && !viaOn && <DbProxyFields proxy={dbProxy} onChange={setDbProxy} />}
                {isFiles && (filesCfg.backend === "ftp" || filesCfg.backend === "ftps") && (
                  <div className="form-grid-2">
                    <FilesCharsetField value={advanced.charset} onChange={(charset) => setAdvanced({ ...advanced, charset })} />
                  </div>
                )}
                {isFiles && filesCfg.backend === "sftp" && (
                  <label className="field">
                    <span>{t("sessionModal.sftpCmd")}</span>
                    <input
                      type="text"
                      className="text-input"
                      spellCheck={false}
                      placeholder="sudo /usr/lib/openssh/sftp-server"
                      value={sftpCommand}
                      onChange={(e) => setSftpCommand(e.target.value)}
                    />
                    <p className="adv-hint field-hint-inline">{t("sessionModal.sftpCmdTip")}</p>
                  </label>
                )}

                {(protocol === "ssh" || isDesktop || isFiles || (isDb && dbCfg.engine !== "sqlite")) && !viaOn && (
                  <div className="JumpBox">
                    <label className="checkbox-row">
                      <input type="checkbox" checked={jumpEnabled} onChange={(e) => setJumpEnabled(e.target.checked)} />
                      <strong>{t("sessionModal.jumpToggle")}</strong>
                    </label>
                    {jumpEnabled && (
                      <div className="jump-fields">
                        <div className="form-grid-3">
                          <label className="field col-span-2">
                            <span>{t("sessionModal.jumpHost")}</span>
                            <input
                              type="text"
                              className="text-input"
                              placeholder="bastion.example.com"
                              value={jumpHost}
                              onChange={(e) => setJumpHost(e.target.value)}
                            />
                          </label>
                          <label className="field">
                            <span>{t("sessionModal.jumpPort")}</span>
                            <input type="number" className="text-input" value={jumpPort} onChange={(e) => setJumpPort(Number(e.target.value))} />
                          </label>
                        </div>
                        {picker(true)}
                        <div className="form-grid-2">
                          <label className="field">
                            <span>{t("sessionModal.jumpUser")}</span>
                            <input type="text" className="text-input" value={jumpLogin.username} disabled={jumpLogin.usernameLocked} onChange={(e) => setJumpUser(e.target.value)} />
                          </label>
                          <label className="field">
                            <span>{t("sessionModal.jumpAuth")}</span>
                            <select className="text-input" value={jumpLogin.authType} disabled={Boolean(jumpLogin.credentialId)} onChange={(e) => setJumpAuth(e.target.value as AuthType)}>
                              <option value="password">{t("sessionModal.authPwd")}</option>
                              <option value="privatekey">{t("sessionModal.authKey")}</option>
                            </select>
                          </label>
                        </div>
                        {jumpLogin.credentialId ? null : jumpAuth === "password" ? (
                          <label className="field">
                            <span>{t("sessionModal.jumpPwd")}</span>
                            <PasswordInput value={jumpPassword} onChange={setJumpPassword} />
                          </label>
                        ) : (
                          <label className="field">
                            <span>{t("sessionModal.jumpKey")}</span>
                            <div className="input-with-btn">
                              <input type="text" className="text-input" value={jumpKeyPath} onChange={(e) => setJumpKeyPath(e.target.value)} />
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => void pickKeyFile(true)}
                                title={t("sessionModal.selectKeyTitle")}
                              >
                                <FolderOpen size={14} />
                              </button>
                            </div>
                          </label>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {!isDesktop && !isDb && !isFiles && (
                <>
                <div className={protocol === "ssh" ? "form-grid-3" : "form-grid-2"}>
                  <label className="field">
                    <span>{t("sessionModal.termType")}</span>
                    <input type="text" className="text-input" value={term} onChange={(e) => setTerm(e.target.value)} />
                  </label>
                  {protocol === "ssh" && (
                    <label className="field">
                      <span>{t("sessionModal.keepAlive")}</span>
                      <input
                        type="number"
                        className="text-input"
                        value={keepAliveSecs}
                        min={0}
                        onChange={(e) => setKeepAliveSecs(Number(e.target.value))}
                      />
                    </label>
                  )}
                  <label className="field">
                    <span>{t("sessionModal.startupCmd")}</span>
                    <input
                      type="text"
                      className="text-input"
                      placeholder={t("sessionModal.startupPlaceholder")}
                      value={startupCommand}
                      onChange={(e) => setStartupCommand(e.target.value)}
                    />
                  </label>
                  {protocol === "ssh" && (
                    <label className="field">
                      <span>{t("sessionModal.sftpCmd")}</span>
                      <input
                        type="text"
                        className="text-input"
                        spellCheck={false}
                        placeholder="sudo /usr/lib/openssh/sftp-server"
                        value={sftpCommand}
                        onChange={(e) => setSftpCommand(e.target.value)}
                      />
                      <p className="adv-hint field-hint-inline">{t("sessionModal.sftpCmdTip")}</p>
                    </label>
                  )}
                </div>

                {ENV_PROTOCOLS.includes(protocol) && (
                  <label className="field">
                    <span>{t("sessionModal.envVars")}</span>
                    <textarea
                      className="text-input"
                      rows={3}
                      spellCheck={false}
                      placeholder={"APP_ENV=prod\nJAVA_OPTS=-Xmx1g"}
                      value={envText}
                      onChange={(e) => setEnvText(e.target.value)}
                    />
                    <p className="adv-hint field-hint-inline">
                      {parsedEnv.invalid.length
                        ? t("sessionModal.envInvalid", { lines: parsedEnv.invalid.join(", ") })
                        : t("sessionModal.envTip")}
                    </p>
                  </label>
                )}

                <div className="form-grid-2">
                  <label className="field">
                    <span>{t("sessionModal.antiIdle")}</span>
                    <input
                      type="number"
                      className="text-input"
                      value={antiIdleSecs}
                      min={0}
                      onChange={(e) => setAntiIdleSecs(Number(e.target.value))}
                    />
                  </label>
                  <label className="field">
                    <span>{t("sessionModal.antiIdleString")}</span>
                    <input
                      type="text"
                      className="text-input"
                      placeholder="\0"
                      disabled={!(antiIdleSecs > 0)}
                      value={antiIdleString}
                      onChange={(e) => setAntiIdleString(e.target.value)}
                    />
                  </label>
                </div>
                {antiIdleSecs > 0 && <p className="adv-hint field-hint-inline">{t("sessionModal.antiIdleTip")}</p>}

                <SessionAdvanced protocol={protocol} value={advanced} onChange={setAdvanced} session={{ id: initial?.id ?? newId, group }} />

                <label className="checkbox-row">
                  <input type="checkbox" checked={autoLog} onChange={(e) => setAutoLog(e.target.checked)} />
                  <span>{t("sessionModal.autoLog")}</span>
                </label>
                </>
                )}
              </div>
            )}
          </section>
          )}

          {!pane && error && <p className="form-error" role="alert">{error}</p>}
          {pane ? (
            <>
              <p className="adv-hint">{t("sessionForm.reconnectHint")}</p>
              {pane.canRememberPassword && sshLike && !login.credentialId && authType === "password" && !password && (
                <label className="checkbox-row">
                  <input type="checkbox" checked={rememberPassword} onChange={(e) => setRememberPassword(e.target.checked)} />
                  {t("pane.rememberPwd")}
                </label>
              )}
              {error && <p role="alert">{t("storageLoc.failed", { error })}</p>}
            </>
          ) : null}
          {!isApi && footer}
        </form>
        {isApi && footer}
      </div>
    </div>
    {/* A sibling, not a child: its form and backdrop must not act on this one. */}
    {credentialsOpen && <CredentialManager sessions={sessions} onClose={() => setCredentialsOpen(false)} />}
    </>
  );
};
