import { describe, expect, it } from "vitest";
import insomniaV4 from "./fixtures/api/insomnia-v4.json?raw";
import insomniaV5 from "./fixtures/api/insomnia-v5.yaml?raw";
import bruJson from "./fixtures/api/bru-collection/bruno.json?raw";
import bruCollection from "./fixtures/api/bru-collection/collection.bru?raw";
import bruFolder from "./fixtures/api/bru-collection/users/folder.bru?raw";
import bruCreate from "./fixtures/api/bru-collection/users/create-user.bru?raw";
import bruGet from "./fixtures/api/bru-collection/users/get-user.bru?raw";
import bruUpload from "./fixtures/api/bru-collection/upload.bru?raw";
import bruGraphql from "./fixtures/api/bru-collection/graphql-me.bru?raw";
import bruForm from "./fixtures/api/bru-collection/form.bru?raw";
import bruEnv from "./fixtures/api/bru-collection/environments/Local.bru?raw";
import bruReference from "./fixtures/api/bru-collection.bruno.json";
import { insomniaToCollection, isInsomnia, parseInsomnia } from "../utils/apiImport/insomnia";
import { bruEnvironment, bruRequestToItem, bruToCollection, parseBruBlocks } from "../utils/apiImport/bru";

type Obj = Record<string, any>;

describe("Insomnia v4", () => {
  const c = insomniaToCollection(insomniaV4);

  it("is detected", () => {
    expect(isInsomnia(parseInsomnia(insomniaV4))).toBe(true);
    expect(isInsomnia({ info: {} })).toBe(false);
  });

  it("keeps Insomnia's order (metaSortKey) and folders", () => {
    expect(c.name).toBe("Shop API");
    expect(c.items.map((i) => (i.kind === "folder" ? { [i.name]: i.items.map((x) => x.name) } : i.name))).toEqual([
      "Login",
      { Products: ["List products", "Create product"] },
      "Query",
    ]);
  });

  it("converts requests like Bruno, plus scripts and folder variables", () => {
    const login = (c.items[0] as Obj).json;
    expect(login.http).toEqual({
      method: "POST",
      url: "{{baseUrl}}/login",
      body: { type: "form-urlencoded", data: [{ name: "user", value: "{{user}}" }, { name: "pass", value: "x" }] },
      auth: { type: "basic", username: "u", password: "p" },
    });
    expect(login.runtime.scripts).toEqual([{ type: "before-request", code: "bru.setEnvVar('t', Date.now());" }]);
    expect(login.settings.forwardAuthorizationHeader).toBe(false);
    const products = c.items[1] as Obj;
    expect(products.folder.request).toEqual({ auth: "inherit", variables: [{ name: "pageSize", value: "10" }] });
    const list = products.items[0].json;
    expect(list.http.params).toEqual([
      { name: "page", value: "1", type: "query" },
      { name: "sort", value: "price", type: "query", disabled: true },
    ]);
    expect(list.http.auth).toEqual({ type: "bearer", token: "{{token}}" });
    const query = (c.items[2] as Obj).json;
    expect(query.info.type).toBe("graphql");
    expect(query.graphql.body).toEqual({ query: "query { me { id } }", variables: '{\n  "a": 1\n}' });
  });

  it("maps template tags it can and warns about the rest", () => {
    const create = (c.items[1] as Obj).items[1].json;
    expect(create.http.body.data).toContain('"id": "{{$guid}}"');
    expect(create.http.body.data).toContain('"at": "{{$isoTimestamp}}"');
    expect(create.http.body.data).toContain("{% response");
    expect(create.http.auth).toBeUndefined();
    expect(c.warnings).toEqual(["Products / Create product：Insomnia 模板标签 response 无法转换，已原样保留。"]);
  });

  it("flattens environments and merges sub environments over the base", () => {
    expect(c.environments.map((e) => e.json)).toEqual([
      { name: "Base Environment", variables: [{ name: "baseUrl", value: "http://localhost:3000" }, { name: "auth.user", value: "ada" }] },
      { name: "Production", color: "#ff0000", variables: [{ name: "baseUrl", value: "https://shop.example.com" }, { name: "auth.user", value: "ada" }] },
    ]);
  });
});

describe("Insomnia v5", () => {
  const c = insomniaToCollection(insomniaV5);

  it("reads the YAML collection", () => {
    expect(c.name).toBe("Shop v5");
    expect(c.root.docs).toEqual({ content: "Version 5 export", type: "text/markdown" });
    const orders = c.items[0] as Obj;
    expect(orders.folder.request).toEqual({ headers: [{ name: "X-Tenant", value: "acme" }], auth: { type: "bearer", token: "{{token}}" } });
    const get = orders.items[0].json;
    expect(get.http.url).toBe("{{baseUrl}}/orders/{{orderId}}");
    expect(get.http.auth).toBe("inherit");
    expect(get.settings.followRedirects).toBe(false);
    expect(get.runtime.scripts[0]).toEqual({ type: "after-response", code: "test('ok', () => {\n  expect(res.getStatus()).to.eql(200);\n});" });
    expect(orders.items[1].json.info.type).toBe("websocket");
    expect(orders.items[1].json.websocket.url).toBe("wss://ws.example.com/orders");
    const ping = (c.items[1] as Obj).json;
    expect(ping.http.auth).toEqual({ type: "apikey", key: "X-Key", value: "{{apiKey}}", placement: "header" });
    expect(c.environments.map((e) => e.name)).toEqual(["Base Environment", "Staging"]);
    expect(c.environments[1].json.variables).toEqual([{ name: "baseUrl", value: "https://staging.example.com" }, { name: "token", value: "dev-token" }]);
  });

  it("rejects other files", () => {
    expect(() => insomniaToCollection("{}")).toThrow();
  });
});

describe("Bruno .bru collections", () => {
  const files = [
    ["bruno.json", bruJson],
    ["collection.bru", bruCollection],
    ["users/folder.bru", bruFolder],
    ["users/create-user.bru", bruCreate],
    ["users/get-user.bru", bruGet],
    ["upload.bru", bruUpload],
    ["graphql-me.bru", bruGraphql],
    ["form.bru", bruForm],
    ["environments/Local.bru", bruEnv],
  ].map(([path, text]) => ({ path: `my-collection/${path}`, text }));

  it("converts a collection exactly like Bruno's file store", () => {
    // bru-collection.bruno.json: @usebruno/filestore parse (bru) + stringify (yml).
    const c = bruToCollection(files);
    expect({ name: c.name, root: c.root, items: c.items, environments: c.environments }).toEqual(bruReference);
    expect(c.warnings).toEqual([]);
    expect(c.secrets).toEqual([]);
  });

  it("finds the collection root without bruno.json and from Windows paths", () => {
    const c = bruToCollection(files.filter((f) => !f.path.endsWith("bruno.json")).map((f) => ({ ...f, path: f.path.replace(/\//g, "\\") })));
    expect(c.name).toBe("my-collection");
    expect(c.items.map((i) => i.name)).toEqual(["Users", "Me", "Upload", "Login form"]);
  });

  it("parses block syntax", () => {
    const blocks = parseBruBlocks(bruCreate);
    expect(blocks.map((b) => b.name)).toEqual(["meta", "post", "params:query", "headers", "body:json", "vars:post-response", "assert", "script:post-response", "tests", "settings", "docs"]);
    expect(blocks[3].pairs![1]).toEqual({ key: "X-Request-Id", value: "{{$guid}}", annotations: [{ name: "description", value: "Correlation id" }] });
    expect(blocks[4].text).toBe('{\n  "name": "Ada",\n  "tags": ["a", "b"]\n}');
  });

  it("reads request files on their own", () => {
    const warnings: string[] = [];
    const item = bruRequestToItem(`meta {\n  name: Custom\n  type: http\n  seq: 4\n}\n\nhttp {\n  method: PROPFIND\n  url: https://dav.example.com/\n  body: xml\n  auth: none\n}\n\nbody:xml {\n  <propfind/>\n}\n\nexample {\n  name: x\n}\n`, warnings, "custom.bru");
    expect(item.request).toMatchObject({ method: "PROPFIND", url: "https://dav.example.com/", body: { mode: "xml", xml: "<propfind/>" } });
    expect(warnings).toEqual(["custom.bru：.bru 文件中的示例响应未导入。"]);
    const grpc = bruRequestToItem(`meta {\n  name: Hello\n  type: grpc\n  seq: 1\n}\n\ngrpc {\n  url: grpc://localhost:50051\n  method: /hello.HelloService/SayHello\n  methodType: unary\n  auth: none\n}\n\nmetadata {\n  x-trace: 1\n}\n\nbody:grpc {\n  name: first\n  content: '''\n    {"greeting": "hi"}\n  '''\n}\n`);
    expect(grpc.request).toMatchObject({ method: "/hello.HelloService/SayHello", methodType: "unary", headers: [{ name: "x-trace", value: "1", enabled: true }], body: { mode: "grpc", grpc: [{ name: "first", content: '{"greeting": "hi"}' }] } });
  });

  it("reads environment files with secrets, types and extends", () => {
    const env = bruEnvironment(`extends: Base\nvars {\n  host: example.com\n  ~old: 1\n  @boolean\n  debug: true\n}\nvars:secret [\n  token, ~unused\n]\n`, "Dev");
    expect(env).toEqual({
      name: "Dev",
      extends: "Base",
      variables: [
        { name: "host", value: "example.com", enabled: true },
        { name: "old", value: "1", enabled: false },
        { name: "debug", value: true, enabled: true, dataType: "boolean" },
        { name: "token", value: "", enabled: true, secret: true },
        { name: "unused", value: "", enabled: false, secret: true },
      ],
    });
  });
});
