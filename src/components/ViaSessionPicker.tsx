import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionConfig } from "../types/domain";
import { resolveVia, sshTarget, viaCandidates, viaName } from "../utils/viaSession";

interface Props {
  /** The saved sessions (the SSH ones are offered). */
  sessions: SessionConfig[];
  /** The SSH session's id, or "" for none. */
  value: string;
  onChange: (id: string) => void;
}

/** A search box shows up beside the list once there are more SSH sessions than this. */
const SEARCH_FROM = 8;

/** "Via session": a saved SSH session a database / file / remote desktop session goes through. */
export const ViaSessionPicker: React.FC<Props> = ({ sessions, value, onChange }) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const all = useMemo(() => viaCandidates(sessions), [sessions]);
  const shown = useMemo(() => viaCandidates(sessions, query), [sessions, query]);
  const current = value ? resolveVia(sessions, value) : null;
  const option = (s: SessionConfig) => {
    const target = sshTarget(s);
    const name = viaName(s);
    return `${name}${name !== target ? ` · ${target}` : ""}${s.group ? ` (${s.group.split(">").join(" › ")})` : ""}`;
  };

  return (
    <div className="field node-picker via-picker">
      <span>{t("via.label")}</span>
      <div className="node-picker-row">
        <select className="text-input" value={value} onChange={(e) => onChange(e.target.value)} title={t("via.hint")}>
          <option value="">{t("via.none")}</option>
          {/* The picked session stays listed while the search hides it. */}
          {current?.kind === "ok" && !shown.some((s) => s.id === value) && <option value={value}>{option(current.session)}</option>}
          {current?.kind === "missing" && <option value={value}>{t("via.missing")}</option>}
          {current?.kind === "notSsh" && <option value={value}>{t("via.notSsh", { name: viaName(current.session) })}</option>}
          {shown.map((s) => (
            <option key={s.id} value={s.id}>
              {option(s)}
            </option>
          ))}
          {!all.length && <option disabled>{t("via.empty")}</option>}
          {all.length > 0 && !shown.length && <option disabled>{t("via.noMatch")}</option>}
        </select>
        {all.length > SEARCH_FROM && (
          <input className="text-input via-search" type="search" placeholder={t("via.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
        )}
      </div>
      {value && <span className="adv-hint">{t("via.hint")}</span>}
    </div>
  );
};
