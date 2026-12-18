import { describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";
import type { SessionConfig } from "../types/domain";
import { takeApiDraft } from "../services/apiDrafts";
import { apiDraftSession, apiRouteOf, apiTabLabel, makeServiceLinks, paneViaOf, viaTargetSession } from "../services/serviceLinks";

const t = ((key: string, o?: Record<string, unknown>) =>
  key === "apiLink.tabVia" ? `${o?.base} (via ${o?.name})` : `${key}${o ? JSON.stringify(o) : ""}`) as unknown as TFunction;

const ssh = (id: string, label = "prod"): SessionConfig => ({
  id,
  label,
  group: "",
  protocol: "ssh",
  host: "10.0.0.1",
  port: 22,
  username: "root",
  authType: "password",
  term: "xterm-256color",
  keepAliveSecs: 60,
});

describe("paneViaOf", () => {
  const saved = [ssh("s1", "prod-bastion"), { ...ssh("d1"), protocol: "database" as const }];

  it("names the saved SSH session of a pane", () => {
    expect(paneViaOf(ssh("s1"), saved, "p1")).toEqual({ kind: "ok", via: { id: "s1", name: "prod-bastion" } });
  });

  it("is the pane itself for a quick SSH connection", () => {
    expect(paneViaOf(ssh("quick-1"), saved, "p2")).toEqual({ kind: "unsaved", pane: { paneId: "p2", name: "prod" } });
    expect(apiRouteOf(paneViaOf(ssh("quick-1"), saved, "p2"))).toEqual({ paneId: "p2", name: "prod" });
    expect(apiRouteOf(paneViaOf(ssh("s1"), saved, "p1"))).toEqual({ id: "s1", name: "prod-bastion" });
    expect(apiRouteOf({ kind: "none" })).toBeNull();
  });

  it("is none for other panes", () => {
    expect(paneViaOf({ ...ssh("d1"), protocol: "adb" }, saved, "p3")).toEqual({ kind: "none" });
    expect(paneViaOf(null, saved, "p4")).toEqual({ kind: "none" });
  });
});

describe("session builders", () => {
  const via = { id: "s1", name: "prod" };

  it("labels API tabs", () => {
    expect(apiTabLabel(t, { url: "http://127.0.0.1:3000/" })).toBe("API · 127.0.0.1:3000");
    expect(apiTabLabel(t, { url: "http://127.0.0.1:3000/" }, via)).toBe("API · 127.0.0.1:3000 (via prod)");
    expect(apiTabLabel(t, { item: { http: { url: "https://api.example.com/x" } } })).toBe("API · api.example.com");
  });

  it("builds an API draft session through a session or a node", () => {
    const s = apiDraftSession(t, "api-1", { url: "http://localhost:8080/" }, via);
    expect(s).toMatchObject({ id: "api-1", protocol: "api", api: { drafts: true }, via: "s1", host: "", port: 0, group: "Quick Connect" });
    expect(s.node).toBeUndefined();
    const n = apiDraftSession(t, "api-2", { url: "http://10.0.0.5/" }, null, "1234567890");
    expect(n.node).toBe("1234567890");
    expect(n.via).toBeUndefined();
  });

  it("builds an API draft session through an open SSH pane of a quick connection", () => {
    const s = apiDraftSession(t, "api-3", { url: "http://localhost:3000/" }, { paneId: "pane-9", name: "root@10.0.0.9" }, "1234567890");
    expect(s).toMatchObject({ id: "api-3", protocol: "api", api: { drafts: true, pane: "pane-9" }, label: "API · localhost:3000 (via root@10.0.0.9)" });
    expect(s.via).toBeUndefined();
    expect(s.node).toBeUndefined();
  });

  it("builds an unsaved database session through a session", () => {
    const s = viaTargetSession(t, "db-1", { kind: "db", engine: "postgres", host: "127.0.0.1", port: 5432 }, via);
    expect(s).toMatchObject({
      id: "db-1",
      protocol: "database",
      host: "127.0.0.1",
      port: 5432,
      username: "",
      authType: "password",
      via: "s1",
      label: "PostgreSQL 127.0.0.1:5432 (via prod)",
    });
    expect(s.db).toMatchObject({ engine: "postgres", variant: "" });
    expect(s.password).toBeUndefined();
    const m = viaTargetSession(t, "db-2", { kind: "db", engine: "mysql", variant: "mariadb", host: "::1", port: 3306 }, via);
    expect(m.db).toMatchObject({ engine: "mysql", variant: "mariadb" });
    expect(m.label).toBe("MariaDB [::1]:3306 (via prod)");
  });

  it("builds an unsaved remote desktop session through a session", () => {
    const s = viaTargetSession(t, "rdp-1", { kind: "desktop", protocol: "rdp", host: "127.0.0.1", port: 3389 }, via);
    expect(s).toMatchObject({ protocol: "rdp", host: "127.0.0.1", port: 3389, via: "s1", username: "", label: "RDP 127.0.0.1:3389 (via prod)" });
  });
});

describe("makeServiceLinks", () => {
  const setup = () => {
    const opened: { session: SessionConfig; split?: boolean }[] = [];
    const toast = vi.fn();
    let n = 0;
    const links = makeServiceLinks({
      t,
      sessions: () => [ssh("s1", "prod")],
      paneSession: (paneId) => (paneId === "pane-1" ? ssh("s1") : paneId === "pane-2" ? ssh("quick") : null),
      open: (session, split) => {
        opened.push({ session, split });
        return `pane-${session.id}`;
      },
      newId: (prefix) => `${prefix}-${++n}`,
      toast,
    });
    return { links, opened, toast };
  };

  it("queues the draft under the new session and opens it", () => {
    const { links, opened } = setup();
    const pane = links.openApiDraft({ url: "http://127.0.0.1/" }, { id: "s1", name: "prod" });
    expect(pane).toBe("pane-api-1");
    expect(opened[0].session).toMatchObject({ id: "api-1", protocol: "api", via: "s1" });
    expect(takeApiDraft("api-1")).toEqual({ url: "http://127.0.0.1/" });
    expect(takeApiDraft("api-1")).toBeUndefined();
  });

  it("opens in a split on request", () => {
    const { links, opened } = setup();
    links.openApiDraft({ url: "http://h/" }, null, { split: true, node: "1234567890" });
    expect(opened[0].split).toBe(true);
    expect(opened[0].session.node).toBe("1234567890");
    takeApiDraft(opened[0].session.id);
  });

  it("resolves the pane's session", () => {
    const { links } = setup();
    expect(links.paneVia("pane-1")).toEqual({ kind: "ok", via: { id: "s1", name: "prod" } });
    expect(links.paneVia("pane-2")).toMatchObject({ kind: "unsaved", pane: { paneId: "pane-2" } });
    expect(links.paneVia("nope")).toEqual({ kind: "none" });
  });

  it("imports a curl command into a draft", async () => {
    const { links, opened, toast } = setup();
    await links.openApiCommand("curl -X POST http://localhost:8080/users -H 'Content-Type: application/json' -d '{\"a\":1}'", { id: "s1", name: "prod" });
    expect(opened).toHaveLength(1);
    const draft = takeApiDraft(opened[0].session.id);
    expect(draft?.item).toBeTruthy();
    expect((draft?.item as { http?: { method?: string; url?: string } }).http).toMatchObject({ method: "POST", url: "http://localhost:8080/users" });
    expect(opened[0].session.label).toBe("API · localhost:8080 (via prod)");
    expect(toast).not.toHaveBeenCalled();
  });

  it("reports a command that does not import", async () => {
    const { links, opened, toast } = setup();
    await links.openApiCommand("not a command");
    expect(opened).toHaveLength(0);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("opens database sessions through a session", () => {
    const { links, opened } = setup();
    links.openViaSession({ kind: "db", engine: "redis", host: "127.0.0.1", port: 6379 }, { id: "s1", name: "prod" });
    links.openViaSession({ kind: "desktop", protocol: "vnc", host: "127.0.0.1", port: 5901 }, { id: "s1", name: "prod" });
    expect(opened.map((o) => [o.session.id, o.session.protocol, o.session.via])).toEqual([
      ["db-1", "database", "s1"],
      ["vnc-2", "vnc", "s1"],
    ]);
  });
});
