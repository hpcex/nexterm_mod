import type { SessionConfig } from "../types/domain";
import { normalizeGroupPath, isInGroupPath } from "./sessionTree";

export interface BatchTarget {
  id: string;
  label: string;
  endpoint: string;
  group: string;
}

export type BatchStatus = "queued" | "running" | "succeeded" | "failed" | "timedOut" | "cancelled";

export interface BatchResult {
  target: BatchTarget;
  status: BatchStatus;
  stdout: string;
  stderr: string;
  error: string | null;
  exitCode: number | null;
  elapsedMs: number;
  truncated: boolean;
}

export interface BatchRequest {
  targets: BatchTarget[];
  command: string;
  concurrency: number;
  timeoutSecs: number;
}

export interface BatchRun extends Omit<BatchRequest, "targets"> {
  id: string;
  finished: boolean;
  results: BatchResult[];
}

export interface BatchTemplate {
  id: string;
  name: string;
  command: string;
}

export interface BatchConnection {
  paneId: string;
  session: SessionConfig;
}

export const INSPECTION_TEMPLATES = [
  { id: "system", command: "uname -a\nuptime\nid" },
  { id: "storage", command: "df -h\ndf -i" },
  { id: "memory", command: "free -m\nps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n 16" },
  { id: "network", command: "ip -brief address\nip route\nss -s" },
] as const;

export function batchTargets(sessions: SessionConfig[], connected: BatchConnection[]): BatchTarget[] {
  const target = (id: string, session: SessionConfig): BatchTarget => ({
    id,
    label: session.label,
    endpoint: `${session.username}@${session.host}:${session.port}`,
    group: normalizeGroupPath(session.group),
  });
  return [
    ...connected.filter((c) => c.session.protocol === "ssh").map((c) => target(`pane:${c.paneId}`, c.session)),
    ...sessions.filter((s) => s.protocol === "ssh").map((s) => target(`saved:${s.id}`, s)),
  ];
}

export function batchGroups(targets: BatchTarget[]): string[] {
  const paths = new Set<string>();
  for (const target of targets) {
    const parts = normalizeGroupPath(target.group).split(">").filter(Boolean);
    parts.forEach((_, index) => paths.add(parts.slice(0, index + 1).join(">")));
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

export function groupTargets(targets: BatchTarget[], group: string): BatchTarget[] {
  return targets.filter((target) => isInGroupPath(target.group, group));
}

export function retryTargets(run: BatchRun): BatchTarget[] {
  return run.results.filter((r) => ["failed", "timedOut", "cancelled"].includes(r.status)).map((r) => r.target);
}

/** Saved profiles and active panes can represent the same login, even when
 * their labels differ. Retain intentional duplicates but flag them for review. */
export function repeatedBatchEndpoints(targets: BatchTarget[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const target of targets) {
    const key = target.endpoint.replace(/^@/, "");
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return Array.from(duplicates);
}

function csvCell(value: string): string {
  const safe = /^[\s\u0000-\u001f]*[=+@-]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function markdownCode(value: string): string {
  const runs = value.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((v) => v.length + 1)));
  return `${fence}\n${value}\n${fence}`;
}

/** Exports use the backend's redacted snapshot, including its command. */
export function exportBatch(run: BatchRun, format: "csv" | "md", t: (key: string) => string): string {
  const fields = ["host", "endpoint", "group", "statusLabel", "exitCode", "elapsed", "stdout", "stderr", "errorLabel", "truncated", "command"];
  const rows = run.results.map((result) => [
    result.target.label, result.target.endpoint, result.target.group, t(`batch.status.${result.status}`),
    result.exitCode === null ? "" : String(result.exitCode), String(result.elapsedMs), result.stdout, result.stderr,
    result.error ? t(result.error) : "", result.truncated ? t("batch.yes") : t("batch.no"), run.command,
  ]);
  if (format === "csv") {
    return "\uFEFF" + [fields.map((key) => t(`batch.${key}`)), ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  }
  const lines = [`# ${t("batch.title")}`, "", markdownCode(run.command), ""];
  for (const row of rows) {
    lines.push(`## ${row[0].replace(/[\r\n]/g, " ")}`, "");
    for (const index of [1, 2, 3, 4, 5, 8, 9]) {
      lines.push(`**${t(`batch.${fields[index]}`)}**`, "", markdownCode(row[index]), "");
    }
    lines.push(`### ${t("batch.stdout")}`, "", markdownCode(row[6]), "", `### ${t("batch.stderr")}`, "", markdownCode(row[7]), "");
  }
  return lines.join("\n");
}
