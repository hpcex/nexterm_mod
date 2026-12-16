import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import postmanV21 from "./fixtures/api/postman-v21.postman_collection.json?raw";
import postmanEnv from "./fixtures/api/postman.postman_environment.json?raw";
import petstore from "./fixtures/api/petstore-openapi3.yaml?raw";
import { postmanFilesToCollection } from "../utils/apiImport/postman";
import { openApiToCollection } from "../utils/apiImport/openapi";
import { harToCollection } from "../utils/apiImport/har";
import { httpTextToCollection } from "../utils/apiImport/httpFile";
import { grpcurlToRequest, websocatToRequest } from "../utils/apiImport/commands";
import { openCollectionBundleToCollection } from "../utils/apiImport/openCollection";
import { preparedFromRequest, preparedGrpcFromRequest, preparedWebSocketFromRequest } from "../utils/apiExport/prepare";
import {
  bashQuote,
  cmdQuote,
  psQuote,
  toCurl,
  toGoNetHttp,
  toGrpcurl,
  toJavaScriptFetch,
  toPowerShell,
  toPythonRequests,
  toSnippet,
  toWebsocat,
  SNIPPET_LANGUAGES,
} from "../utils/apiExport/snippets";
import { toPostmanCollection } from "../utils/apiExport/postman";
import { toHar } from "../utils/apiExport/har";
import { toHttpFile } from "../utils/apiExport/httpFile";
import { stringifyOpenCollectionBundle, toOpenCollectionBundle } from "../utils/apiExport/openCollection";
import { translateBrunoScript } from "../utils/apiExport/bruToPostman";
import { exportCollection, exportHar } from "../utils/apiExport";
import type { PreparedRequest } from "../utils/apiExport/types";

type Obj = Record<string, any>;

const jsonPost: PreparedRequest = {
  method: "POST",
  url: "https://api.example.com/users?notify=1",
  headers: [
    { name: "Content-Type", value: "application/json" },
    { name: "Authorization", value: "Bearer t0k'en" },
  ],
  body: { kind: "text", text: '{"name": "O\'Brien"}' },
};

describe("preparedFromRequest", () => {
  it("applies path parameters, inherited headers and auth", () => {
    const json = {
      info: { name: "x", type: "http" },
      http: {
        method: "GET",
        url: "{{base}}/users/:id/posts?x=1",
        headers: [{ name: "X-Req", value: "r" }, { name: "X-Off", value: "o", disabled: true }, { name: "x-shared", value: "request wins" }],
        params: [{ name: "x", value: "1", type: "query" }, { name: "id", value: "42", type: "path" }],
        auth: "inherit",
      },
    };
    const prepared = preparedFromRequest(json, {
      defaults: [
        { headers: [{ name: "X-Shared", value: "collection" }, { name: "X-Col", value: "c" }], auth: { type: "apikey", key: "k", value: "v w", placement: "query" } },
        {}, // a folder without auth is skipped, as in Bruno
        { auth: "inherit" },
      ],
    });
    expect(prepared).toEqual({
      method: "GET",
      url: "{{base}}/users/42/posts?x=1&k=v%20w",
      headers: [{ name: "X-Col", value: "c" }, { name: "X-Req", value: "r" }, { name: "x-shared", value: "request wins" }],
      body: { kind: "none" },
    });
  });

  it("builds bodies and default content types", () => {
    const body = (b: Obj) => preparedFromRequest({ http: { method: "POST", url: "u", body: b } });
    expect(body({ type: "xml", data: "<a/>" })).toMatchObject({ headers: [{ name: "Content-Type", value: "application/xml" }], body: { kind: "text", text: "<a/>" } });
    expect(body({ type: "form-urlencoded", data: [{ name: "a", value: "1" }, { name: "b", value: "2", disabled: true }] }).body).toEqual({ kind: "form", fields: [{ name: "a", value: "1" }] });
    expect(body({ type: "multipart-form", data: [{ name: "f", type: "file", value: ["a", "b"] }, { name: "t", type: "text", value: "x", contentType: "text/plain" }] })).toEqual({
      method: "POST",
      url: "u",
      headers: [],
      body: { kind: "multipart", parts: [{ name: "f", filePath: "a" }, { name: "f", filePath: "b" }, { name: "t", value: "x", contentType: "text/plain" }] },
    });
    expect(body({ type: "file", data: [{ filePath: "x.bin", contentType: "", selected: false }, { filePath: "y.png", contentType: "image/png", selected: true }] })).toMatchObject({
      headers: [{ name: "Content-Type", value: "image/png" }],
      body: { kind: "file", filePath: "y.png" },
    });
    const gql = preparedFromRequest({ graphql: { url: "g", body: { query: "{ a }", variables: '{"x": 1}' } } });
    expect(gql).toEqual({ method: "POST", url: "g", headers: [{ name: "Content-Type", value: "application/json" }], body: { kind: "text", text: '{"query":"{ a }","variables":{"x":1}}' } });
  });

  it("prepares gRPC and WebSocket requests", () => {
    expect(preparedGrpcFromRequest({ grpc: { url: "grpc://localhost:50051", method: "/a.B/C", metadata: [{ name: "k", value: "v" }], message: [{ title: "m", message: "{}" }], protoFilePath: "a.proto" } })).toEqual({
      url: "grpc://localhost:50051",
      method: "a.B/C",
      metadata: [{ name: "k", value: "v" }],
      messages: ["{}"],
      protoFiles: ["a.proto"],
      importPaths: [],
      plaintext: true,
      insecure: false,
    });
    expect(preparedWebSocketFromRequest({ websocket: { url: "wss://x", headers: [], message: { type: "text", data: "hi" }, auth: { type: "bearer", token: "t" } } })).toEqual({
      url: "wss://x",
      headers: [{ name: "Authorization", value: "Bearer t" }],
      messages: ["hi"],
    });
  });
});

describe("code snippets", () => {
  it("quotes for each shell", () => {
    expect(bashQuote("simple-1.0")).toBe("simple-1.0");
    expect(bashQuote("it's")).toBe("'it'\\''s'");
    expect(psQuote("it's")).toBe("'it''s'");
    expect(cmdQuote('a "b" & 50%x')).toBe('^"a \\^"b\\^" ^& 50^%^x^"');
  });

  it("writes curl for bash", () => {
    expect(toCurl(jsonPost)).toBe(
      "curl 'https://api.example.com/users?notify=1' \\\n" +
        "  -H 'Content-Type: application/json' \\\n" +
        "  -H 'Authorization: Bearer t0k'\\''en' \\\n" +
        "  --data-raw '{\"name\": \"O'\\''Brien\"}'",
    );
    expect(toCurl({ method: "GET", url: "https://x", headers: [], body: { kind: "none" } }, { multiline: false })).toBe("curl https://x");
    expect(toCurl({ method: "PUT", url: "https://x", headers: [], body: { kind: "base64", data: "AAEC" } })).toBe("echo AAEC | base64 -d | curl https://x \\\n  -X PUT \\\n  --data-binary @-");
  });

  it("writes PowerShell", () => {
    expect(toPowerShell(jsonPost)).toBe(
      [
        "$headers = @{",
        "    'Authorization' = 'Bearer t0k''en'",
        "}",
        "$body = '{\"name\": \"O''Brien\"}'",
        "$response = Invoke-WebRequest -Uri 'https://api.example.com/users?notify=1' `",
        "    -Method POST `",
        "    -Headers $headers `",
        "    -ContentType 'application/json' `",
        "    -Body $body",
        "$response.Content",
      ].join("\n"),
    );
  });

  it("writes Python requests", () => {
    expect(toPythonRequests(jsonPost)).toBe(
      [
        "import requests",
        "",
        'url = "https://api.example.com/users?notify=1"',
        "headers = {",
        '    "Content-Type": "application/json",',
        '    "Authorization": "Bearer t0k\'en",',
        "}",
        'payload = "{\\"name\\": \\"O\'Brien\\"}"',
        'response = requests.request("POST", url, headers=headers, data=payload.encode("utf-8"))',
        "print(response.status_code)",
        "print(response.text)",
        "",
      ].join("\n"),
    );
  });

  it("writes JavaScript fetch", () => {
    expect(toJavaScriptFetch(jsonPost)).toBe(
      [
        'const response = await fetch("https://api.example.com/users?notify=1", {',
        '  method: "POST",',
        "  headers: {",
        '    "Content-Type": "application/json",',
        '    "Authorization": "Bearer t0k\'en",',
        "  },",
        '  body: "{\\"name\\": \\"O\'Brien\\"}",',
        "});",
        "console.log(response.status);",
        "console.log(await response.text());",
        "",
      ].join("\n"),
    );
    const dup = toJavaScriptFetch({ method: "GET", url: "u", headers: [{ name: "A", value: "1" }, { name: "a", value: "2" }], body: { kind: "none" } });
    expect(dup).toContain('headers: [\n    ["A", "1"],\n    ["a", "2"],\n  ],');
  });

  it("writes Go net/http", () => {
    const go = toGoNetHttp(jsonPost);
    expect(go).toContain('import (\n\t"fmt"\n\t"io"\n\t"net/http"\n\t"strings"\n)');
    expect(go).toContain('\tpayload := strings.NewReader("{\\"name\\": \\"O\'Brien\\"}")\n\treq, err := http.NewRequest("POST", endpoint, payload)');
    expect(go).toContain('\treq.Header.Add("Authorization", "Bearer t0k\'en")');
    const form = toGoNetHttp({ method: "POST", url: "u", headers: [], body: { kind: "form", fields: [{ name: "a", value: "1" }] } });
    expect(form).toContain('\t"net/url"');
    expect(form).toContain('\tform.Add("a", "1")');
  });

  it("drops our multipart content type so the client sets the boundary", () => {
    const multipart: PreparedRequest = {
      method: "POST",
      url: "https://x/up",
      headers: [{ name: "Content-Type", value: "multipart/form-data; boundary=abc" }],
      body: { kind: "multipart", parts: [{ name: "f", filePath: "./a.png", contentType: "image/png" }, { name: "t", value: "@x" }] },
    };
    for (const { id } of SNIPPET_LANGUAGES) expect(toSnippet(id, multipart)).not.toContain("boundary=abc");
    expect(toCurl(multipart)).toBe("curl https://x/up \\\n  -F 'f=@./a.png;type=image/png' \\\n  --form-string t=@x");
    expect(toPythonRequests(multipart)).toContain('("f", ("a.png", open("./a.png", "rb"), "image/png")),');
    expect(toPowerShell(multipart)).toContain("'f' = Get-Item -LiteralPath './a.png'");
    expect(toJavaScriptFetch(multipart)).toContain('form.append("f", await fs.openAsBlob("./a.png", { type: "image/png" }), "a.png");');
    expect(toGoNetHttp(multipart)).toContain('writer.CreateFormFile("f", filepath.Base("./a.png"))');
  });
});

describe("grpcurl and websocat export", () => {
  it("round-trips grpcurl", () => {
    const first = preparedGrpcFromRequest(grpcurlToRequest(`grpcurl -plaintext -H 'x-a: 1' -proto a.proto -d '{"n": 1}' localhost:50051 pkg.Svc/Do`).json);
    const command = toGrpcurl({ ...first, messages: [...first.messages, '{"n": 2}'] });
    expect(command).toBe("grpcurl \\\n  -plaintext \\\n  -proto a.proto \\\n  -H 'x-a: 1' \\\n  -d '{\n  \"n\": 1\n}\n{\"n\": 2}' \\\n  localhost:50051 \\\n  pkg.Svc/Do");
    const second = preparedGrpcFromRequest(grpcurlToRequest(command).json);
    expect(second.messages.map((m) => JSON.parse(m))).toEqual([{ n: 1 }, { n: 2 }]);
    expect({ ...second, messages: [] }).toEqual({ ...first, messages: [] });
  });

  it("round-trips websocat", () => {
    const first = preparedWebSocketFromRequest(websocatToRequest(`websocat -H 'Authorization: Bearer x' wss://ws.example.com/a?b=1`).json);
    const command = toWebsocat({ ...first, messages: ['{"op":"sub"}', "ping"] });
    expect(command).toBe(`printf '%s\\n' '{"op":"sub"}' ping | websocat \\\n  -H 'Authorization: Bearer x' \\\n  'wss://ws.example.com/a?b=1'`);
    const second = preparedWebSocketFromRequest(websocatToRequest(command).json);
    expect(second).toEqual({ ...first, messages: ['{"op":"sub"}', "ping"] });
  });
});

describe("Postman v2.1 export", () => {
  const imported = postmanFilesToCollection([
    { path: "c.json", text: postmanV21 },
    { path: "e.json", text: postmanEnv },
  ]);

  it("round-trips a Postman import", () => {
    const { collection, environments, warnings } = toPostmanCollection(imported, { secrets: imported.secrets });
    expect(warnings).toEqual([]);
    expect((collection.info as Obj).schema).toBe("https://schema.getpostman.com/json/collection/v2.1.0/collection.json");
    const again = postmanFilesToCollection([{ path: "c.json", text: JSON.stringify(collection) }, ...environments.map((e, i) => ({ path: `e${i}.json`, text: JSON.stringify(e) }))]);
    expect({ root: again.root, items: again.items, environments: again.environments }).toEqual({ root: imported.root, items: imported.items, environments: imported.environments });
    expect(again.secrets).toEqual(imported.secrets);
  });

  it("writes scripts, variables, assertions and actions as Postman scripts", () => {
    const col = {
      name: "C",
      root: { opencollection: "1.0.0", info: { name: "C" }, request: { headers: [{ name: "X-Col", value: "1" }] } },
      environments: [],
      items: [
        {
          kind: "folder" as const,
          name: "F",
          folder: { info: { name: "F", type: "folder" }, request: { headers: [{ name: "X-F", value: "2" }], auth: { type: "wsse", username: "u", password: "p" } } },
          items: [
            {
              kind: "request" as const,
              name: "R",
              json: {
                info: { name: "R", type: "http" },
                http: { method: "GET", url: "https://x/a/:id", params: [{ name: "id", value: "1", type: "path" }], auth: "inherit" },
                runtime: {
                  variables: [{ name: "v", value: "1" }],
                  scripts: [{ type: "tests", code: 'test("ok", () => expect(res.getStatus()).to.equal(200));' }],
                  assertions: [{ expression: "res.status", operator: "eq", value: "200" }, { expression: "res.body.name", operator: "isString" }],
                  actions: [{ type: "set-variable", phase: "after-response", selector: { expression: "res.body.id", method: "jsonq" }, variable: { name: "id", scope: "runtime" } }],
                },
                settings: { encodeUrl: false, followRedirects: true, maxRedirects: 5 },
              },
            },
            { kind: "request" as const, name: "G", json: { info: { name: "G", type: "grpc" }, grpc: { url: "grpc://x", method: "/a.B/C" } } },
          ],
        },
      ],
    };
    const { collection, warnings } = toPostmanCollection(col);
    const folder = (collection.item as Obj[])[0];
    expect(folder.auth).toBeUndefined();
    const r = folder.item[0];
    expect(r.request.header).toEqual([{ key: "X-Col", value: "1" }, { key: "X-F", value: "2" }]);
    expect(r.request.url).toEqual({ raw: "https://x/a/:id", protocol: "https", host: ["x"], path: ["a", ":id"], variable: [{ key: "id", value: "1" }] });
    expect(r.protocolProfileBehavior).toEqual({ disableUrlEncoding: true });
    expect(r.event).toEqual([
      { listen: "prerequest", script: { type: "text/javascript", exec: ['pm.variables.set("v", "1");'] } },
      {
        listen: "test",
        script: {
          type: "text/javascript",
          exec: [
            'pm.test("ok", () => pm.expect(pm.response.code).to.equal(200));',
            'pm.variables.set("id", pm.response.json().id);',
            'pm.test("res.status eq 200", function () {',
            "  pm.expect(pm.response.code).to.eql(200);",
            "});",
            'pm.test("res.body.name isString", function () {',
            "  pm.expect(pm.response.json().name).to.be.a('string');",
            "});",
          ],
        },
      },
    ]);
    expect(folder.item).toHaveLength(1);
    expect(warnings).toEqual(["F：Postman 不支持 wsse 认证，已改为继承。", "F / G：Postman v2.1 不支持 grpc 请求，未导出。"]);
  });

  it("translates Bruno's script API back to pm.*", () => {
    expect(translateBrunoScript('bru.setEnvVar("a", res.getBody().id); req.setHeader("X", bru.getVar("y")); bru.runner.stopExecution();').code).toBe(
      'pm.environment.set("a", pm.response.json().id); pm.request.headers.upsert({ key: "X", value: pm.variables.get("y") }); pm.execution.setNextRequest(null);',
    );
    expect(translateBrunoScript("bru.visualize('html', {});").untranslated).toEqual(["bru.visualize"]);
  });
});

describe("HAR export", () => {
  it("writes HAR 1.2 that imports back to the same requests", () => {
    const har = toHar([
      {
        request: { method: "POST", url: "https://shop.example.com/api/login?x=a%20b", headers: [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }, { name: "Cookie", value: "a=1; b=2" }], body: { kind: "form", fields: [{ name: "user", value: "ada lovelace" }] } },
        response: {
          status: 200,
          statusText: "OK",
          headers: [{ name: "Content-Type", value: "application/json" }, { name: "Set-Cookie", value: "sid=xyz; Path=/; HttpOnly" }],
          bodyText: '{"ok":true}',
          timeMs: 42,
          startedAt: "2024-05-01T10:00:00.000Z",
        },
      },
      { request: { method: "GET", url: "https://shop.example.com/img", headers: [], body: { kind: "none" } }, response: { status: 200, statusText: "OK", headers: [{ name: "Content-Type", value: "image/png" }], bodyBase64: "iVBORw0KGgo=", timeMs: 3, startedAt: "2024-05-01T10:00:01.000Z" } },
    ]) as Obj;
    const entry = har.log.entries[0];
    expect(har.log.version).toBe("1.2");
    expect(entry.request.queryString).toEqual([{ name: "x", value: "a b" }]);
    expect(entry.request.cookies).toEqual([{ name: "a", value: "1" }, { name: "b", value: "2" }]);
    expect(entry.request.postData).toEqual({ mimeType: "application/x-www-form-urlencoded", params: [{ name: "user", value: "ada lovelace" }], text: "user=ada%20lovelace" });
    expect(entry.response.cookies).toEqual([{ name: "sid", value: "xyz", path: "/", httpOnly: true }]);
    expect(entry.response.content).toEqual({ size: 11, mimeType: "application/json", text: '{"ok":true}' });
    expect(entry.timings).toEqual({ send: 0, wait: 42, receive: 0 });
    expect(har.log.entries[1].response.content).toEqual({ size: 8, mimeType: "image/png", text: "iVBORw0KGgo=", encoding: "base64" });
    const back = harToCollection(har);
    const login = (back.items[0] as Obj).json;
    expect(login.http.body).toEqual({ type: "form-urlencoded", data: [{ name: "user", value: "ada lovelace" }] });
    expect(login.examples[0].response.body).toEqual({ type: "json", data: '{\n  "ok": true\n}' });
  });
});

describe(".http export", () => {
  it("writes inherited headers and auth into each request and imports back", () => {
    const imported = postmanFilesToCollection([{ path: "c.json", text: postmanV21 }]);
    const { text, warnings } = toHttpFile(imported);
    expect(text.startsWith("@baseUrl = https://api.example.com\n@page_size = 20\n\n### Get user\n# @name Get_user\nGET {{baseUrl}}/users/42?expand=orders&fields\nAuthorization: Basic admin:{{adminPass}}\nAccept: application/json\n# X-Debug: 1\n")).toBe(true);
    expect(warnings).toContain("集合或文件夹的脚本无法写入 .http 文件，已省略。");
    const back = httpTextToCollection(text, "x");
    expect(back.items.map((i) => i.name)).toEqual(["Get user", "Create user", "Create user_1", "Upload avatar", "Search (GraphQL)", "Legacy script"]);
    const upload = (back.items[3] as Obj).json.http.body;
    expect(upload).toEqual({ type: "multipart-form", data: [{ name: "file", type: "file", value: ["/tmp/avatar.png"] }, { name: "caption", type: "text", value: "me" }] });
    expect((back.items[4] as Obj).json.graphql.body).toEqual({ query: "query Search($q: String!) { search(q: $q) { id } }", variables: '{"q": "ada"}' });
    expect(back.root.request).toEqual({ variables: [{ name: "baseUrl", value: "https://api.example.com" }, { name: "page_size", value: "20" }] });
  });

  it("writes gRPC and WebSocket requests in JetBrains syntax", () => {
    const col = {
      name: "x",
      root: {},
      environments: [],
      items: [
        { kind: "request" as const, name: "G", json: { info: { name: "G", type: "grpc" }, grpc: { url: "grpc://localhost:50051", method: "/a.B/C", message: [{ title: "m", message: '{"a":1}' }] } } },
        { kind: "request" as const, name: "W", json: { info: { name: "W", type: "websocket" }, websocket: { url: "wss://x/ws", message: [{ title: "a", message: { type: "text", data: "one" } }, { title: "b", message: { type: "text", data: "two" } }] } } },
      ],
    };
    const { text } = toHttpFile(col);
    expect(text).toBe('### G\n# @name G\nGRPC grpc://localhost:50051/a.B/C\n\n{"a":1}\n\n### W\n# @name W\nWEBSOCKET wss://x/ws\n\none\n===\ntwo\n');
    const back = httpTextToCollection(text);
    expect((back.items[0] as Obj).json.grpc).toMatchObject({ url: "grpc://localhost:50051", method: "/a.B/C" });
    expect((back.items[1] as Obj).json.websocket.message.map((m: Obj) => m.message.data)).toEqual(["one", "two"]);
  });
});

describe("single-file OpenCollection export", () => {
  const c = openApiToCollection(petstore);

  it("nests items, moves environments into config and marks the file bundled", () => {
    const bundle = toOpenCollectionBundle(c);
    expect(Object.keys(bundle)).toEqual(["opencollection", "info", "config", "items", "request", "docs", "bundled", "extensions"]);
    expect(bundle.bundled).toBe(true);
    expect((bundle.config as Obj).environments).toHaveLength(2);
    const pets = (bundle.items as Obj[])[0];
    expect(Object.keys(pets)).toEqual(["info", "request", "docs", "items"]);
    expect(pets.items).toHaveLength(5);
  });

  it("serializes like Bruno and reads back to the same files", () => {
    const text = stringifyOpenCollectionBundle(c);
    expect(text.startsWith("opencollection: 1.0.0\ninfo:\n  name: Petstore\nconfig:\n  environments:\n    - name: Production\n")).toBe(true);
    expect(parseYaml(text)).toEqual(toOpenCollectionBundle(c));
    const back = openCollectionBundleToCollection(text);
    expect({ root: back.root, items: back.items, environments: back.environments }).toEqual({ root: c.root, items: c.items, environments: c.environments });
  });

  it("writes secret values only when asked", () => {
    const col = { name: "S", root: { opencollection: "1.0.0", info: { name: "S" } }, items: [], environments: [{ name: "dev", json: { name: "dev", variables: [{ secret: true, name: "token" }] } }] };
    expect(stringifyOpenCollectionBundle(col)).not.toContain("abc");
    expect(stringifyOpenCollectionBundle(col, { secrets: [{ environment: "dev", name: "token", value: "abc" }] })).toContain("value: abc");
  });
});

describe("export entry points", () => {
  it("exports collections and HAR through the lazy entry point", async () => {
    const imported = postmanFilesToCollection([{ path: "c.json", text: postmanV21 }, { path: "e.json", text: postmanEnv }]);
    const postman = await exportCollection("postman", imported);
    expect(postman.files.map((f) => f.name)).toEqual(["Orders API.postman_collection.json", "Production.postman_environment.json"]);
    expect(JSON.parse(postman.files[1].text).values[1]).toMatchObject({ key: "token", value: "", type: "secret" });
    const http = await exportCollection("http", imported);
    expect(http.files[0].name).toBe("Orders API.http");
    const oc = await exportCollection("opencollection", imported);
    expect(oc.files[0].text).toContain("bundled: true");
    const har = await exportHar([{ request: jsonPost }]);
    expect(JSON.parse(har.text).log.entries[0].request.method).toBe("POST");
  });
});
