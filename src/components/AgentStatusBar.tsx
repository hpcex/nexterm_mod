import React from "react";
import { useTranslation } from "react-i18next";
import { Bot, RefreshCw, Unlink } from "lucide-react";
import { agentDisplayName, type AgentStatus } from "../utils/agentStatus";
import { contextPct, type AgentApp, type Conversation } from "../utils/agentHistory";
import { hasUsage } from "../utils/agentUsage";
import type {LiveRecord} from "../utils/agentLive";

export function Usage({item, percent:screenPercent}: {item: Conversation; percent?:number}) {
  const {t} = useTranslation();
  const percent = contextPct(item) ?? screenPercent;
  const used = item.used?.toLocaleString();
  const max = item.window && item.window>0 ? item.window.toLocaleString() : undefined;
  const amount = max ? (used ?? "—")+" / "+max : used;
  const progress = percent != null ? Math.max(0,Math.min(100,percent)) : null;
  return <span className="hub-usage">
    {item.model && <b>{item.model}</b>}
    {item.effort && <span>{item.effort}</span>}
    {(amount || progress != null) && <span className="hub-context" title={max ? t("hub.window",{max}) : t("hub.unknownWindow")}>
      {progress!=null && <svg width="18" height="18" viewBox="0 0 20 20" role="progressbar" aria-label={t("hub.usage")} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
        <circle cx="10" cy="10" r="8" stroke="var(--border-strong)" />
        <circle cx="10" cy="10" r="8" pathLength="100" stroke={progress>=90 ? "var(--danger)" : progress>=75 ? "var(--warning)" : "var(--accent)"}
          strokeDasharray={progress+" 100"} transform="rotate(-90 10 10)"/>
      </svg>}
      {t("hub.usage")} {amount} {progress!=null && <b>{percent}%</b>}
    </span>}
    {item.input != null && <span>{t("hub.in")} {item.input.toLocaleString()}</span>}
    {item.output != null && <span>{t("hub.out")} {item.output.toLocaleString()}</span>}
    {item.speed != null && <span>{Number(item.speed).toFixed(1)} tok/s</span>}
    {item.quota && <span>{t("hub.quota")} {item.quota}</span>}
  </span>;
}

type Props = {status:AgentStatus; record?:LiveRecord; retry?:()=>void; unlink:()=>void; open:(status:AgentStatus)=>void};
export const AgentStatusBar: React.FC<Props> = ({status,record,retry,open,unlink}) => {
  const {t} = useTranslation();
  const {sessionId, app, state, footer} = status;
  const item=record?.item;
  const snapshot:Conversation = {
    ...(item ?? {app:app as AgentApp,id:sessionId || "",title:"",cwd:"",updated:0}),
    model:footer?.model || item?.model, effort:footer?.effort || item?.effort,
    used:app==="claude" ? footer?.used ?? item?.used : item?.used ?? footer?.used,
    window:item?.window || footer?.window,
  };
  const notice = record?.error ? "hub.readFailed" : !sessionId ? retry && !record ? "hub.loading" : "hub.link"
    : !hasUsage(snapshot) && footer?.percent==null ? "hub.pendingUsage" : undefined;
  const title = record?.error || (!sessionId ? t("hub.noId") : item?.title || t("hub.openLog"));
  return <div className="agent-bar">
    <button type="button" className="agent-bar-open" onClick={()=>open(status)} title={title}>
      <Bot size={14}/><b>{agentDisplayName(app)}</b><span className={"hub-state is-"+state}>{t("agent.state."+state)}</span>
      <Usage item={snapshot} percent={footer?.percent}/>
      {notice && <span className={record?.error ? "hub-error" : "hub-meta"}>{t(notice)}</span>}
    </button>
    {status.manual && <button type="button" onClick={unlink} title={t("hub.unlink")}><Unlink size={13}/></button>}
    {retry && <button type="button" className="agent-bar-retry" onClick={retry} title={t("hub.retry")}><RefreshCw size={12}/></button>}
  </div>;
};
