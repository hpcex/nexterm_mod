import { describe, expect, it } from "vitest";
import collectionV21 from "./fixtures/api/postman-v21.postman_collection.json?raw";
import environment from "./fixtures/api/postman.postman_environment.json?raw";
import globals from "./fixtures/api/postman_globals.json?raw";
import collectionV20 from "./fixtures/api/postman-v20.json?raw";
import brunoReference from "./fixtures/api/postman-v21.bruno.json";
import { postmanFilesToCollection, postmanToCollection } from "../utils/apiImport/postman";
import { postmanScriptToBru, translatePostmanScript } from "../utils/apiImport/scripts/postmanToBru";

type Obj = Record<string, any>;
// Bruno's translator prints scripts with the platform's line endings (the reference was made on Windows).
const lf = <T>(v: T): T => JSON.parse(JSON.stringify(v).replace(/\\r\\n/g, "\\n"));

describe("Postman Collection v2.1", () => {
  const imported = postmanFilesToCollection([
    { path: "orders.postman_collection.json", text: collectionV21 },
    { path: "prod.postman_environment.json", text: environment },
    { path: "globals.json", text: globals },
  ]);

  it("produces the same OpenCollection files as Bruno", () => {
    // postman-v21.bruno.json was generated with @usebruno/converters postmanToBruno +
    // @usebruno/filestore (yml), the code path of Bruno's "Import collection".
    const { name, root, items, environments } = imported;
    expect(lf({ name, root, items, environments })).toEqual(lf(brunoReference));
  });

  it("keeps secret values out of the environment file", () => {
    const prod = imported.environments.find((e) => e.name === "Production")!;
    expect(prod.json.variables).toEqual([
      { name: "baseUrl", value: "https://api.example.com" },
      { secret: true, name: "token" },
      { name: "old_var", value: "x", disabled: true },
    ]);
    expect(JSON.stringify(imported.environments)).not.toContain("s3cr3t-token");
    expect(imported.secrets).toEqual([{ environment: "Production", name: "token", value: "s3cr3t-token" }]);
  });

  it("returns globals separately", () => {
    expect(imported.globals).toEqual([
      { name: "tenant", value: "acme" },
      { name: "apiKey", value: "k-123", secret: true },
    ]);
  });

  it("translates scripts and reports what needs a look", () => {
    const legacy = imported.items.find((i) => i.name === "Legacy script") as Obj;
    expect(legacy.json.runtime.scripts[0].code).toContain("await bru.sendRequest(");
    expect(imported.warnings).toEqual(["Legacy script：pm.sendRequest 已改为 bru.sendRequest，请检查请求参数的格式。"]);
  });

  it("numbers items in source order and renames duplicates like Bruno", () => {
    const users = imported.items[0] as Obj;
    expect(users.items.map((i: Obj) => [i.name, i.json.info.seq])).toEqual([
      ["Get user", 1],
      ["Create user", 2],
      ["Create user_1", 3],
    ]);
    expect(imported.items.map((i) => (i.kind === "folder" ? i.folder!.info : (i.json as Obj).info).seq)).toEqual([1, 2, 3, 4]);
  });

  it("accepts the {collection: ...} envelope of newer exports", () => {
    const wrapped = postmanToCollection({ collection: JSON.parse(collectionV21) });
    expect(wrapped.name).toBe("Orders API");
    expect(wrapped.items).toHaveLength(4);
  });

  it("can keep scripts untranslated", () => {
    const raw = postmanToCollection(JSON.parse(collectionV21), { preserveScripts: true });
    const getUser = (raw.items[0] as Obj).items[0];
    expect(getUser.json.runtime.scripts[0].code).toContain("pm.response.to.have.status(200)");
  });
});

describe("Postman Collection v2.0", () => {
  it("reads object auth, string URLs and string headers", () => {
    const c = postmanToCollection(JSON.parse(collectionV20));
    const login = c.items[0] as Obj;
    expect(login.json.http).toEqual({
      method: "POST",
      url: "https://example.com/login?next=/home",
      headers: [
        { name: "Content-Type", value: "application/json" },
        { name: "X-Trace", value: "abc" },
      ],
      params: [{ name: "next", value: "/home", type: "query" }],
      body: { type: "json", data: '{"user":"a"}' },
      auth: { type: "basic", username: "u", password: "p" },
    });
    expect(c.root.request).toBeUndefined();
  });

  it("rejects other schemas", () => {
    expect(() => postmanToCollection({ info: { name: "x", schema: "https://schema.getpostman.com/json/collection/v1.0.0/collection.json" }, item: [] })).toThrow();
    expect(() => postmanToCollection([1, 2])).toThrow();
  });

  it("maps every Postman auth type", () => {
    const auth = (type: string, values: Obj) => ({ type, [type]: Object.entries(values).map(([key, value]) => ({ key, value })) });
    const col = {
      info: { name: "Auth", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
      item: [
        ["apikey", { key: "X-K", value: "v", in: "query" }],
        ["digest", { username: "u", password: "p" }],
        ["ntlm", { username: "u", password: "p", domain: "D", workstation: "W" }],
        ["awsv4", { accessKey: "A", secretKey: "S", region: "eu", service: "s3" }],
        ["oauth1", { consumerKey: "ck", consumerSecret: "cs", token: "t", tokenSecret: "ts", signatureMethod: "HMAC-SHA256", addParamsToHeader: false }],
        ["oauth2", { grant_type: "authorization_code_with_pkce", accessTokenUrl: "https://a/token", authUrl: "https://a/auth", clientId: "id", redirect_uri: "http://cb", scope: "read" }],
        ["edgegrid", { accessToken: "at", clientToken: "ct", clientSecret: "cs", baseURL: "https://akamai", maxBodySize: "1024" }],
      ].map(([type, values], i) => ({ name: `r${i}`, request: { method: "GET", url: "https://x", auth: auth(type as string, values as Obj) } })),
    };
    const items = postmanToCollection(col).items.map((i) => (i as Obj).json.http.auth);
    expect(items[0]).toEqual({ type: "apikey", key: "X-K", value: "v", placement: "query" });
    expect(items[1]).toEqual({ type: "digest", username: "u", password: "p" });
    expect(items[2]).toEqual({ type: "ntlm", username: "u", password: "p", domain: "D" });
    expect(items[3]).toEqual({ type: "awsv4", accessKeyId: "A", secretAccessKey: "S", sessionToken: "", service: "s3", region: "eu", profileName: "" });
    expect(items[4]).toMatchObject({ type: "oauth1", consumerKey: "ck", accessToken: "t", accessTokenSecret: "ts", signatureMethod: "HMAC-SHA256", placement: "query", version: "1.0" });
    expect(items[5]).toEqual({
      type: "oauth2",
      flow: "authorization_code",
      authorizationUrl: "https://a/auth",
      accessTokenUrl: "https://a/token",
      callbackUrl: "http://cb",
      credentials: { clientId: "id", placement: "basic_auth_header" },
      scope: "read",
      pkce: {},
      tokenConfig: { placement: { header: "Bearer" }, source: "access_token" },
    });
    expect(items[6]).toEqual({ type: "akamai-edgegrid", accessToken: "at", clientToken: "ct", clientSecret: "cs", nonce: "", timestamp: "", baseURL: "https://akamai", headersToSign: "", maxBodySize: 1024 });
  });
});

describe("Postman script translation", () => {
  const t = (code: string) => translatePostmanScript(code).code;

  it("translates variables, tests and responses", () => {
    expect(t('pm.environment.set("a", pm.variables.get("b"));')).toBe('bru.setEnvVar("a", bru.getVar("b"));');
    expect(t("pm.test('ok', () => pm.expect(pm.response.code).to.eql(200));")).toBe("test('ok', () => expect(res.getStatus()).to.eql(200));");
    expect(t("const body = pm.response.json(); pm.globals.set('id', body.id);")).toBe("const body = res.getBody(); bru.setGlobalEnvVar('id', body.id);");
    expect(t("pm.response.to.have.status(201);")).toBe("expect(res.getStatus()).to.equal(201);");
    expect(t("pm.response.to.not.have.status(500);")).toBe("expect(res.getStatus()).to.not.equal(500);");
    expect(t("pm.response.to.be.ok;")).toBe("expect(res.getStatus()).to.be.within(200, 299);");
    expect(t("pm.response.to.be.notFound;")).toBe("expect(res.getStatus()).to.equal(404);");
    expect(t("pm.response.to.have.header('Content-Type');")).toBe("expect(res.getHeaders()).to.have.property('Content-Type'.toLowerCase());");
    expect(t("pm.response.to.have.jsonBody('a.b');")).toBe("expect(res.getBody()).to.have.jsonBody('a.b');");
    expect(t("var t = pm.response.text();")).toBe("var t = JSON.stringify(res.getBody());");
    expect(t("pm.request.headers.add({ key: 'X-A', value: v });")).toBe("req.setHeader('X-A', v);");
    expect(t("if (pm.environment.has('x')) {}")).toBe("if (bru.getEnvVar('x') !== undefined && bru.getEnvVar('x') !== null) {}");
    expect(t("pm.setNextRequest(null); pm.execution.setNextRequest('Next');")).toBe("bru.runner.stopExecution(); bru.runner.setNextRequest('Next');");
    expect(t("pm.cookies.jar().get(url, 'sid', cb);")).toBe("bru.cookies.jar().getCookie(url, 'sid', cb);");
    expect(t("const n = pm.info.requestName; const i = pm.info.iteration;")).toBe("const n = req.getName(); const i = bru.runner.iterationIndex;");
  });

  it("translates legacy postman.* and tests[]", () => {
    expect(t('postman.setEnvironmentVariable("k", responseCode.code);')).toBe('bru.setEnvVar("k", res.getStatus());');
    expect(t('var d = JSON.parse(responseBody);\ntests["has id"] = d.id !== undefined;')).toBe(
      'var d = res.getBody();\ntest("has id", function() {\n  expect(Boolean(d.id !== undefined)).to.be.true;\n});',
    );
    expect(t("var responseBody = 1; console.log(responseBody);")).toBe("var responseBody = 1; console.log(responseBody);");
  });

  it("inlines aliases of the Postman API", () => {
    expect(t("const env = pm.environment;\nenv.set('a', 1);\nconsole.log(env.get('a'));")).toBe("bru.setEnvVar('a', 1);\nconsole.log(bru.getEnvVar('a'));");
  });

  it("leaves strings, comments and unrelated members alone", () => {
    const code = "// pm.environment.get('x')\nconst s = 'pm.environment.get(\"x\")';\nobj.pm.environment.get('y');";
    expect(t(code)).toBe(code);
  });

  it("translates inside template literals and nested calls", () => {
    expect(t("console.log(`id=${pm.environment.get('id')}`);")).toBe("console.log(`id=${bru.getEnvVar('id')}`);");
    expect(t("pm.expect(pm.response.json().items.length).to.be.above(pm.variables.get('min'));")).toBe(
      "expect(res.getBody().items.length).to.be.above(bru.getVar('min'));",
    );
  });

  it("rewrites pm.require and pm.sendRequest", () => {
    expect(t("const _ = pm.require('npm:lodash@4.17.21');")).toBe("const _ = require('lodash');");
    const out = t(`pm.sendRequest({
  url: 'https://x/token',
  method: 'POST',
  header: [{ key: 'Accept', value: 'application/json' }],
  body: { mode: 'urlencoded', urlencoded: [{ key: 'grant_type', value: 'client_credentials' }] }
}, function (err, res) {
  pm.environment.set('token', res.json().access_token);
  console.log(res.code, res.status);
});`);
    expect(out).toBe(`await bru.sendRequest({
  url: 'https://x/token',
  method: 'POST',
  headers: { "Accept": 'application/json', "Content-Type": "application/x-www-form-urlencoded" },
  data: { "grant_type": 'client_credentials' }
}, async function(err, res) {
  bru.setEnvVar('token', res.data.access_token);
  console.log(res.status, res.statusText);
})`.replace(/\)$/, ");"));
    expect(t("function f() { pm.sendRequest('https://x', (e, r) => {}); }")).toBe("function f() { bru.sendRequest('https://x', async (e, r) => {}); }");
    expect(t("async function f() { pm.sendRequest('https://x'); }")).toBe("async function f() { await bru.sendRequest('https://x'); }");
  });

  it("reports APIs it cannot translate", () => {
    const warnings: string[] = [];
    postmanScriptToBru("pm.iterationData.replaceIn('x'); pm.vault.get('k');", "Req", warnings);
    expect(warnings).toEqual(["Req：脚本中的 pm.iterationData.replaceIn、pm.vault.get 未能自动转换，请手动修改。"]);
  });
});
