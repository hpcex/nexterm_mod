import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProtocolType } from "../types/domain";
import { useNodeStore } from "../services/nodes";
import { formatNodeId, groupNodeIdInput, parseNodeId, protocolUsesNode } from "../utils/nodes";

interface Props {
  protocol: ProtocolType;
  /** The database engine (SQLite is a local file). */
  dbEngine?: string;
  /** The session's node ID (bare digits), or null for this computer. */
  value: string | null;
  onChange: (node: string | null) => void;
  /** Why no node can be picked now (another route is chosen, e.g. a via session). */
  disabledReason?: string;
}

const LOCAL = "";
const ENTER = "__enter__";

/** "Via": this computer, a saved node, or a node ID typed in. */
export const NodePicker: React.FC<Props> = ({ protocol, dbEngine, value, onChange, disabledReason }) => {
  const { t } = useTranslation();
  const { nodes, status } = useNodeStore();
  const supported = protocolUsesNode(protocol, dbEngine);
  const label = t(protocol === "api" ? "api.session.node" : "nodes.via");
  const saved = Boolean(value && nodes.some((n) => n.id === value));
  // Typing an ID that is not (yet) a saved node.
  const [typing, setTyping] = useState(Boolean(value && !saved));
  const [typed, setTyped] = useState(value && !saved ? formatNodeId(value) : "");

  if (!supported || disabledReason) {
    // A node saved on a session whose protocol changed is dropped on save (see SessionModal).
    const why = disabledReason ?? t("nodes.viaUnsupported");
    return (
      <label className="field">
        <span>{label}</span>
        <select className="text-input" disabled value={LOCAL} title={why}>
          <option value={LOCAL}>{t("nodes.viaLocal")}</option>
        </select>
        {!disabledReason && <span className="adv-hint">{why}</span>}
      </label>
    );
  }

  const selectValue = typing ? ENTER : value ?? LOCAL;
  const typedId = parseNodeId(typed);

  return (
    <div className="field node-picker">
      <span>{label}</span>
      <div className="node-picker-row">
        <select
          className="text-input"
          aria-label={label}
          value={selectValue}
          onChange={(e) => {
            const v = e.target.value;
            if (v === ENTER) {
              setTyping(true);
              setTyped("");
              onChange(null);
            } else {
              setTyping(false);
              onChange(v || null);
            }
          }}
        >
          <option value={LOCAL}>{t("nodes.viaLocal")}</option>
          {nodes.map((n) => {
            const online = status[n.id]?.online ?? n.online;
            return (
              <option key={n.id} value={n.id}>
                {`${online ? "● " : "○ "}${n.name || formatNodeId(n.id)} (${formatNodeId(n.id)})`}
              </option>
            );
          })}
          {value && !saved && !typing && <option value={value}>{t("nodes.viaUnsaved", { id: formatNodeId(value) })}</option>}
          <option value={ENTER}>{t("nodes.viaEnter")}</option>
        </select>
        {typing && (
          <input
            className="text-input mono node-id-input"
            inputMode="numeric"
            placeholder="123 456 7890"
            autoFocus
            value={typed}
            onChange={(e) => {
              const next = groupNodeIdInput(e.target.value);
              setTyped(next);
              onChange(parseNodeId(next));
            }}
          />
        )}
      </div>
      {typing && typed.replace(/\s/g, "").length === 10 && !typedId && <span className="lock-err">{t("nodes.viaInvalid")}</span>}
      {value && !saved && <span className="adv-hint">{t("nodes.viaHint")}</span>}
    </div>
  );
};
