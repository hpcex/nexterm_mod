import type { ProtocolType, SessionConfig } from "../types/domain";

/**
 * "Via session" (`SessionConfig.via`, Rust `via.rs`): database, file, remote desktop and API
 * sessions reach their server through a saved SSH session. Only SSH sessions can be gone
 * through, and they never go through one themselves, so references cannot loop.
 */

/** Sessions that can go through a saved SSH session (Rust `SessionConfig::via_session`). */
export function takesVia(protocol: ProtocolType, dbEngine?: string): boolean {
  if (protocol === "database") return (dbEngine ?? "").trim().toLowerCase() !== "sqlite";
  return protocol === "files" || protocol === "rdp" || protocol === "vnc" || protocol === "api";
}

/** The session id a session goes through, when it takes one. */
export function viaOf(s: Pick<SessionConfig, "protocol" | "via" | "db">): string | undefined {
  const via = s.via?.trim();
  return via && takesVia(s.protocol, s.db?.engine) ? via : undefined;
}

/** "user@host:port" of an SSH session. */
export function sshTarget(s: Pick<SessionConfig, "host" | "port" | "username">): string {
  const user = s.username.trim();
  return `${user ? `${user}@` : ""}${s.host.trim()}${s.port && s.port !== 22 ? `:${s.port}` : ""}`;
}

/** How a session is named in lists and messages: its label, else its target. */
export function viaName(s: Pick<SessionConfig, "label" | "host" | "port" | "username">): string {
  return s.label.trim() || sshTarget(s);
}

/**
 * The saved SSH sessions to pick from, matching `query` (label, group, host, user name; every
 * word must match), by group then name.
 */
export function viaCandidates(sessions: SessionConfig[], query = ""): SessionConfig[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return sessions
    .filter((s) => s.protocol === "ssh")
    .filter((s) => {
      if (!words.length) return true;
      const text = [s.label, s.group, s.host, s.username, sshTarget(s)].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => (a.group || "").localeCompare(b.group || "", "zh") || viaName(a).localeCompare(viaName(b), "zh"));
}

export type ViaTarget =
  | { kind: "ok"; session: SessionConfig }
  /** Not saved (any more): deleted, or the sync is incomplete. */
  | { kind: "missing" }
  /** Saved, but no longer an SSH session. */
  | { kind: "notSsh"; session: SessionConfig };

/** What `id` refers to among the saved sessions. */
export function resolveVia(sessions: SessionConfig[], id: string): ViaTarget {
  const session = sessions.find((s) => s.id === id);
  if (!session) return { kind: "missing" };
  return session.protocol === "ssh" ? { kind: "ok", session } : { kind: "notSsh", session };
}

const asSet = (ids: Iterable<string>) => (ids instanceof Set ? (ids as Set<string>) : new Set(ids));

const pointsAt = (s: SessionConfig, gone: Set<string>) => {
  const via = s.via?.trim();
  return Boolean(via && gone.has(via));
};

/** Sessions that stay and go through one of the `removed` sessions: they lose their route. */
export function viaReferrers(sessions: SessionConfig[], removed: Iterable<string>): SessionConfig[] {
  const gone = asSet(removed);
  return sessions.filter((s) => !gone.has(s.id) && pointsAt(s, gone));
}

/** `sessions` with `via` dropped where it pointed at a removed session; the same array when none did. */
export function clearViaReferences(sessions: SessionConfig[], removed: Iterable<string>): SessionConfig[] {
  const gone = asSet(removed);
  if (!sessions.some((s) => pointsAt(s, gone))) return sessions;
  return sessions.map((s) => {
    if (!pointsAt(s, gone)) return s;
    const next = { ...s };
    delete next.via;
    return next;
  });
}

/** The sessions left after removing `removed`, with references to them cleared. */
export function removeSessions(sessions: SessionConfig[], removed: Iterable<string>): SessionConfig[] {
  const gone = asSet(removed);
  return clearViaReferences(
    sessions.filter((s) => !gone.has(s.id)),
    gone
  );
}

/** One line per referring session for a confirmation ("name  (group)"), at most `max` then "…". */
export function referrerList(referrers: SessionConfig[], max = 12): string {
  const lines = referrers.slice(0, max).map((s) => (s.group ? `${viaName(s)}  (${s.group.split(">").join(" › ")})` : viaName(s)));
  if (referrers.length > max) lines.push(`… +${referrers.length - max}`);
  return lines.join("\n");
}
