import { describe, expect, it } from "vitest";
import { getIn, sameJson, setIn, setList, stableStringify } from "../utils/apiJson";
import { looksLikeCurl, paramsFromUrl, parseQuery, pathParamNames, splitUrl, stringifyQuery, urlWithParams, type ApiParam } from "../utils/apiUrl";
import { applyVarCompletion, buildVarIndex, completeVars, DYNAMIC_NAMES, lookupVar, tokenizeVars, varQueryAt } from "../utils/apiVars";
import { authFields, authForKind, authKind, inheritedAuth } from "../utils/apiAuth";
import { activeBody, addVariant, bodyMode, collectionAbsolute, collectionRelative, removeVariant, selectVariant, switchBodyMode, withActiveBody, type BodyVariant } from "../utils/apiBody";
import { bodyKind, charsetOf, decodeText, formatBytes, formatMs, hexRows, jsonFilter, parseSetCookie, responseCookies, statusClass, timingBars } from "../utils/apiResponse";
import { dropPositionAt, dropTarget, filterTree, findNode, folderChain, parentPath, remapPath } from "../utils/apiTree";
import { curlBash, shellQuote } from "../components/api/exportAdapter";
import type { ApiScopeVars, ApiTreeNode } from "../types/api";
import { actionRows, actionsFromRows, makeExample, typedValue, withScript, withTypedValue } from "../utils/apiDoc";
import { ASSERT_OPERATORS, kvToText, operatorTakesValue, textToKv } from "../utils/apiKv";
import { routePatch, sessionRoute } from "../utils/apiSession";

describe("api json edits", () => {
  it("sets and deletes nested values without touching the original", () => {
    const doc = { http: { method: "GET", headers: [{ name: "a", value: "1" }] } };
    const next = setIn(doc, ["http", "url"], "https://x");
    expect(next.http).toEqual({ method: "GET", headers: [{ name: "a", value: "1" }], url: "https://x" });
    expect(doc.http).not.toHaveProperty("url");
    expect(setIn(next, ["http", "url"], undefined).http).not.toHaveProperty("url");
    expect(getIn(next, ["http", "headers", 0, "name"])).toBe("a");
    expect(setIn({}, ["runtime", "assertions"], [])).toEqual({ runtime: { assertions: [] } });
    expect(setList({ runtime: { assertions: [1] } }, ["runtime", "assertions"], [])).toEqual({ runtime: {} });
  });

  it("compares documents regardless of key order and undefined keys", () => {
    expect(stableStringify({ b: 1, a: [1, { d: 2, c: undefined }] })).toBe('{"a":[1,{"d":2}],"b":1}');
    expect(sameJson({ a: 1, b: { c: [1] } }, { b: { c: [1] }, a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(sameJson({ a: "1" }, { a: 1 })).toBe(false);
  });
});

describe("api url and params", () => {
  it("splits the url", () => {
    expect(splitUrl("https://x/a?b=1&c#frag")).toEqual({ base: "https://x/a", query: "b=1&c", hash: "frag" });
    expect(splitUrl("https://x/a#f?not")).toEqual({ base: "https://x/a", query: null, hash: "f?not" });
    expect(parseQuery("a=1&b=&c&=x&d=e=f")).toEqual([
      { name: "a", value: "1" },
      { name: "b", value: "" },
      { name: "c", value: "" },
      { name: "d", value: "e=f" },
    ]);
    expect(stringifyQuery([{ name: "a", value: "1" }, { name: "c", value: "" }, { name: " ", value: "x" }])).toBe("a=1&c");
  });

  it("finds path params", () => {
    expect(pathParamNames("{{base}}/users/:id/posts/:postId?x=:no")).toEqual(["id", "postId"]);
    expect(pathParamNames("https://host:8080/:a/:a")).toEqual(["a"]);
    expect(pathParamNames("http://x/:")).toEqual([]);
  });

  it("keeps the params in step with the url", () => {
    const params: ApiParam[] = [
      { name: "q", value: "old", type: "query", description: "search" },
      { name: "off", value: "1", type: "query", disabled: true },
      { name: "id", value: "42", type: "path" },
    ];
    const next = paramsFromUrl("{{base}}/users/:id/:tab?q={{term}}&page=2", params);
    expect(next).toEqual([
      { name: "q", value: "{{term}}", type: "query", description: "search" },
      { name: "page", value: "2", type: "query" },
      { name: "off", value: "1", type: "query", disabled: true },
      { name: "id", value: "42", type: "path" },
      { name: "tab", value: "", type: "path" },
    ]);
    expect(urlWithParams("{{base}}/users?q=1#top", next)).toBe("{{base}}/users?q={{term}}&page=2#top");
    expect(urlWithParams("https://x/?a=1", [])).toBe("https://x/");
    expect(looksLikeCurl("  curl -X POST https://x")).toBe(true);
    expect(looksLikeCurl("https://curl.se")).toBe(false);
  });
});

describe("api variables", () => {
  const scopes: ApiScopeVars[] = [
    { scope: "global", vars: [{ name: "host", value: "global.example", secret: false }] },
    { scope: "environment", vars: [{ name: "host", value: "env.example", secret: false }, { name: "token", value: null, secret: true }] },
    { scope: "request", vars: [{ name: "user", value: { name: "ann", tags: ["a", "b"] }, secret: false }] },
    { scope: "runtime", vars: [{ name: "json", value: '{"id":7}', secret: false }] },
    { scope: "processEnv", vars: [{ name: "API_KEY", value: "k", secret: false }] },
  ];
  const index = buildVarIndex(scopes);

  it("tokenizes placeholders", () => {
    expect(tokenizeVars("a{{ b }}c{{}}{{d}}")).toEqual([
      { text: "a", start: 0, end: 1 },
      { text: "{{ b }}", start: 1, end: 8, name: "b" },
      { text: "c{{}}", start: 8, end: 13 },
      { text: "{{d}}", start: 13, end: 18, name: "d" },
    ]);
  });

  it("looks names up like the backend", () => {
    expect(lookupVar(index, "host")).toEqual({ status: "defined", scope: "environment", value: "env.example" });
    expect(lookupVar(index, "token")).toEqual({ status: "secret", scope: "environment" });
    expect(lookupVar(index, "user.tags[1]")).toEqual({ status: "defined", scope: "request", value: "b" });
    expect(lookupVar(index, "json.id")).toEqual({ status: "defined", scope: "runtime", value: 7 });
    expect(lookupVar(index, "$randomInt").status).toBe("dynamic");
    expect(lookupVar(index, "$nope").status).toBe("unknown");
    expect(lookupVar(index, "process.env.API_KEY")).toEqual({ status: "defined", scope: "processEnv", value: "k" });
    expect(lookupVar(index, "process.env.PATH").status).toBe("process");
    expect(lookupVar(index, "missing").status).toBe("unknown");
    expect(DYNAMIC_NAMES).toContain("randomFirstName");
  });

  it("completes names", () => {
    expect(completeVars(index, "ho").map((c) => c.name)[0]).toBe("host");
    expect(completeVars(index, "$randomI").map((c) => c.name)).toEqual(expect.arrayContaining(["$randomInt", "$randomIP"]));
    expect(varQueryAt("{{base}}/a/{{us", 15)).toEqual({ from: 13, query: "us" });
    expect(varQueryAt("{{base}}/a", 10)).toBeNull();
    expect(applyVarCompletion("x {{us", 2 + 2, 6, "user")).toEqual({ text: "x {{user}}", cursor: 10 });
    expect(applyVarCompletion("{{us}}/a", 2, 4, "user")).toEqual({ text: "{{user}}/a", cursor: 8 });
    expect(applyVarCompletion("{{u/a", 2, 3, "user")).toEqual({ text: "{{user}}/a", cursor: 8 });
  });
});

describe("api auth forms", () => {
  it("maps kinds to OpenCollection values", () => {
    expect(authKind(undefined)).toBe("none");
    expect(authKind("inherit")).toBe("inherit");
    expect(authKind({ type: "oauth2", flow: "implicit" })).toBe("oauth2");
    expect(authKind({ type: "weird" })).toBe("none");
    expect(authForKind("none", { type: "basic" })).toBeUndefined();
    expect(authForKind("inherit", undefined)).toBe("inherit");
    expect(authForKind("digest", { type: "basic", username: "u", password: "p" })).toEqual({ type: "digest", username: "u", password: "p" });
    expect(authForKind("oauth2", undefined)).toEqual({ type: "oauth2", flow: "client_credentials" });
    const same = { type: "bearer", token: "t" };
    expect(authForKind("bearer", same)).toBe(same);
  });

  it("edits fields at Bruno's paths and keeps unknown ones", () => {
    let a: Record<string, unknown> = { type: "oauth2", flow: "authorization_code", custom: 1 };
    const field = (key: string) => authFields(a).find((f) => f.key === key)!;
    a = field("clientId").set(a, "cid");
    a = field("pkce").set(a, true);
    a = field("tokenPlacement").set(a, "query");
    a = field("tokenPlacementValue").set(a, "token");
    a = field("autoFetchToken").set(a, true);
    expect(a).toEqual({
      type: "oauth2",
      flow: "authorization_code",
      custom: 1,
      credentials: { clientId: "cid" },
      pkce: {},
      tokenConfig: { placement: { query: "token" } },
      settings: { autoFetchToken: true },
    });
    expect(field("pkceMethod").get(a)).toBe("S256");
    a = field("pkce").set(a, false);
    expect(a.pkce).toEqual({ disabled: true });
    expect(field("pkceMethod").when!(a)).toBe(false);
    a = field("clientId").set(a, "");
    expect(a.credentials).toEqual({});
    expect(authFields({ type: "oauth2", flow: "implicit" }).some((f) => f.key === "clientSecret")).toBe(false);
    expect(authFields({ type: "oauth2", flow: "resource_owner_password_credentials" }).map((f) => f.key)).toContain("password");
  });

  it("keeps the oauth1 private key shape and api key placement", () => {
    let a: Record<string, unknown> = { type: "oauth1", signatureMethod: "RSA-SHA256" };
    const field = (key: string) => authFields(a).find((f) => f.key === key)!;
    a = field("privateKey").set(a, "-----BEGIN");
    expect(a.privateKey).toEqual({ type: "text", value: "-----BEGIN" });
    a = field("privateKeyType").set(a, "file");
    expect(a.privateKey).toEqual({ type: "file", value: "-----BEGIN" });
    const k = authFields({ type: "apikey" }).find((f) => f.key === "placement")!;
    expect(k.options!.map((o) => o.value)).toEqual(["header", "query"]);
    const n = authFields({ type: "akamai-edgegrid" }).find((f) => f.key === "maxBodySize")!;
    expect(n.set({ type: "akamai-edgegrid" }, "128")).toEqual({ type: "akamai-edgegrid", maxBodySize: 128 });
  });

  it("tells where an inherited auth comes from", () => {
    const coll = { kind: "collection" as const, path: "", name: "c", auth: { type: "bearer", token: "x" } };
    expect(inheritedAuth([coll]).from).toBe(coll);
    const plain = { kind: "folder" as const, path: "a", name: "a", auth: undefined, hasFile: false };
    expect(inheritedAuth([coll, plain]).from).toBe(coll);
    const inherit = { kind: "folder" as const, path: "a", name: "a", auth: "inherit", hasFile: true };
    expect(inheritedAuth([coll, inherit]).from).toBe(coll);
    // A folder.yml without auth means none (it stops the collection's auth).
    const none = { kind: "folder" as const, path: "b", name: "b", auth: undefined, hasFile: true };
    expect(inheritedAuth([coll, none])).toEqual({ from: none, auth: undefined });
  });
});

describe("api bodies", () => {
  it("switches modes and brings stashed bodies back", () => {
    const json = { type: "json", data: '{"a":1}' };
    let r = switchBodyMode(json, "text", {});
    expect(r.body).toEqual({ type: "text", data: '{"a":1}' });
    r = switchBodyMode(r.body, "form-urlencoded", r.stash);
    expect(r.body).toEqual({ type: "form-urlencoded", data: [] });
    r = switchBodyMode(r.body, "json", r.stash);
    expect(r.body).toBe(json);
    expect(switchBodyMode(json, "none", {}).body).toBeUndefined();
    const multi = { type: "multipart-form", data: [{ name: "f", type: "file", value: ["a.png"] }, { name: "t", type: "text", value: "x", contentType: "text/plain" }] };
    expect(switchBodyMode(multi, "form-urlencoded", {}).body).toEqual({ type: "form-urlencoded", data: [{ name: "t", value: "x" }] });
    expect(bodyMode(undefined)).toBe("none");
  });

  it("edits the selected variant", () => {
    const variants = addVariant({ type: "json", data: "{}" }, "Second");
    expect(variants.map((v) => [v.title, v.selected])).toEqual([["Default", false], ["Second", true]]);
    const edited = withActiveBody(variants, { type: "json", data: "[1]" }) as BodyVariant[];
    expect(edited[1].body).toEqual({ type: "json", data: "[1]" });
    expect(edited[0].body).toEqual({ type: "json", data: "{}" });
    expect(activeBody(selectVariant(edited, 0))).toEqual({ type: "json", data: "{}" });
    expect(removeVariant(edited, 0)).toEqual({ type: "json", data: "[1]" });
    expect(activeBody([{ title: "a", body: { type: "text", data: "x" } }])).toEqual({ type: "text", data: "x" });
  });

  it("stores files relative to the collection", () => {
    expect(collectionRelative("D:\\repo\\api", "D:\\Repo\\api\\files\\a.png")).toBe("files/a.png");
    expect(collectionRelative("D:\\repo\\api", "E:\\x.png")).toBe("E:\\x.png");
    expect(collectionAbsolute("D:\\repo\\api\\", "files/a.png")).toBe("D:\\repo\\api\\files\\a.png");
    expect(collectionAbsolute("D:\\repo", "E:\\x.png")).toBe("E:\\x.png");
  });
});

describe("api responses", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it("sniffs content", () => {
    expect(bodyKind("application/problem+json; charset=utf-8", enc("{}"))).toBe("json");
    expect(bodyKind("text/html", enc("<p>"))).toBe("html");
    expect(bodyKind("application/atom+xml", enc("<a/>"))).toBe("xml");
    expect(bodyKind(undefined, enc('  [{"a":1}]'))).toBe("json");
    expect(bodyKind("", enc("<!DOCTYPE html><html>"))).toBe("html");
    expect(bodyKind("application/octet-stream", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]))).toBe("image");
    expect(bodyKind("application/octet-stream", new Uint8Array([1, 2, 0, 4]))).toBe("binary");
    expect(bodyKind("text/plain", new Uint8Array())).toBe("empty");
    expect(bodyKind(undefined, enc("hello"))).toBe("text");
  });

  it("decodes in the declared charset", () => {
    expect(charsetOf('text/html; charset="GBK"')).toBe("gbk");
    expect(charsetOf("text/html")).toBeUndefined();
    expect(decodeText(new Uint8Array([0xc4, 0xe3]), "gbk")).toBe("你");
    expect(decodeText(enc("ok"), "no-such-charset")).toBe("ok");
  });

  it("formats numbers", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.00 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MB");
    expect(formatMs(0.5)).toBe("0.50 ms");
    expect(formatMs(12.4)).toBe("12 ms");
    expect(formatMs(1500)).toBe("1.50 s");
    expect(statusClass(204)).toBe("ok");
    expect(statusClass(302)).toBe("redirect");
    expect(statusClass(503)).toBe("server");
  });

  it("parses cookies", () => {
    expect(parseSetCookie("sid=abc; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60")).toEqual({
      name: "sid",
      value: "abc",
      path: "/",
      maxAge: "60",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      partitioned: false,
    });
    expect(parseSetCookie("broken")).toBeNull();
    expect(responseCookies([["Set-Cookie", "a=1"], ["content-type", "x"], ["set-cookie", "b=2; Domain=.x.com"]]).map((c) => c.name)).toEqual(["a", "b"]);
  });

  it("lays out the timing bar", () => {
    const bars = timingBars({ dnsMs: 10, connectMs: 20, tlsMs: undefined, sendMs: 0, waitMs: 50, downloadMs: 20, totalMs: 100 });
    expect(bars.map((b) => [b.phase, b.left, b.width])).toEqual([
      ["dns", 0, 10],
      ["connect", 10, 20],
      ["send", 30, 0],
      ["wait", 30, 50],
      ["download", 80, 20],
    ]);
    expect(timingBars({ sendMs: 5, waitMs: 5, downloadMs: 0, totalMs: 10 }, 20)[1]).toMatchObject({ left: 25, width: 25 });
  });

  it("dumps hex", () => {
    const rows = hexRows(enc("ABCDEFGHIJKLMNOPQ\n"), 16);
    expect(rows[0]).toEqual({ offset: "00000010", hex: "41 42 43 44 45 46 47 48  49 4a 4b 4c 4d 4e 4f 50", ascii: "ABCDEFGHIJKLMNOP" });
    expect(rows[1].ascii).toBe("Q.");
  });

  it("filters JSON", () => {
    const doc = { items: [{ id: 1, tags: ["a"] }, { id: 2, tags: [] }], "a b": { c: true } };
    expect(jsonFilter(doc, "$.items[0].id")).toBe(1);
    expect(jsonFilter(doc, "items[-1].id")).toBe(2);
    expect(jsonFilter(doc, "$.items[*].id")).toEqual([1, 2]);
    expect(jsonFilter(doc, "$..id")).toEqual([1, 2]);
    expect(jsonFilter(doc, "$['a b'].c")).toBe(true);
    expect(jsonFilter(doc, "$.items.length")).toBe(2);
    expect(jsonFilter(doc, "$.nope")).toBeUndefined();
    expect(() => jsonFilter(doc, "$.items[")).toThrow();
  });
});

describe("api tree", () => {
  const tree: ApiTreeNode = {
    kind: "folder",
    path: "",
    name: "c",
    children: [
      { kind: "folder", path: "users", name: "Users", children: [{ kind: "http", path: "users/list.yml", name: "List users", method: "GET", tags: ["smoke"] }] },
      { kind: "folder", path: "orders", name: "Orders", children: [] },
      { kind: "http", path: "ping.yml", name: "Ping", method: "GET" },
      { kind: "http", path: "login.yml", name: "Login", method: "POST" },
    ],
  };

  it("finds and filters", () => {
    expect(findNode(tree, "users/list.yml")?.name).toBe("List users");
    expect(findNode(tree, "")).toBe(tree);
    expect(filterTree(tree, "post")?.children?.map((c) => c.path)).toEqual(["login.yml"]);
    expect(filterTree(tree, "#smoke")?.children?.[0].children?.map((c) => c.path)).toEqual(["users/list.yml"]);
    expect(filterTree(tree, "nothing")?.children).toEqual([]);
    expect(folderChain("a/b/r.yml")).toEqual(["a", "a/b"]);
    expect(parentPath("a/b/r.yml")).toBe("a/b");
    expect(remapPath("users/list.yml", "users", "people")).toBe("people/list.yml");
    expect(remapPath("users2/x.yml", "users", "people")).toBe("users2/x.yml");
  });

  it("computes drop targets among siblings of the same kind", () => {
    const ping = findNode(tree, "ping.yml")!;
    const login = findNode(tree, "login.yml")!;
    const users = findNode(tree, "users")!;
    const orders = findNode(tree, "orders")!;
    expect(dropTarget(tree, login, ping, "before")).toEqual({ parent: "", index: 0 });
    expect(dropTarget(tree, ping, login, "after")).toEqual({ parent: "", index: 1 });
    expect(dropTarget(tree, ping, users, "inside")).toEqual({ parent: "users", index: 1 });
    expect(dropTarget(tree, ping, orders, "before")).toEqual({ parent: "", index: 0 });
    expect(dropTarget(tree, orders, users, "before")).toEqual({ parent: "", index: 0 });
    expect(dropTarget(tree, users, ping, "after")).toEqual({ parent: "", index: 1 });
    expect(dropTarget(tree, users, users, "inside")).toBeNull();
    expect(dropTarget(tree, users, findNode(tree, "users/list.yml")!, "before")).toBeNull();
    expect(dropPositionAt(2, 20, true)).toBe("before");
    expect(dropPositionAt(10, 20, true)).toBe("inside");
    expect(dropPositionAt(12, 20, false)).toBe("after");
  });
});

describe("api snippets", () => {
  it("quotes for bash", () => {
    expect(shellQuote("https://x/a?b=1")).toBe("'https://x/a?b=1'");
    expect(shellQuote("plain-word")).toBe("plain-word");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("writes a curl command", () => {
    expect(
      curlBash({ method: "POST", url: "https://x/api", headers: [{ name: "Content-Type", value: "application/json" }], body: { kind: "text", text: '{"a":"b"}' } })
    ).toBe("curl https://x/api \\\n  -H 'Content-Type: application/json' \\\n  --data-raw '{\"a\":\"b\"}'");
    expect(curlBash({ method: "DELETE", url: "https://x", headers: [], body: { kind: "none" } })).toBe("curl -X DELETE https://x");
    expect(curlBash({ method: "PUT", url: "https://x", headers: [], body: { kind: "multipart", parts: [{ name: "f", filePath: "a b.png" }, { name: "t", value: "v" }] } })).toBe(
      "curl -X PUT https://x \\\n  -F 'f=@a b.png' \\\n  --form-string t=v"
    );
  });
});

describe("api documents", () => {
  it("edits scripts by phase in Bruno's order", () => {
    let s = withScript([], "tests", "test('a', () => {})");
    s = withScript(s, "before-request", "bru.setVar('x', 1)");
    expect(s.map((x) => x.type)).toEqual(["before-request", "tests"]);
    s = withScript(s, "tests", "  ");
    expect(s).toEqual([{ type: "before-request", code: "bru.setVar('x', 1)" }]);
  });

  it("maps post-response variables to set-variable actions", () => {
    const actions = [
      { type: "set-variable", phase: "after-response", selector: { expression: "res.body.id", method: "jsonq" }, variable: { name: "id", scope: "runtime" } },
      { type: "other", keep: true },
    ];
    const rows = actionRows(actions);
    expect(rows).toEqual([{ name: "id", value: "res.body.id", index: 0 }]);
    const next = actionsFromRows(actions, [{ ...rows[0], value: "res.body.uid", disabled: true }, { name: "token", value: "res.headers.token" }]);
    expect(next).toEqual([
      { type: "set-variable", phase: "after-response", selector: { expression: "res.body.uid", method: "jsonq" }, variable: { name: "id", scope: "runtime" }, disabled: true },
      { type: "set-variable", phase: "after-response", selector: { expression: "res.headers.token", method: "jsonq" }, variable: { name: "token", scope: "runtime" } },
      { type: "other", keep: true },
    ]);
  });

  it("keeps typed variable values typed", () => {
    expect(typedValue("x")).toEqual({ text: "x", type: "string", variants: false });
    expect(typedValue({ type: "number", data: "5" })).toEqual({ text: "5", type: "number", variants: false });
    expect(typedValue([{ title: "a", value: "1" }, { title: "b", selected: true, value: { type: "boolean", data: "true" } }])).toEqual({ text: "true", type: "boolean", variants: true });
    expect(withTypedValue("a", "b", "string")).toBe("b");
    expect(withTypedValue("a", "5", "number")).toEqual({ type: "number", data: "5" });
    expect(withTypedValue({ type: "string", data: "a" }, "b", "string")).toEqual({ type: "string", data: "b" });
    expect(withTypedValue([{ title: "a", value: "1" }, { title: "b", value: "2" }], "9", "string")).toEqual([{ title: "a", value: "9" }, { title: "b", value: "2" }]);
  });

  it("makes examples from a response", () => {
    const ex = makeExample(
      "ok",
      { http: { method: "POST", url: "{{base}}/x", headers: [{ name: "a", value: "b" }], body: { type: "json", data: "{}" } } },
      { method: "POST", url: "https://h/x", headers: [], body: { kind: "none" } },
      { status: 201, statusText: "Created", httpVersion: "HTTP/1.1", headers: [["content-type", "application/json"]], timeline: [], totalMs: 1, bodySize: 2, wireSize: 2, unresolved: [], url: "https://h/x", aborted: false, tests: [], assertions: [], logs: [] },
      '{"id":1}',
      "json"
    );
    expect(ex).toEqual({
      name: "ok",
      request: { url: "https://h/x", method: "POST", headers: [{ name: "a", value: "b" }], body: { type: "json", data: "{}" } },
      response: { status: 201, statusText: "Created", headers: [{ name: "content-type", value: "application/json" }], body: { type: "json", data: '{"id":1}' } },
    });
  });
});

describe("api key / value text", () => {
  it("round-trips bulk edit text", () => {
    const rows = [
      { name: "Accept", value: "application/json", description: "d" },
      { name: "X-Off", value: "1", disabled: true },
    ];
    const text = kvToText(rows);
    expect(text).toBe("Accept: application/json\n//X-Off: 1");
    expect(textToKv(`${text}\nX-New:  two words\n\nNoValue`, rows)).toEqual([
      { name: "Accept", value: "application/json", description: "d" },
      { name: "X-Off", value: "1", disabled: true },
      { name: "X-New", value: " two words" },
      { name: "NoValue", value: "" },
    ]);
    expect(operatorTakesValue("eq")).toBe(true);
    expect(operatorTakesValue("between")).toBe(true);
    expect(operatorTakesValue("isEmpty")).toBe(false);
    expect(operatorTakesValue("isArray")).toBe(false);
    expect(ASSERT_OPERATORS).toHaveLength(28);
  });
});

describe("api routes", () => {
  const ssh = [{ id: "s1", label: "prod-bastion", host: "10.0.0.1" }];
  it("describes the session's own route", () => {
    expect(sessionRoute({ via: "s1" }, ssh)).toEqual({ kind: "via", sessionId: "s1", name: "prod-bastion" });
    expect(sessionRoute({ via: "gone" }, ssh)).toEqual({ kind: "via", sessionId: "gone", name: undefined });
    expect(sessionRoute({ jumpHost: { enabled: true, host: " j ", port: 22, username: "u", authType: "password" } })).toEqual({ kind: "jump", host: "j", port: 22 });
    expect(sessionRoute({ node: "1234567890" })).toEqual({ kind: "node", id: "1234567890" });
    expect(sessionRoute({ proxy: { kind: "socks5", host: "p", port: 1080 } })).toEqual({ kind: "proxy", type: "socks5", host: "p", port: 1080 });
    expect(sessionRoute({ proxy: { kind: "none", host: "p", port: 1080 } })).toEqual({ kind: "direct" });
  });

  it("pins a chosen route on the session without dropping other settings", () => {
    const s = { proxy: { kind: "http" as const, host: "p", port: 8080 }, jumpHost: { enabled: true, host: "j", port: 22, username: "u", authType: "password" as const } };
    expect(routePatch({ kind: "via", sessionId: "s1" }, s)).toEqual({
      via: "s1",
      node: null,
      proxy: { kind: "none", host: "p", port: 8080 },
      jumpHost: { enabled: false, host: "j", port: 22, username: "u", authType: "password" },
    });
    expect(routePatch({ kind: "session" }, s)).toBeNull();
    expect(routePatch({ kind: "node", id: "1" }, {})).toEqual({ via: undefined, node: "1", proxy: undefined, jumpHost: undefined });
  });
});
