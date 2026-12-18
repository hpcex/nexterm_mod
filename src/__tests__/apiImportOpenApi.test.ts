import { describe, expect, it } from "vitest";
import petstore from "./fixtures/api/petstore-openapi3.yaml?raw";
import petstoreBruno from "./fixtures/api/petstore-openapi3.bruno.json";
import swagger from "./fixtures/api/swagger2.json?raw";
import swaggerBruno from "./fixtures/api/swagger2.bruno.json";
import { isOpenApi, openApiToCollection, parseSpec } from "../utils/apiImport/openapi";
import type { ImportedItem } from "../utils/apiImport/types";

type Obj = Record<string, any>;

/** Drops `info.seq`: Bruno numbers only the requests of a level (folders get none); Nexterm numbers every item in source order. */
const withoutSeq = (items: Obj[]): Obj[] =>
  items.map((i) => {
    const copy = JSON.parse(JSON.stringify(i));
    if (copy.kind === "folder") {
      if (copy.folder) delete copy.folder.info.seq;
      copy.items = withoutSeq(copy.items);
    } else delete copy.json.info.seq;
    return copy;
  });

const seqs = (items: ImportedItem[]): unknown =>
  items.map((i) => (i.kind === "folder" ? [(i.folder!.info as Obj).seq, seqs(i.items)] : (i.json as Obj).info.seq));

describe("OpenAPI 3", () => {
  const c = openApiToCollection(petstore);

  it("produces the files Bruno produces", () => {
    // petstore-openapi3.bruno.json: @usebruno/converters openApiToBruno + @usebruno/filestore (yml).
    expect({ name: c.name, root: c.root, environments: c.environments, items: withoutSeq(c.items) }).toEqual({
      name: petstoreBruno.name,
      root: petstoreBruno.root,
      environments: petstoreBruno.environments,
      items: withoutSeq(petstoreBruno.items),
    });
    expect(c.warnings).toEqual([]);
  });

  it("numbers folders and requests in source order", () => {
    expect(c.items.map((i) => i.name)).toEqual(["pets", "store", "Health check"]);
    expect(c.items.map((i) => (i.kind === "folder" ? (i.folder!.info as Obj).seq : (i.json as Obj).info.seq))).toEqual([1, 2, 3]);
  });

  it("makes an environment per server with baseUrl and the server variables", () => {
    expect(c.environments.map((e) => e.json)).toEqual([
      { name: "Production", variables: [{ name: "baseUrl", value: "https://petstore.example.com/v1" }] },
      {
        name: "Staging",
        variables: [
          { name: "baseUrl", value: "{{scheme}}://{{host}}:{{port}}/v1" },
          { name: "scheme", value: "https" },
          { name: "host", value: "staging.example.com" },
          { name: "port", value: "8443" },
        ],
      },
    ]);
  });

  it("builds URLs, parameters, auth and bodies", () => {
    const pets = c.items[0] as Obj;
    expect(pets.folder.docs).toEqual({ content: "Everything about pets", type: "text/markdown" });
    const list = pets.items[0].json;
    expect(list.info).toEqual({ name: "List pets", type: "http", seq: 1, tags: ["pets"] });
    expect(list.http.url).toBe("{{baseUrl}}/pets");
    expect(list.http.params).toEqual([
      { name: "limit", value: "20", type: "query" },
      { name: "status", value: "available", type: "query" },
      { name: "status", value: "pending", type: "query", disabled: true },
      { name: "status", value: "sold", type: "query", disabled: true },
    ]);
    expect(list.http.headers).toEqual([{ name: "X-Request-Id", value: "", disabled: true }]);
    expect(list.http.auth).toBe("inherit");
    const get = pets.items[2].json;
    expect(get.http.url).toBe("{{baseUrl}}/pets/:petId");
    expect(get.http.params).toEqual([{ name: "petId", value: "7", type: "path" }]);
    const del = pets.items[3].json;
    expect(del.info.name).toBe("deletePet"); // summary, then operationId, then description
    expect(del.http.auth).toEqual({ type: "apikey", key: "X-API-Key", value: "{{apiKey}}", placement: "header" });
    const login = (c.items[1] as Obj).items[0].json;
    expect(login.http.auth).toBeUndefined();
    expect(login.http.body).toEqual({ type: "form-urlencoded", data: [{ name: "username", value: "ada" }, { name: "password", value: "" }] });
    expect(c.root.request).toEqual({ auth: { type: "bearer", token: "{{token}}" } });
  });

  it("generates JSON bodies from schemas and turns links into scripts", () => {
    const create = (c.items[0] as Obj).items[1].json;
    expect(JSON.parse(create.http.body.data)).toEqual({ name: "Rex", tag: "", owner: { name: "", pets: [] } });
    expect(create.runtime.scripts).toEqual([{ type: "after-response", code: "if (res.status === 201) {\n  bru.setVar('getPet_petId', res.body.id);\n}" }]);
    const upload = (c.items[0] as Obj).items[4].json;
    expect(upload.http.body.data).toEqual([
      { name: "caption", type: "text", value: "Rex at the beach" },
      { name: "file", type: "file", value: [] },
    ]);
  });

  it("can group by path", () => {
    const byPath = openApiToCollection(petstore, { groupBy: "path" });
    expect(byPath.items.map((i) => i.name)).toEqual(["pets", "store", "health"]);
    const pets = byPath.items[0] as Obj;
    expect(pets.items.map((i: Obj) => i.name)).toEqual(["List pets", "Create a pet", "{petId}"]);
  });

  it("accepts JSON and an already parsed object", () => {
    const doc = parseSpec(petstore);
    expect(isOpenApi(doc)).toBe(true);
    expect(openApiToCollection(JSON.stringify(doc)).items).toEqual(c.items);
    expect(openApiToCollection(doc).items).toEqual(c.items);
  });

  it("rejects other documents and warns about missing servers", () => {
    expect(() => openApiToCollection("name: x")).toThrow();
    const noServers = openApiToCollection({ openapi: "3.1.0", info: { title: "T" }, paths: { "/a": { get: { responses: {} } } } });
    expect(noServers.environments).toEqual([]);
    expect(noServers.warnings).toEqual(["规范中没有服务器地址，请在环境中设置 baseUrl。"]);
    expect((noServers.items[0] as Obj).json.info.name).toBe("GET /a");
  });

  it("keeps a content type the body mode does not imply", () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "T" },
      servers: [{ url: "https://x" }],
      paths: {
        "/a": { post: { requestBody: { content: { "application/vnd.api+json": { example: { data: {} } } } }, responses: {} } },
        "/b": { post: { requestBody: { content: { "application/xml": { schema: { type: "object", xml: { name: "item" }, properties: { id: { type: "integer" } } } } } }, responses: {} } },
      },
    };
    const [a, b] = openApiToCollection(spec).items as Obj[];
    expect(a.json.http.headers).toEqual([{ name: "Content-Type", value: "application/vnd.api+json" }]);
    expect(a.json.http.body).toEqual({ type: "json", data: '{\n  "data": {}\n}' });
    expect(b.json.http.headers).toBeUndefined();
    expect(b.json.http.body).toEqual({ type: "xml", data: '<?xml version="1.0" encoding="UTF-8"?>\n<item>\n  <id></id>\n</item>' });
  });

  it("handles OpenAPI 3.1 type arrays and recursive schemas without looping", () => {
    const spec = {
      openapi: "3.1.0",
      info: { title: "Tree" },
      servers: [{ url: "/api" }],
      paths: {
        "/nodes": {
          post: {
            requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } },
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: {
        schemas: {
          Node: { type: "object", properties: { name: { type: ["string", "null"] }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } }, parent: { $ref: "#/components/schemas/Node" } } },
        },
      },
    };
    const tree = openApiToCollection(spec);
    expect(JSON.parse((tree.items[0] as Obj).json.http.body.data)).toEqual({ name: "", children: [], parent: {} });
    expect(tree.warnings).toEqual(["服务器地址 /api 是相对路径，请在环境“Environment 1”中补全。"]);
  });
});

describe("Swagger 2.0", () => {
  const c = openApiToCollection(swagger);

  it("matches Bruno apart from x-example values", () => {
    const expected = JSON.parse(JSON.stringify(swaggerBruno));
    // Nexterm uses the widely used `x-example` extension for parameter values; Bruno ignores it.
    expected.items[0].items[0].json.http.params[0].value = "abc";
    expected.items[0].items[0].json.examples[0].request.params[0].value = "abc";
    expected.items[1].json.http.body.data[1].value = "hello";
    expected.items[1].json.examples[0].request.body.data[1].value = "hello";
    expect({ name: c.name, root: c.root, environments: c.environments, items: withoutSeq(c.items) }).toEqual({
      name: expected.name,
      root: expected.root,
      environments: expected.environments,
      items: withoutSeq(expected.items),
    });
    expect(seqs(c.items)).toEqual([[1, [1, 2]], 2]);
  });

  it("converts hosts, body parameters and OAuth2 flows", () => {
    expect(c.environments.map((e) => e.json)).toEqual([{ name: "Environment", variables: [{ name: "baseUrl", value: "https://legacy.example.com/api" }] }]);
    const update = (c.items[0] as Obj).items[1].json;
    expect(JSON.parse(update.http.body.data)).toEqual({ id: "", price: 0, tags: ["new"] });
    expect(update.http.auth).toMatchObject({ type: "oauth2", flow: "authorization_code", scope: "write", pkce: { disabled: true } });
    expect(c.root.request).toEqual({ auth: { type: "basic", username: "{{username}}", password: "{{password}}" } });
  });
});
