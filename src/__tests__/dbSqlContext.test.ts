import { EditorState } from "@codemirror/state";
import { MSSQL, MySQL, PostgreSQL, SQLite, sql } from "@codemirror/lang-sql";
import { describe, expect, it } from "vitest";
import { sqlCatalog } from "../utils/dbSqlContext";

const users = { name: "admin_user", kind: "table", parent: "app", columns: ["id", "username", "created_at", "order"] };
const roles = { name: "roles", kind: "view", parent: "app", columns: ["id", "title"] };

function query(text: string, dialect = MySQL) {
  const catalog = sqlCatalog([users, roles], "main", dialect === PostgreSQL);
  const pos = text.indexOf("|");
  const state = EditorState.create({ doc: text.replace("|", ""), extensions: sql({ dialect }) });
  return {
    target: () => catalog.target(state, pos, -1),
    complete: () => catalog.columns(state, pos, false),
  };
}

describe("SQL editor references", () => {
  it.each([MySQL, PostgreSQL, MSSQL, SQLite])("finds a column even when the dialect treats id as a keyword", dialect => {
    expect(query("SELECT i|d FROM admin_user", dialect).target()).toMatchObject({ table: users, column: "id" });
  });

  it("resolves quoted table names and schema-qualified views", () => {
    expect(query("select * from `app`.`admin_|user`").target()).toEqual({ table: users, from: 20, to: 32 });
    expect(query('SELECT * FROM "app"."ro|les"', PostgreSQL).target()?.table).toBe(roles);
    expect(query("SELECT * FROM [main].[app].[ro|les]", MSSQL).target()?.table).toBe(roles);
    expect(query("SELECT `ord|er` FROM admin_user").target()?.column).toBe("order");
    expect(query("SELECT * FROM other.admin_|user").target()).toBeNull();
    expect(query("SELECT * FROM other.app.ro|les", MSSQL).target()).toBeNull();
  });

  it("resolves aliases and rejects ambiguous columns", () => {
    const join = " FROM admin_user AS u JOIN roles r ON u.id = r.id";
    expect(query("SELECT count(u.i|d)" + join).target()).toMatchObject({ table: users, column: "id" });
    expect(query("SELECT i|d" + join).target()).toBeNull();
    expect(query("SELECT ti|tle" + join).target()?.table).toBe(roles);
    expect(query("SELECT x.i|d" + join).target()).toBeNull();
    expect(query("SELECT 1" + join + " WHERE r.i|d = 3").target()?.table).toBe(roles);
    expect(query("SELECT i|d FROM admin_user, roles").target()).toBeNull();
    expect(query("SELECT i|d FROM admin_user JOIN unknown_table x").target()).toBeNull();
  });

  it("preserves PostgreSQL quoted names and folds unquoted names", () => {
    expect(query("SELECT I|D FROM ADMIN_USER", PostgreSQL).target()?.column).toBe("id");
    expect(query('SELECT "I|D" FROM admin_user', PostgreSQL).target()).toBeNull();
    expect(query('SELECT * FROM "Admin_|User"', PostgreSQL).target()).toBeNull();
    expect(query('SELECT * FROM "App".admin_|user', PostgreSQL).target()).toBeNull();
  });

  it("limits lookup to the current query, including subqueries and set operations", () => {
    expect(query("select id from roles; select i|d from admin_user").target()?.table).toBe(users);
    expect(query("select id from roles union all select i|d from admin_user").target()?.table).toBe(users);
    expect(query("select i|d from roles where exists (select id from admin_user)").target()?.table).toBe(roles);
    expect(query("select id from roles where exists (select i|d from admin_user)").target()?.table).toBe(users);
    expect(query("with roles as (select id from admin_user) select * from ro|les").target()).toBeNull();
  });

  it("ignores literal text, aliases and comments", () => {
    expect(query("select 'from ro|les' from admin_user").target()).toBeNull();
    expect(query("select 1 /* from ro|les */ from admin_user").target()).toBeNull();
    expect(query("select 1 from admin_user -- ro|les").target()).toBeNull();
    expect(query("select 1 as i|d from admin_user").target()).toBeNull();
    expect(query("select 1 from admin_user i|d").target()).toBeNull();
  });
});

describe("SQL editor completion", () => {
  it.each(["select id,| from admin_user", "select id,  | from admin_user", "select id,\n  us| from admin_user"])("looks ahead to FROM in %s", text => {
    expect(query(text).complete()?.refs.map(r => r.table)).toEqual([users]);
  });
  it("restricts a qualified prefix to the corresponding table", () => {
    const text = "select r.ti| from admin_user u join roles r on u.id=r.id";
    expect(query(text).complete()).toMatchObject({ qualified: true, from: 9, refs: [{ table: roles }] });
    expect(query(text.replace("ti|", "|")).complete()?.refs[0].table).toBe(roles);
  });
  it.each(["select id from admin_u|ser", "select 'id,|' from admin_user", "select /* id,| */ 1 from admin_user", "select id,| from other.roles"])("skips non-column contexts in %s", text => {
    expect(query(text).complete()).toBeNull();
  });
});
