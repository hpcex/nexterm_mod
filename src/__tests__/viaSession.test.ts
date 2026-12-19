import { describe, expect, it } from "vitest";
import type { SessionConfig } from "../types/domain";
import {
  clearViaReferences,
  referrerList,
  removeSessions,
  resolveVia,
  sshTarget,
  takesVia,
  viaCandidates,
  viaName,
  viaOf,
  viaReferrers,
} from "../utils/viaSession";
import { viaResources } from "../i18n.via";
import { connReason } from "../utils/dbConnError";

const make = (id: string, p: Partial<SessionConfig> = {}): SessionConfig => ({
  id,
  label: id,
  group: "",
  protocol: "ssh",
  host: `${id}.lan`,
  port: 22,
  username: "ops",
  authType: "password",
  term: "xterm-256color",
  keepAliveSecs: 60,
  ...p,
});

const bastion = make("bastion", { group: "prod", host: "10.0.0.1" });
const web = make("web", { group: "prod>web", label: "Web 01" });
const lab = make("lab", { label: "", host: "192.168.1.9", port: 2222, username: "root" });
const pg = make("pg", { protocol: "database", db: { engine: "postgres", variant: "", database: "", options: null } as SessionConfig["db"], via: "bastion" });
const files = make("files", { protocol: "files", via: "bastion" });
const rdp = make("rdp", { protocol: "rdp", via: "web" });
const telnet = make("telnet", { protocol: "telnet" });

describe("which sessions go through a saved SSH session", () => {
  it("are databases (not SQLite), file and remote desktop sessions", () => {
    expect(["database", "files", "rdp", "vnc"].every((p) => takesVia(p as SessionConfig["protocol"]))).toBe(true);
    expect(takesVia("database", "postgres")).toBe(true);
    expect(takesVia("database", "SQLite")).toBe(false);
    expect(["ssh", "telnet", "tcp", "serial", "powershell", "adb"].some((p) => takesVia(p as SessionConfig["protocol"]))).toBe(false);
  });

  it("reads the reference only where it applies", () => {
    expect(viaOf(pg)).toBe("bastion");
    expect(viaOf({ ...pg, via: "  " })).toBeUndefined();
    expect(viaOf({ ...telnet, via: "bastion" })).toBeUndefined();
    expect(viaOf({ ...pg, db: { ...pg.db!, engine: "sqlite" } })).toBeUndefined();
  });
});

describe("the via session picker", () => {
  const all = [pg, web, telnet, lab, bastion, files];

  it("lists SSH sessions by group, then name", () => {
    expect(viaCandidates(all).map((s) => s.id)).toEqual(["lab", "bastion", "web"]);
  });

  it("finds them by any part of their name, group or address", () => {
    expect(viaCandidates(all, "prod").map((s) => s.id)).toEqual(["bastion", "web"]);
    expect(viaCandidates(all, "WEB 01").map((s) => s.id)).toEqual(["web"]);
    expect(viaCandidates(all, "root 192.168").map((s) => s.id)).toEqual(["lab"]);
    expect(viaCandidates(all, "nothing")).toEqual([]);
  });

  it("names a session by its label, else its address", () => {
    expect(viaName(web)).toBe("Web 01");
    expect(viaName(lab)).toBe("root@192.168.1.9:2222");
    expect(sshTarget(bastion)).toBe("ops@10.0.0.1");
  });

  it("tells a deleted or changed target apart", () => {
    expect(resolveVia(all, "bastion")).toEqual({ kind: "ok", session: bastion });
    expect(resolveVia(all, "gone")).toEqual({ kind: "missing" });
    expect(resolveVia(all, "telnet")).toMatchObject({ kind: "notSsh" });
  });
});

describe("deleting an SSH session others go through", () => {
  const all = [bastion, web, pg, files, rdp, telnet];

  it("lists the sessions that lose their route", () => {
    expect(viaReferrers(all, ["bastion"]).map((s) => s.id)).toEqual(["pg", "files"]);
    expect(viaReferrers(all, new Set(["bastion", "web"])).map((s) => s.id)).toEqual(["pg", "files", "rdp"]);
    // Deleted together: nothing to clear on them.
    expect(viaReferrers(all, ["bastion", "pg", "files"])).toEqual([]);
    expect(viaReferrers(all, ["telnet"])).toEqual([]);
  });

  it("clears their reference and keeps everything else", () => {
    const next = removeSessions(all, ["bastion"]);
    expect(next.map((s) => s.id)).toEqual(["web", "pg", "files", "rdp", "telnet"]);
    expect(next.find((s) => s.id === "pg")).not.toHaveProperty("via");
    expect(next.find((s) => s.id === "pg")!.db).toEqual(pg.db);
    expect(next.find((s) => s.id === "rdp")!.via).toBe("web");
    // Untouched sessions are the same objects.
    expect(next.find((s) => s.id === "web")).toBe(web);
  });

  it("leaves the list alone when nothing refers to the removed sessions", () => {
    expect(clearViaReferences(all, ["telnet"])).toBe(all);
    expect(clearViaReferences(all, [])).toBe(all);
  });

  it("names the sessions for the confirmation", () => {
    const list = referrerList([pg, make("x", { group: "a>b" })]);
    expect(list).toBe("pg\nx  (a › b)");
    const many = Array.from({ length: 15 }, (_, i) => make(`s${i}`));
    expect(referrerList(many, 12).split("\n")).toHaveLength(13);
    expect(referrerList(many, 12).endsWith("… +3")).toBe(true);
  });
});

it("blames the via session, not this server's login, when it fails", () => {
  expect(connReason("经由的会话不存在或已删除，请在会话设置里重新选择")).toBe("via");
  expect(connReason("登录经由的会话「prod」失败（先在窗格中打开这个会话，就会复用它的连接）: 用户 'ops' 身份验证失败：密码错误")).toBe("via");
  expect(connReason("用户 'ops' 身份验证失败：密码错误")).toBe("auth");
});

it("has the same via strings in both languages", () => {
  const keys = (o: object, prefix = ""): string[] =>
    Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v as object, `${prefix}${k}/`) : [`${prefix}${k.replace(/_(one|other)$/, "")}`]));
  const set = (o: object) => [...new Set(keys(o))].sort();
  expect(set(viaResources["en-US"])).toEqual(set(viaResources["zh-CN"]));
});
