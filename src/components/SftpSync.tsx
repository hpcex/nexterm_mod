import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight, ArrowUp, ChevronLeft, ChevronRight, Folder, FolderOpen, Loader2, X } from "lucide-react";
import { backend, type SftpListing, type TransferInfo } from "../services/backend";
import { fmtSize, parentOf } from "../utils/sftpPaths";
import { allowedActions, defaultAction, newerAction, selection, syncError, type SyncAction, type SyncEntry, type SyncMode, type SyncPreview } from "../utils/sftpSync";
import "../styles/sftpSync.css";

interface Props {
  paneId: string;
  title: string;
  cwd: string;
  localDir?: string;
  transfers: TransferInfo[];
  onQueued: () => void;
}

export const SyncLocalDirectory = React.createContext<React.MutableRefObject<string> | null>(null);

export function SftpSyncButton({ protocol, compact, ...props }: Props & { protocol: string; compact?: boolean }) {
  const { t } = useTranslation();
  const currentDir = React.useContext(SyncLocalDirectory);
  const [local, setLocal] = useState<string | null>(null);
  if (protocol !== "sftp" || !props.cwd) return null;
  return (
    <>
      <button
        type="button"
        className={compact ? "icon-btn-xs" : "fx-cmd fx-labeled"}
        title={t("sftpSync.title")}
        aria-label={t("sftpSync.title")}
        onClick={() => setLocal(currentDir?.current || props.localDir || "")}
      >
        <ArrowLeftRight size={compact ? 13 : 15} /> {!compact && <span>{t("sftpSync.title")}</span>}
      </button>
      {local !== null && createPortal(<SyncDialog {...props} localDir={local} onClose={() => setLocal(null)} />, document.body)}
    </>
  );
}

const PAGE_SIZE = 80;

export function SyncDialog({ paneId, title, cwd, localDir, transfers, onQueued, onClose }: Props & { onClose: () => void }) {
  const { t } = useTranslation();
  const [local, setLocal] = useState(localDir ?? "");
  const [remote, setRemote] = useState(cwd);
  const [mode, setMode] = useState<SyncMode>("both");
  const [ignore, setIgnore] = useState("");
  const [listing, setListing] = useState<SftpListing | null>(null);
  const [busy, setBusy] = useState<"loading" | "scanning" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [actions, setActions] = useState<SyncAction[]>([]);
  const [jobs, setJobs] = useState<Map<number, TransferInfo> | null>(null);
  const [filter, setFilter] = useState("");
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [page, setPage] = useState(0);
  const token = useRef("");
  const modal = useRef<HTMLDivElement>(null);
  const discard = () => {
    if (token.current) backend.sftpSyncDiscard(paneId, token.current);
    token.current = "";
  };
  useEffect(() => {
    const previous = document.activeElement;
    modal.current?.focus();
    return () => {
      discard();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
    // The entry is keyed by the connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId]);

  const reset = () => {
    discard();
    setListing(null);
    setError("");
    setPreview(null);
    setActions([]);
    setJobs(null);
    setConflictsOnly(false);
    setFilter("");
    setPage(0);
  };
  const browse = async (path: string) => {
    reset();
    setBusy("loading");
    try {
      const result = await backend.sftpList(paneId, path);
      if (result.mode !== "sftp") throw "sync.session";
      setListing(result);
    } catch (e) {
      setError(syncError(e, t));
    } finally {
      setBusy(null);
    }
  };
  const pick = async () => {
    try {
      const dir = await backend.pickDirectory(t("sftpSync.local"), local || undefined);
      if (dir) {
        reset();
        setLocal(dir);
      }
    } catch (e) {
      setError(syncError(e, t));
    }
  };
  const scan = async () => {
    reset();
    const id = crypto.randomUUID();
    token.current = id;
    setBusy("scanning");
    try {
      const result = await backend.sftpSyncScan(paneId, id, local, remote, mode, ignore);
      if (token.current !== id) return;
      setActions(result.rows.map((r) => defaultAction(r, mode)));
      setPreview(result);
    } catch (e) {
      setError(syncError(e, t));
    } finally {
      setBusy(null);
    }
  };
  const rows = preview?.rows ?? [];
  const plan = useMemo(() => selection(rows, actions, mode), [rows, actions, mode]);
  const apply = async () => {
    if (!preview || !token.current || !plan.choices.length || busy || jobs) return;
    setBusy("apply");
    try {
      const added = await backend.sftpSyncApply(paneId, token.current, plan.choices);
      setJobs(new Map(added.map((job, i) => [plan.choices[i].index, job])));
      setConflictsOnly(false);
      setFilter("");
      setPage(0);
      onQueued();
    } catch (e) {
      reset();
      setError(syncError(e, t));
    } finally {
      setBusy(null);
    }
  };
  // Retain results if completed entries are cleared from another window.
  useEffect(() => {
    if (!jobs) return;
    const current = new Map(transfers.map((job) => [job.id, job]));
    let updated: Map<number, TransferInfo> | undefined;
    jobs.forEach((job, index) => {
      const next = current.get(job.id);
      if (next && next !== job) (updated ??= new Map(jobs)).set(index, next);
    });
    if (updated) setJobs(updated);
  }, [jobs, transfers]);
  const statusList = jobs ? [...jobs.values()] : [];
  const finished = statusList.filter((job) => ["done", "cancelled", "error"].includes(job.state)).length;
  const running = finished < statusList.length;
  const readOnly = !!busy || running;
  const indices = useMemo(() => rows.flatMap((r, i) => {
    if (conflictsOnly && (!r.local || !r.remote || r.blocked)) return [];
    return r.path.toLowerCase().includes(filter.toLowerCase()) ? [i] : [];
  }), [rows, conflictsOnly, filter]);
  const hasConflicts = rows.some((r) => !r.blocked && r.local && r.remote);
  const meta = (entry: SyncEntry | null) => {
    if (!entry) return "—";
    if (entry.kind !== "file") return t(entry.kind === "dir" ? "sftpSync.folder" : "sftpSync.other");
    return <>{fmtSize(entry.size)}<small>{entry.mtime == null ? t("sftpSync.missingTime") : new Date(entry.mtime * 1000).toLocaleString()}</small></>;
  };
  const keyDown = (event: React.KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Escape" && busy !== "apply") {
      if (listing) setListing(null);
      else onClose();
    }
    if (event.key === "Tab") {
      const focusable = modal.current?.querySelectorAll<HTMLElement>("button:enabled,input:enabled,select:enabled,textarea:enabled");
      if (!focusable?.length) return;
      const end = focusable[focusable.length - 1];
      if (event.shiftKey && (event.target === focusable[0] || event.target === modal.current)) {
        event.preventDefault();
        end.focus();
      } else if (!event.shiftKey && event.target === end) {
        event.preventDefault();
        focusable[0].focus();
      }
    }
  };

  return (
    <div className="modal-backdrop sync-backdrop" onKeyDown={keyDown} onMouseDown={(event) => event.stopPropagation()}>
      <div ref={modal} tabIndex={-1} className="modal-panel sync-dialog" role="dialog" aria-modal="true" aria-label={t("sftpSync.title")}>
        <div className="modal-header">
          <h3><ArrowLeftRight size={16} /> {t("sftpSync.title")}</h3>
          <span className="sync-host">{title}</span>
          <button className="icon-btn-xs" aria-label={t("sftpSync.close")} disabled={busy === "apply"} onClick={onClose}><X size={14} /></button>
        </div>
        <div className="modal-body">
          <div className="sync-settings">
            <label htmlFor="sync-local">{t("sftpSync.local")}</label>
            <input className="text-input mono" id="sync-local" value={local} disabled={readOnly} onChange={(e) => { reset(); setLocal(e.target.value); }} />
            <button className="btn-secondary btn-sm" disabled={readOnly} onClick={pick}><FolderOpen size={14} /> {t("sftpSync.browse")}</button>
            <label htmlFor="sync-remote">{t("sftpSync.remote")}</label>
            <input className="text-input mono" id="sync-remote" value={remote} disabled={readOnly} onChange={(e) => { reset(); setRemote(e.target.value); }} />
            <button className="btn-secondary btn-sm" disabled={readOnly} onClick={() => void browse(remote || cwd)}><FolderOpen size={14} /> {t("sftpSync.browse")}</button>
            {listing && (
              <div className="sync-picker">
                <div className="sync-tools">
                  <button className="icon-btn-xs" disabled={listing.path === "/"} title={t("sftp.up")} onClick={() => void browse(parentOf(listing.path))}><ArrowUp size={14} /></button>
                  <span className="mono">{listing.path}</span>
                  <button className="btn-secondary btn-sm" onClick={() => { setRemote(listing.path); setListing(null); }}>{t("sftpSync.choose")}</button>
                  <button className="icon-btn-xs" title={t("sftpSync.close")} onClick={() => setListing(null)}><X size={14} /></button>
                </div>
                <div>
                  {listing.entries.filter((e) => e.kind === "dir").sort((a, b) => a.name.localeCompare(b.name)).map((entry) => (
                    <button className="btn-ghost btn-sm" key={entry.path} onClick={() => void browse(entry.path)}><Folder size={13} /> {entry.name}</button>
                  ))}
                </div>
              </div>
            )}
            <label htmlFor="sync-mode">{t("sftpSync.mode")}</label>
            <select id="sync-mode" className="text-input" disabled={readOnly} value={mode} onChange={(e) => { reset(); setMode(e.target.value as SyncMode); }}>
              {(["both", "upload", "download"] as const).map((m) => <option key={m} value={m}>{t(`sftpSync.${m}`)}</option>)}
            </select>
            <label htmlFor="sync-ignore">{t("sftpSync.ignore")}</label>
            <div className="sync-ignore">
              <textarea className="text-input mono" id="sync-ignore" disabled={readOnly} rows={2} value={ignore} placeholder={".git/\n*.tmp"} onChange={(e) => { reset(); setIgnore(e.target.value); }} />
              <small>{t("sftpSync.pattern")}</small>
            </div>
          </div>
          <div className="sync-tools">
            <span>{t("sftpSync.note")}</span>
            <button className="btn-secondary btn-sm" disabled={readOnly || !local.trim() || !remote.trim() || !!listing} onClick={scan}>
              {busy && busy !== "apply" && <Loader2 size={13} className="spin" />}
              {t(busy && busy !== "apply" ? `sftpSync.${busy}` : "sftpSync.scan")}
            </button>
          </div>
          {error && <div className="sync-error" role="alert">{error}</div>}
          {preview && (
            <>
              <div className="sync-tools sync-filters">
                <span>{t("sftpSync.changes", { count: rows.length, ignored: preview.ignored, unchanged: preview.unchanged })}</span>
                {rows.length > 0 && (
                  <input className="text-input input-sm" placeholder={t("sftpSync.filter")} value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0); }} />
                )}
                {hasConflicts && <label className="checkbox-row"><input type="checkbox" checked={conflictsOnly} onChange={(e) => { setConflictsOnly(e.target.checked); setPage(0); }} />{t("sftpSync.conflicts")}</label>}
                {hasConflicts && !jobs && (
                  <button className="btn-secondary btn-sm" disabled={readOnly} title={t("sftpSync.newerHint")} onClick={() => setActions(rows.map((row, i) => row.local && row.remote ? newerAction(row, mode) : actions[i]))}>
                    {t("sftpSync.newer")}
                  </button>
                )}
                {rows.length > 0 && !jobs && <button className="btn-ghost btn-sm" disabled={readOnly} onClick={() => setActions(rows.map((r) => defaultAction(r, mode)))}>{t("sftpSync.reset")}</button>}
              </div>
              {!rows.length ? <div className="sync-empty">{t("sftpSync.empty")}</div> : (
                <div className="sync-table">
                  <table>
                    <thead><tr>
                      <th>{t("sftpSync.path")}</th>
                      <th>{t("sftpSync.localInfo")}</th>
                      <th>{t("sftpSync.remoteInfo")}</th>
                      <th>{t("sftpSync.action")}</th>
                    </tr></thead>
                    <tbody>
                      {indices.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((index) => {
                        const row = rows[index];
                        const job = jobs?.get(index);
                        const issue = row.blocked ?? (row.local && row.remote ? "conflict" : null);
                        return (
                          <tr key={index}>
                            <td><bdi>{row.path}</bdi>{issue && <small className="sync-warn">{t(`sftpSync.${issue}`)}</small>}</td>
                            <td>{meta(row.local)}</td>
                            <td>{meta(row.remote)}</td>
                            <td>
                              {job ? (
                                <>
                                  {t(`sftpSync.${job.direction}`)} · {t(`sftp.state.${job.state}`)}
                                  {job.total > 0 && (job.state === "running" || job.state === "paused") && (
                                    <>
                                      <progress max={job.total} value={job.transferred} />
                                      <small>{fmtSize(job.transferred)} / {fmtSize(job.total)}</small>
                                    </>
                                  )}
                                  {job.error && <small className="sync-error">{syncError(job.error, t)}</small>}
                                </>
                              ) : jobs || row.blocked ? t("sftpSync.skip") : (
                                <select className="text-input input-sm" disabled={readOnly} aria-label={row.path} value={actions[index]}
                                  onChange={(e) => {
                                    const updated = [...actions];
                                    updated[index] = e.target.value as SyncAction;
                                    setActions(updated);
                                  }}>
                                  {allowedActions(row, mode).map((a) => <option key={a} value={a}>{t(`sftpSync.${a}`)}</option>)}
                                </select>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {!indices.length && <div className="sync-empty">{t("sftp.noMatch")}</div>}
                </div>
              )}
              {indices.length > PAGE_SIZE && (
                <div className="sync-pages">
                  <button className="icon-btn-xs" title={t("sftpSync.first")} disabled={!page} onClick={() => setPage(page - 1)}><ChevronLeft size={14} /></button>
                  {page + 1} / {Math.ceil(indices.length / PAGE_SIZE)}
                  <button className="icon-btn-xs" title={t("sftpSync.next")} disabled={(page + 1) * PAGE_SIZE >= indices.length} onClick={() => setPage(page + 1)}><ChevronRight size={14} /></button>
                </div>
              )}
            </>
          )}
        </div>
        <div className="modal-footer">
          <div aria-live="polite">
            {jobs ? (
              <>
                {t("sftpSync.progress", { finished, total: jobs.size, failed: statusList.filter((j) => j.state === "error").length, cancelled: statusList.filter((j) => j.state === "cancelled").length })}
                {running && <small>{t("sftpSync.background")}</small>}
              </>
            ) : preview && (
              <>
                {t("sftpSync.summary", { upload: plan.upload, download: plan.download, skip: rows.length - plan.choices.length, size: fmtSize(plan.bytes) })}
                {(filter || conflictsOnly) && <small>{t("sftpSync.filterHint")}</small>}
                {plan.overwrite > 0 && <small className="sync-warn">{t("sftpSync.overwrite", { count: plan.overwrite })}</small>}
              </>
            )}
          </div>
          <button className="btn-ghost btn-sm" disabled={busy === "apply"} onClick={onClose}>{t("sftpSync.close")}</button>
          {preview && !jobs && (
            <button className="btn-primary btn-sm" disabled={readOnly || !plan.choices.length} onClick={apply}>{t("sftpSync.apply", { count: plan.choices.length })}</button>
          )}
        </div>
      </div>
    </div>
  );
}
