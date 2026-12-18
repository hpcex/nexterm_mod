import React from "react";
import {
  Webhook,
  Cloud,
  Cpu,
  FolderLock,
  FolderSync,
  Globe,
  Database,
  FolderTree,
  GitBranch,
  Monitor,
  MonitorPlay,
  Network,
  Server,
  SquareTerminal,
  Smartphone,
  Terminal,
  TerminalSquare,
  Usb,
} from "lucide-react";
import type { DbConfig, FilesBackend, FilesConfig, ProtocolType } from "../types/domain";
import { DbEngineIcon } from "./DbEngineIcon";
import { dbEngineLabel } from "../utils/dbSession";
import { filesBackendLabel } from "../utils/filesSession";

interface ProtocolBadgeProps {
  protocol: ProtocolType;
  size?: number;
  /** A database session's engine: its logo instead of the generic one. */
  db?: Pick<DbConfig, "engine" | "variant"> | null;
  /** A file session's protocol: its icon instead of the generic one. */
  files?: Pick<FilesConfig, "backend"> | null;
}

/** The icon of a file session's protocol. */
export const FilesBackendIcon: React.FC<{ backend: FilesBackend; size?: number }> = ({ backend, size = 14 }) => {
  const Icon = backend === "sftp" || backend === "scp" ? FolderLock : backend === "ftp" || backend === "ftps" ? FolderSync : backend === "webdav" ? Globe : backend === "s3" ? Cloud : FolderTree;
  return (
    <span className={`proto-badge proto-files proto-files-${backend}`} title={filesBackendLabel(backend)}>
      <Icon size={size} />
    </span>
  );
};

export const ProtocolBadge: React.FC<ProtocolBadgeProps> = ({
  protocol,
  size = 14,
  db,
  files,
}) => {
  switch (protocol) {
    case "rdp":
      return (
        <span className="proto-badge proto-rdp" title="RDP">
          <Monitor size={size} />
        </span>
      );
    case "vnc":
      return (
        <span className="proto-badge proto-vnc" title="VNC">
          <MonitorPlay size={size} />
        </span>
      );
    case "ssh":
      return (
        <span className="proto-badge proto-ssh" title="SSH2">
          <Server size={size} />
        </span>
      );
    case "powershell":
      return (
        <span className="proto-badge proto-ps" title="PowerShell">
          <Terminal size={size} />
        </span>
      );
    case "cmd":
      return (
        <span className="proto-badge proto-cmd" title="Command Prompt">
          <SquareTerminal size={size} />
        </span>
      );
    case "gitbash":
      return (
        <span className="proto-badge proto-gitbash" title="Git Bash">
          <GitBranch size={size} />
        </span>
      );
    case "wsl":
      return (
        <span className="proto-badge proto-wsl" title="WSL Linux">
          <Cpu size={size} />
        </span>
      );
    case "tcp":
      return (
        <span className="proto-badge proto-tcp" title="Raw TCP">
          <Network size={size} />
        </span>
      );
    case "telnet":
      return (
        <span className="proto-badge proto-telnet" title="Telnet">
          <TerminalSquare size={size} />
        </span>
      );
    case "serial":
      return (
        <span className="proto-badge proto-serial" title="Serial">
          <Usb size={size} />
        </span>
      );
    case "database":
      return (
        <span className="proto-badge proto-database" title={db ? dbEngineLabel(db) : "Database"}>
          {db ? <DbEngineIcon db={db} size={size} /> : <Database size={size} />}
        </span>
      );
    case "files":
      if (files?.backend) return <FilesBackendIcon backend={files.backend} size={size} />;
      return (
        <span className="proto-badge proto-files" title="Files">
          <FolderTree size={size} />
        </span>
      );
    case "api":
      return (
        <span className="proto-badge proto-api" title="API">
          <Webhook size={size} />
        </span>
      );
    case "adb":
      return (
        <span className="proto-badge proto-adb" title="ADB">
          <Smartphone size={size} />
        </span>
      );
    default:
      return (
        <span className="proto-badge proto-custom" title="Custom Shell">
          <Terminal size={size} />
        </span>
      );
  }
};
