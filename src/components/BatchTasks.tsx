import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Layers, Play, RotateCw, Save, Square, Trash2, X } from "lucide-react";
import type { SessionConfig } from "../types/domain";
import { batchBackend } from "../services/batch";
import { currentWindowLabel, isTauriRuntime } from "../services/backend";
import { batchGroups, batchTargets, exportBatch, groupTargets, INSPECTION_TEMPLATES, repeatedBatchEndpoints, retryTargets,
  type BatchConnection, type BatchRequest, type BatchRun, type BatchTarget, type BatchTemplate } from "../utils/batch";
import { ConfirmDialog } from "./ConfirmDialog";
import { HostKeyDialog } from "./TransferDialogs";
import "../styles/batch.css";

export interface BatchTasksProps {
  open: boolean;
  sessions: SessionConfig[];
  connected: BatchConnection[];
  onClose: () => void;
}

/** Remains mounted so hiding the dialog preserves its results and templates. */
export const BatchTasks: React.FC<BatchTasksProps> = ({ open, sessions, connected, onClose }) => {
  const { t } = useTranslation();
  const targets = useMemo(() => batchTargets(sessions, connected), [sessions, connected]);
  const groups = useMemo(() => batchGroups(targets), [targets]);
  const [selected, setSelected] = useState(new Set<string>());
  const [query, setQuery] = useState("");
  const [command, setCommand] = useState<string>(INSPECTION_TEMPLATES[0].command);
  const [concurrency, setConcurrency] = useState(4);
  const [timeoutSecs, setTimeoutSecs] = useState(60);
  const [templates, setTemplates] = useState<BatchTemplate[]>([]);
  const [templateId, setTemplateId] = useState("builtin:system");
  const [templateName, setTemplateName] = useState("");
  const [review, setReview] = useState<BatchRequest | null>(null);
  const [run, setRun] = useState<BatchRun | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitted = useRef<BatchRequest | null>(null);
  const guard = useRef(false);
  const owner = useMemo(() => currentWindowLabel(), []);
  const busy = submitting || Boolean(run && !run.finished);
  const disabled = busy || Boolean(review);
  const supported = isTauriRuntime();
  const errorText = (cause: unknown) => {
    const key = typeof cause === "string" && cause.startsWith("batch.error.") ? cause : "batch.error.unknown";
    return key;
  };

  useEffect(() => {
    let active = true;
    batchBackend.templates().then((list) => { if (active) setTemplates(list); })
      .catch((cause) => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
    // Translation is resolved at display time for backend errors in results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!run || run.finished) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await batchBackend.status(run.id);
        if (active) {
          setRun(next);
          if (!next.finished) timer = setTimeout(() => void poll(), 400);
        }
      } catch (cause) {
        if (active) {
          setError(errorText(cause));
          timer = setTimeout(() => void poll(), 1500);
        }
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
    // One sequential poll loop for the run, with cleanup before another loop starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.id, run?.finished]);

  const choose = (list: BatchTarget[], checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous);
      list.forEach((target) => checked ? next.add(target.id) : next.delete(target.id));
      return next;
    });
  };
  const visible = targets.filter((target) => `${target.label} ${target.endpoint} ${target.group}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const chosen = targets.filter((target) => selected.has(target.id));
  const repeated = review && repeatedBatchEndpoints(review.targets);
  const validLimits = Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 32 && Number.isInteger(timeoutSecs) && timeoutSecs >= 1 && timeoutSecs <= 86400;

  const prepareReview = async (retry = false) => {
    if (guard.current || busy || !supported) return;
    guard.current = true;
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const base = retry && run && submitted.current
        ? { ...submitted.current, targets: retryTargets(run) }
        : { targets: chosen, command, concurrency, timeoutSecs };
      const confirmedTargets = await batchBackend.describe(base.targets);
      setReview({ ...base, targets: confirmedTargets });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      guard.current = false;
      setSubmitting(false);
    }
  };

  const start = async (request: BatchRequest) => {
    if (guard.current) return;
    guard.current = true;
    setSubmitting(true);
    setReview(null);
    setError("");
    setCancelling(false);
    try {
      const next = await batchBackend.start(request);
      submitted.current = request;
      setRun(next);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      guard.current = false;
      setSubmitting(false);
    }
  };

  const cancel = async () => {
    if (!run || cancelling) return;
    setCancelling(true);
    try {
      await batchBackend.cancel(run.id);
    } catch (cause) {
      setError(errorText(cause));
      setCancelling(false);
    }
  };

  const saveTemplate = async (remove = false) => {
    if (guard.current) return;
    guard.current = true;
    setSubmitting(true);
    setError("");
    try {
      const id = templateId.startsWith("custom:") ? templateId.slice(7) : crypto.randomUUID();
      const next = templates.filter((template) => template.id !== id);
      if (!remove) next.push({ id, name: templateName.trim(), command });
      await batchBackend.saveTemplates(next);
      setTemplates(next);
      setTemplateId(remove ? "" : `custom:${id}`);
      setNotice("batch.templateSaved");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      guard.current = false;
      setSubmitting(false);
    }
  };

  const exportResult = async (format: "csv" | "md") => {
    if (!run) return;
    setError("");
    try {
      if (await batchBackend.export(exportBatch(run, format, (key) => t(key)), format, t("batch.exportTitle"))) setNotice("batch.exported");
    } catch (cause) { setError(errorText(cause)); }
  };

  if (!open) return null;
  return <>
    <div className="modal-backdrop batch-backdrop" onKeyDown={(event) => {
      if (event.key === "Escape" && !busy && !review) { event.stopPropagation(); onClose(); }
    }}>
      <section className="modal-panel batch-dialog" role="dialog" aria-modal="true" aria-labelledby="batch-title">
        <header className="modal-header">
          <h3 id="batch-title"><Layers size={17} /> {t("batch.title")}</h3>
          <button type="button" className="icon-btn" aria-label={t("batch.close")} title={t("batch.close")} disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="batch-body">
          <div className="batch-setup">
            <fieldset disabled={disabled} className="batch-targets">
              <legend>{t("batch.targets")}</legend>
              <input className="text-input" aria-label={t("batch.search")} placeholder={t("batch.search")} value={query} onChange={(event) => setQuery(event.target.value)} />
              <div className="batch-actions">
                <button type="button" className="btn-ghost btn-sm" onClick={() => choose(visible, true)}>{t("batch.all")}</button>
                <button type="button" className="btn-ghost btn-sm" onClick={() => setSelected(new Set())}>{t("batch.none")}</button>
              </div>
              <div className="batch-target-list">
                {groups.map((group) => {
                  const members = groupTargets(targets, group);
                  return <label className="checkbox-row batch-group" key={group}>
                    <input type="checkbox" checked={members.every((target) => selected.has(target.id))} onChange={(event) => choose(members, event.target.checked)} />
                    <span>{group}</span><small>{members.length}</small>
                  </label>;
                })}
                {(["pane:", "saved:"] as const).map((prefix) => <React.Fragment key={prefix}>
                  <h4>{t(prefix === "pane:" ? "batch.connected" : "batch.saved")}</h4>
                  {visible.filter((target) => target.id.startsWith(prefix)).map((target) => <label className="checkbox-row batch-host" key={target.id}>
                    <input type="checkbox" checked={selected.has(target.id)} onChange={(event) => choose([target], event.target.checked)} />
                    <span><strong>{target.label}</strong><code>{target.endpoint}</code>{target.group && <small>{target.group}</small>}</span>
                  </label>)}
                </React.Fragment>)}
                {!targets.length && <p>{t("batch.empty")}</p>}
              </div>
              <p>{t("batch.selected", { count: chosen.length })}</p>
              <p className="adv-hint">{t("batch.duplicateHint")}</p>
            </fieldset>
            <fieldset disabled={disabled} className="batch-command">
              <legend>{t("batch.command")}</legend>
              <label className="field"><span>{t("batch.template")}</span>
                <select className="text-input" value={templateId} onChange={(event) => {
                  const id = event.target.value;
                  setTemplateId(id);
                  const builtin = INSPECTION_TEMPLATES.find((template) => `builtin:${template.id}` === id);
                  const own = templates.find((template) => `custom:${template.id}` === id);
                  if (builtin) { setCommand(builtin.command); setTemplateName(""); }
                  if (own) { setCommand(own.command); setTemplateName(own.name); }
                }}>
                  <option value="">{t("batch.custom")}</option>
                  <optgroup label={t("batch.builtin")}>{INSPECTION_TEMPLATES.map((template) => <option key={template.id} value={`builtin:${template.id}`}>{t(`batch.templates.${template.id}`)}</option>)}</optgroup>
                  <optgroup label={t("batch.own")}>{templates.map((template) => <option key={template.id} value={`custom:${template.id}`}>{template.name}</option>)}</optgroup>
                </select>
              </label>
              <textarea className="text-input mono batch-command-input" aria-label={t("batch.command")} spellCheck={false} value={command} onChange={(event) => { setCommand(event.target.value); if (templateId.startsWith("builtin:")) setTemplateId(""); }} />
              <p className="adv-hint">{t("batch.commandHint")}</p>
              <div className="form-grid-2">
                <label className="field"><span>{t("batch.concurrency")}</span><input className="text-input" type="number" min={1} max={32} value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))} /></label>
                <label className="field"><span>{t("batch.timeout")}</span><input className="text-input" type="number" min={1} max={86400} value={timeoutSecs} onChange={(event) => setTimeoutSecs(Number(event.target.value))} /></label>
              </div>
              <p className="adv-hint">{t("batch.limitsHint")}</p>
              <label className="field"><span>{t("batch.templateName")}</span><input className="text-input" maxLength={256} value={templateName} onChange={(event) => setTemplateName(event.target.value)} /></label>
              <div className="batch-actions">
                <button type="button" className="btn-secondary btn-sm" disabled={!supported || !templateName.trim() || !command.trim()} onClick={() => void saveTemplate()}><Save size={13} /> {t("batch.saveTemplate")}</button>
                <button type="button" className="btn-ghost btn-sm" disabled={!supported || !templateId.startsWith("custom:")} onClick={() => void saveTemplate(true)}><Trash2 size={13} /> {t("batch.deleteTemplate")}</button>
              </div>
              <p className="adv-hint">{t("batch.templatesLocal")}</p>
            </fieldset>
          </div>
          {!supported && <p role="status">{t("batch.preview")}</p>}
          {error && <p className="batch-error" role="alert">{t(error)}</p>}
          {notice && <p role="status">{t(notice)}</p>}
          <div className="batch-actions">
            <button type="button" className="btn-primary" disabled={disabled || !supported || !chosen.length || !command.trim() || !validLimits} onClick={() => void prepareReview()}><Play size={14} /> {t("batch.review")}</button>
            {run && !run.finished && <button type="button" className="btn-danger" disabled={cancelling} onClick={() => void cancel()}><Square size={13} /> {t(cancelling ? "batch.cancelling" : "batch.cancel")}</button>}
            {run?.finished && retryTargets(run).length > 0 && <button type="button" className="btn-secondary" disabled={disabled} onClick={() => void prepareReview(true)}><RotateCw size={13} /> {t("batch.retry")}</button>}
          </div>
          <p className="adv-hint">{t("batch.trustHint")}</p>
          {run && <section className="batch-results" aria-label={t("batch.results")}>
            <div className="batch-actions"><h4>{t("batch.results")}</h4><span role="status">{t("batch.progress", { done: run.results.filter((result) => !["queued", "running"].includes(result.status)).length, total: run.results.length })}</span>
              <button type="button" className="btn-ghost btn-sm" disabled={!run.finished} onClick={() => void exportResult("csv")}><Download size={12} /> {t("batch.exportCsv")}</button>
              <button type="button" className="btn-ghost btn-sm" disabled={!run.finished} onClick={() => void exportResult("md")}><Download size={12} /> {t("batch.exportMarkdown")}</button>
            </div>
            <pre className="batch-run-command mono">{run.command}</pre>
            {run.results.map((result) => <details className={`batch-result batch-${result.status}`} key={result.target.id}>
              <summary><strong>{result.target.label}</strong><code>{result.target.endpoint}</code><span>{t(`batch.status.${result.status}`)}</span><span>{t("batch.exitCode")} {result.exitCode ?? "—"}</span><span>{t("batch.elapsed")} {result.elapsedMs}</span></summary>
              {result.error && <p className="batch-error">{t(result.error)}</p>}
              {result.truncated && <p>{t("batch.truncated")}</p>}
              <h5>{t("batch.stdout")}</h5><pre className="mono">{result.stdout || "—"}</pre>
              <h5>{t("batch.stderr")}</h5><pre className="mono">{result.stderr || "—"}</pre>
            </details>)}
            <p className="adv-hint">{t("batch.truncatedHint")}</p>
            <p className="adv-hint">{t("batch.cancelHint")}</p>
          </section>}
        </div>
      </section>
    </div>
    {review && <ConfirmDialog request={{
      title: t("batch.confirmTitle"), message: t("batch.reviewHint"), okLabel: t("batch.confirm", { count: review.targets.length }), wide: true,
      body: <div className="batch-review"><h4>{t("batch.command")}</h4><pre className="mono">{review.command}</pre>
        <p>{t("batch.concurrency")} {review.concurrency} · {t("batch.timeout")} {review.timeoutSecs}</p>
        {repeated && repeated.length > 0 && <p role="alert" className="batch-error">{t("batch.repeated")} {repeated.join(", ")}</p>}
        <h4>{t("batch.targets")}</h4><ul>{review.targets.map((target) => <li key={target.id}><strong>{target.label}</strong> <code>{target.endpoint}</code> {target.group} · {t(target.id.startsWith("pane:") ? "batch.connected" : "batch.saved")}</li>)}</ul>
        <p>{t("batch.trustHint")}</p></div>,
    }} onAnswer={(answer) => { if (answer.ok) void start(review); else setReview(null); }} />}
    <HostKeyDialog labelFor={(id) => run?.results[Number(id.split(":").slice(-1)[0])]?.target.label ?? t("batch.title")} owns={(id) => id.startsWith(`batch:${owner}:`)}
      action={{ label: t(cancelling ? "batch.cancelling" : "batch.cancel"), onClick: () => void cancel(), disabled: cancelling }} />
  </>;
};
