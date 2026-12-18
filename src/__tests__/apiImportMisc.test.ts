import { describe, expect, it } from "vitest";
import { buildSchema, introspectionFromSchema } from "graphql";
import petstore from "./fixtures/api/petstore-openapi3.yaml?raw";
import postmanV21 from "./fixtures/api/postman-v21.postman_collection.json?raw";
import postmanEnv from "./fixtures/api/postman.postman_environment.json?raw";
import insomniaV5 from "./fixtures/api/insomnia-v5.yaml?raw";
import { harToCollection } from "../utils/apiImport/har";
import { httpFilesToCollection, httpTextToCollection } from "../utils/apiImport/httpFile";
import { graphqlSchemaToCollection, operationForField, buildGraphqlSchema } from "../utils/apiImport/graphql";
import { grpcurlToRequest, splitJsonStream, websocatToRequest } from "../utils/apiImport/commands";
import { openCollectionBundleToCollection } from "../utils/apiImport/openCollection";
import { detectImportFormat, detectTextFormat, importFiles, importText } from "../utils/apiImport";

type Obj = Record<string, any>;

const HAR = {
  log: {
    version: "1.2",
    creator: { name: "WebInspector", version: "537.36" },
    pages: [{ id: "page_1", title: "Shop" }],
    entries: [
      {
        startedDateTime: "2024-05-01T10:00:00.000Z",
        time: 12,
        request: {
          method: "GET",
          url: "https://shop.example.com/api/items?page=1&q=a%20b",
          httpVersion: "HTTP/2",
          headers: [
            { name: ":authority", value: "shop.example.com" },
            { name: "accept", value: "application/json" },
            { name: "cookie", value: "sid=1" },
          ],
          queryString: [{ name: "page", value: "1" }, { name: "q", value: "a b" }],
          cookies: [],
          headersSize: -1,
          bodySize: 0,
        },
        response: {
          status: 200,
          statusText: "OK",
          headers: [{ name: "content-type", value: "application/json" }],
          content: { size: 9, mimeType: "application/json", text: '{"a":[1]}' },
        },
      },
      {
        startedDateTime: "2024-05-01T10:00:01.000Z",
        time: 20,
        request: {
          method: "POST",
          url: "https://shop.example.com/api/login",
          headers: [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }, { name: "Content-Length", value: "18" }],
          postData: { mimeType: "application/x-www-form-urlencoded", text: "user=ada&pass=p%26w", params: [] },
        },
        response: { status: 302, statusText: "Found", headers: [{ name: "Location", value: "/" }], content: { size: 0, mimeType: "" } },
      },
      {
        startedDateTime: "2024-05-01T10:00:02.000Z",
        time: 5,
        request: {
          method: "POST",
          url: "https://cdn.example.com/upload",
          headers: [{ name: "Content-Type", value: "multipart/form-data; boundary=x" }],
          postData: { mimeType: "multipart/form-data; boundary=x", params: [{ name: "file", fileName: "a.png", contentType: "image/png" }, { name: "n", value: "1" }] },
        },
        response: { status: 201, statusText: "Created", headers: [], content: { size: 0, mimeType: "" } },
      },
      {
        startedDateTime: "2024-05-01T10:00:03.000Z",
        time: 0,
        _resourceType: "websocket",
        request: { method: "GET", url: "wss://shop.example.com/live", headers: [{ name: "Sec-WebSocket-Key", value: "k" }, { name: "Origin", value: "https://shop.example.com" }] },
        response: { status: 101, statusText: "Switching Protocols", headers: [], content: { size: 0, mimeType: "" } },
        _webSocketMessages: [
          { type: "send", time: 1, opcode: 1, data: '{"sub":"prices"}' },
          { type: "receive", time: 2, opcode: 1, data: "ok" },
        ],
      },
      { startedDateTime: "x", time: 0, request: { method: "GET", url: "data:image/png;base64,AAAA", headers: [] }, response: { status: 200, headers: [], content: {} } },
    ],
  },
};

describe("HAR", () => {
  const c = harToCollection(JSON.stringify(HAR));

  it("groups requests by host", () => {
    expect(c.name).toBe("Shop");
    expect(c.items.map((i) => (i.kind === "folder" ? { [i.name]: i.items.map((x) => x.name) } : i.name))).toEqual([
      { "shop.example.com": ["GET /api/items", "POST /api/login", "WS /live"] },
      { "cdn.example.com": ["POST /upload"] },
    ]);
    expect(c.warnings).toEqual(["跳过了 1 个不是 HTTP 的条目。"]);
  });

  it("converts requests and keeps responses as examples", () => {
    const shop = c.items[0] as Obj;
    const get = shop.items[0].json;
    expect(get.http.headers).toEqual([{ name: "accept", value: "application/json" }, { name: "cookie", value: "sid=1" }]);
    expect(get.http.params).toEqual([{ name: "page", value: "1", type: "query" }, { name: "q", value: "a%20b", type: "query" }]);
    expect(get.examples[0].response).toEqual({ status: 200, statusText: "OK", headers: [{ name: "content-type", value: "application/json" }], body: { type: "json", data: '{\n  "a": [\n    1\n  ]\n}' } });
    const login = shop.items[1].json;
    expect(login.http.body).toEqual({ type: "form-urlencoded", data: [{ name: "user", value: "ada" }, { name: "pass", value: "p&w" }] });
    const ws = shop.items[2].json;
    expect(ws.websocket).toEqual({ url: "wss://shop.example.com/live", headers: [{ name: "Origin", value: "https://shop.example.com" }], message: { type: "json", data: '{"sub":"prices"}' } });
    const upload = (c.items[1] as Obj).items[0].json;
    expect(upload.http.body.data).toEqual([{ name: "file", type: "file", value: ["a.png"], contentType: "image/png" }, { name: "n", type: "text", value: "1" }]);
  });

  it("is flat for a single host and can skip examples", () => {
    const one = harToCollection({ log: { entries: [HAR.log.entries[0], HAR.log.entries[1]] } }, { examples: false });
    expect(one.name).toBe("shop.example.com");
    expect(one.items.map((i) => i.kind)).toEqual(["request", "request"]);
    expect((one.items[0] as Obj).json.examples).toBeUndefined();
  });
});

const HTTP_FILE = `@host = api.example.com
@token = {{$processEnv API_TOKEN}}

### List users
# @no-redirect
GET https://{{host}}/users
    ?page=1
    &size=20
Accept: application/json

### Create user
// @name createUser
POST https://{{host}}/users HTTP/1.1
Content-Type: application/json
Authorization: Bearer {{token}}

{
  "id": "{{$guid}}",
  "name": "Ada"
}

> {%
  client.test("ok", function() { client.assert(response.status === 201); });
%}

###
# @name login
POST https://{{host}}/login
Content-Type: application/x-www-form-urlencoded

user=ada
&pass={{createUser.response.body.$.id}}

###
POST https://{{host}}/upload
Content-Type: multipart/form-data; boundary=WebAppBoundary

--WebAppBoundary
Content-Disposition: form-data; name="title"

hello
--WebAppBoundary
Content-Disposition: form-data; name="file"; filename="a.png"
Content-Type: image/png

< ./a.png
--WebAppBoundary--

### Query
POST https://{{host}}/graphql
X-REQUEST-TYPE: GraphQL

query ($id: ID!) {
  user(id: $id) { name }
}

{"id": "1"}

### Socket
WEBSOCKET wss://{{host}}/ws
Content-Type: application/json

{"op": "sub"}
===
{"op": "ping"}

### Greeter
GRPC localhost:50051/hello.Greeter/SayHello

{"name": "Ada"}

###
curl -X DELETE https://{{host}}/users/1 -H 'X-A: 1'

###
GET /relative
Host: {{host}}

###
PUT https://{{host}}/raw
Content-Type: application/octet-stream

< ./payload.bin
`;

describe(".http files", () => {
  const c = httpTextToCollection(HTTP_FILE, "requests");
  const get = (name: string) => (c.items.find((i) => i.name === name) as Obj).json;

  it("splits requests and names them", () => {
    expect(c.items.map((i) => i.name)).toEqual(["List users", "Create user", "login", "POST /upload", "Query", "Socket", "Greeter", "DELETE /users/1", "GET /relative", "PUT /raw"]);
  });

  it("turns file variables into collection variables", () => {
    expect(c.root.request).toEqual({
      variables: [
        { name: "host", value: "api.example.com" },
        { name: "token", value: "{{process.env.API_TOKEN}}" },
      ],
    });
  });

  it("reads request lines, multi-line queries, headers and bodies", () => {
    const list = get("List users");
    expect(list.http).toEqual({
      method: "GET",
      url: "https://{{host}}/users?page=1&size=20",
      headers: [{ name: "Accept", value: "application/json" }],
      params: [{ name: "page", value: "1", type: "query" }, { name: "size", value: "20", type: "query" }],
      auth: "inherit",
    });
    expect(list.settings.followRedirects).toBe(false);
    const create = get("Create user");
    expect(create.http.body).toEqual({ type: "json", data: '{\n  "id": "{{$guid}}",\n  "name": "Ada"\n}' });
    expect(get("login").http.body).toEqual({ type: "form-urlencoded", data: [{ name: "user", value: "ada" }, { name: "pass", value: "{{createUser.response.body.$.id}}" }] });
    expect(get("POST /upload").http.body).toEqual({
      type: "multipart-form",
      data: [
        { name: "title", type: "text", value: "hello" },
        { name: "file", type: "file", value: ["./a.png"], contentType: "image/png" },
      ],
    });
    expect(get("POST /upload").http.headers).toEqual([{ name: "Content-Type", value: "multipart/form-data" }]);
    expect(get("GET /relative").http.url).toBe("http://{{host}}/relative");
    expect(get("PUT /raw").http.body).toEqual({ type: "file", data: [{ filePath: "./payload.bin", contentType: "application/octet-stream", selected: true }] });
  });

  it("reads GraphQL, WebSocket, gRPC and curl requests", () => {
    expect(get("Query").graphql).toEqual({ method: "POST", url: "https://{{host}}/graphql", body: { query: "query ($id: ID!) {\n  user(id: $id) { name }\n}", variables: '{"id": "1"}' }, auth: "inherit" });
    expect(get("Socket").websocket.message).toEqual([
      { title: "message 1", selected: true, message: { type: "json", data: '{"op": "sub"}' } },
      { title: "message 2", selected: false, message: { type: "json", data: '{"op": "ping"}' } },
    ]);
    expect(get("Greeter").grpc).toEqual({ url: "grpc://localhost:50051", method: "/hello.Greeter/SayHello", message: [{ title: "message 1", message: '{"name": "Ada"}' }], auth: "inherit" });
    expect(get("DELETE /users/1").http).toMatchObject({ method: "DELETE", url: "https://{{host}}/users/1", headers: [{ name: "X-A", value: "1" }] });
  });

  it("warns about what .http features cannot carry over", () => {
    expect(c.warnings).toEqual([
      "requests #3：JetBrains 的响应处理脚本使用 client API，未导入，请改写为测试脚本。",
      "requests #4：引用其他请求结果的变量（createUser.response.body.$.id）需要改用变量提取或脚本。",
    ]);
  });

  it("imports JetBrains environment files, with private values as secrets", () => {
    const multi = httpFilesToCollection([
      { path: "api/users.http", text: "GET https://{{host}}/users\n" },
      { path: "api/orders.http", text: "### All\nGET https://{{host}}/orders\n" },
      { path: "api/http-client.env.json", text: JSON.stringify({ dev: { host: "localhost:8080", token: "" }, prod: { host: "api.example.com" }, $shared: { v: "1" } }) },
      { path: "api/http-client.private.env.json", text: JSON.stringify({ dev: { token: "dev-secret" }, prod: { token: "prod-secret" } }) },
    ]);
    expect(multi.items.map((i) => (i.kind === "folder" ? { [i.name]: i.items.map((x) => x.name) } : i.name))).toEqual([{ users: ["GET /users"] }, { orders: ["All"] }]);
    expect(multi.environments.map((e) => e.json)).toEqual([
      { name: "dev", variables: [{ name: "v", value: "1" }, { name: "host", value: "localhost:8080" }, { secret: true, name: "token" }] },
      { name: "prod", variables: [{ name: "v", value: "1" }, { name: "host", value: "api.example.com" }, { secret: true, name: "token" }] },
    ]);
    expect(multi.secrets).toEqual([
      { environment: "dev", name: "token", value: "dev-secret" },
      { environment: "prod", name: "token", value: "prod-secret" },
    ]);
  });
});

const SDL = `
"""A user"""
type User { id: ID! name: String posts(first: Int = 10): [Post!]! friend: User }
type Post { id: ID! title: String author: User }
union SearchResult = User | Post
enum Role { ADMIN USER }
input NewUser { name: String! role: Role! tags: [String!] nickname: String }
type Query {
  "Find a user"
  user(id: ID!): User
  search(term: String!, limit: Int = 5): [SearchResult!]!
  me: User
}
type Mutation { createUser(input: NewUser!): User }
type Subscription { userCreated: User }
`;

describe("GraphQL schemas", () => {
  it("generates one request per root field", () => {
    const c = graphqlSchemaToCollection(SDL, { url: "https://api.example.com/graphql", name: "Users" });
    expect(c.name).toBe("Users");
    expect(c.items.map((i) => (i.kind === "folder" ? { [i.name]: i.items.map((x) => x.name) } : i.name))).toEqual([
      { Query: ["user", "search", "me"] },
      { Mutation: ["createUser"] },
      { Subscription: ["userCreated"] },
    ]);
    const user = ((c.items[0] as Obj).items[0] as Obj).json;
    expect(user.info.type).toBe("graphql");
    expect(user.graphql.url).toBe("https://api.example.com/graphql");
    expect(user.docs).toBe("Find a user");
    expect(c.warnings).toEqual([]);
  });

  it("writes depth-limited selections and variable templates", () => {
    const schema = buildGraphqlSchema(SDL);
    expect(operationForField(schema, "query", "user", 2)).toEqual({
      query: "query user($id: ID!) {\n  user(id: $id) {\n    id\n    name\n    posts {\n      id\n      title\n    }\n  }\n}",
      variables: { id: "" },
    });
    const search = operationForField(schema, "query", "search", 2);
    expect(search.query).toContain("... on User {");
    expect(search.query).toContain("... on Post {");
    expect(search.variables).toEqual({ term: "", limit: 5 });
    expect(operationForField(schema, "mutation", "createUser").variables).toEqual({ input: { name: "", role: "ADMIN" } });
  });

  it("reads introspection results", () => {
    const introspection = introspectionFromSchema(buildSchema(SDL));
    const c = graphqlSchemaToCollection({ data: introspection });
    expect(c.items).toHaveLength(3);
    expect(c.warnings).toEqual(["请在环境中把 baseUrl 设置为 GraphQL 服务地址。"]);
    expect(graphqlSchemaToCollection(JSON.stringify(introspection)).items).toEqual(c.items);
  });
});

describe("grpcurl and websocat", () => {
  it("imports grpcurl invocations", () => {
    const warnings: string[] = [];
    const item = grpcurlToRequest(`grpcurl -plaintext -H 'authorization: Bearer t' -proto hello.proto -import-path ./protos -d '{"name": "a"} {"name": "b"}' localhost:50051 hello.Greeter/SayHello`, warnings);
    expect(item.json).toEqual({
      info: { name: "SayHello", type: "grpc", seq: 1 },
      grpc: {
        url: "grpc://localhost:50051",
        method: "/hello.Greeter/SayHello",
        protoFilePath: "hello.proto",
        metadata: [{ name: "authorization", value: "Bearer t" }],
        message: [
          { title: "message 1", message: '{\n  "name": "a"\n}' },
          { title: "message 2", message: '{\n  "name": "b"\n}' },
        ],
        auth: "inherit",
      },
    });
    expect(warnings).toEqual(["请在请求默认设置中添加 .proto 文件和导入路径（-proto / -import-path）。"]);
  });

  it("reads TLS, dotted methods and stdin messages", () => {
    const item = grpcurlToRequest(`echo '{"id": 1}' | grpcurl -d @ api.example.com:443 pkg.Users.Get`);
    expect((item.json as Obj).grpc).toMatchObject({ url: "grpcs://api.example.com:443", method: "/pkg.Users/Get", message: [{ title: "message 1", message: '{\n  "id": 1\n}' }] });
    expect(() => grpcurlToRequest("grpcurl -plaintext localhost:50051 list")).toThrow();
  });

  it("splits JSON message streams", () => {
    expect(splitJsonStream('{"a":"}{"} [1,2]\n{"b":{}}')).toEqual(['{"a":"}{"}', "[1,2]", '{"b":{}}']);
  });

  it("imports websocat invocations", () => {
    const item = websocatToRequest(`printf '%s\\n' '{"op":"sub"}' 'ping' | websocat -H 'Authorization: Bearer x' --origin https://app.example.com --ping-interval 30 wss://ws.example.com/feed`);
    expect(item.json).toEqual({
      info: { name: "ws.example.com/feed", type: "websocket", seq: 1 },
      websocket: {
        url: "wss://ws.example.com/feed",
        headers: [
          { name: "Authorization", value: "Bearer x" },
          { name: "Origin", value: "https://app.example.com" },
        ],
        message: [
          { title: "message 1", selected: true, message: { type: "json", data: '{"op":"sub"}' } },
          { title: "message 2", selected: false, message: { type: "text", data: "ping" } },
        ],
        auth: "inherit",
      },
      settings: { timeout: 0, keepAliveInterval: 30000 },
    });
    expect(() => websocatToRequest("websocat -s 8080")).toThrow();
  });
});

describe("single-file OpenCollection", () => {
  it("splits a bundle into files and keeps secret values out", () => {
    const bundle = `opencollection: 1.0.0
info:
  name: Bundle
config:
  environments:
    - name: dev
      variables:
        - name: host
          value: localhost
        - name: token
          secret: true
          value: abc
items:
  - info:
      name: Users
      type: folder
      seq: 1
    request:
      auth: inherit
    items:
      - info:
          name: List
          type: http
          seq: 1
        http:
          method: GET
          url: "{{host}}/users"
  - info:
      name: Ping
      type: http
      seq: 2
    http:
      method: GET
      url: "{{host}}/ping"
bundled: true
`;
    const c = openCollectionBundleToCollection(bundle);
    expect(c.root).toEqual({ opencollection: "1.0.0", info: { name: "Bundle" }, bundled: false });
    expect(c.environments).toEqual([{ name: "dev", json: { name: "dev", variables: [{ name: "host", value: "localhost" }, { name: "token", secret: true }] } }]);
    expect(c.secrets).toEqual([{ environment: "dev", name: "token", value: "abc" }]);
    expect(c.items[0]).toEqual({
      kind: "folder",
      name: "Users",
      folder: { info: { name: "Users", type: "folder", seq: 1 }, request: { auth: "inherit" } },
      items: [{ kind: "request", name: "List", json: { info: { name: "List", type: "http", seq: 1 }, http: { method: "GET", url: "{{host}}/users" } } }],
    });
    expect(() => openCollectionBundleToCollection("opencollection: 2.0.0\n")).toThrow();
  });
});

describe("detection and entry points", () => {
  it("detects pasted text", () => {
    expect(detectTextFormat("curl https://x.io")).toBe("curl");
    expect(detectTextFormat("grpcurl -plaintext localhost:1 a.B/C")).toBe("grpcurl");
    expect(detectTextFormat("echo hi | websocat ws://x")).toBe("websocat");
    expect(detectTextFormat(postmanV21)).toBe("postman");
    expect(detectTextFormat(postmanEnv)).toBe("postman");
    expect(detectTextFormat(petstore)).toBe("openapi");
    expect(detectTextFormat(insomniaV5)).toBe("insomnia");
    expect(detectTextFormat(JSON.stringify(HAR))).toBe("har");
    expect(detectTextFormat(SDL)).toBe("graphql");
    expect(detectTextFormat(HTTP_FILE)).toBe("http");
    expect(detectTextFormat("opencollection: 1.0.0\ninfo:\n  name: x\n")).toBe("opencollection");
    expect(detectTextFormat("$kind: http-request\nurl: x\n")).toBe("postman-v3");
    expect(detectTextFormat("meta {\n  name: A\n  type: http\n}\n")).toBe("bruno");
    expect(detectTextFormat("hello world")).toBeNull();
  });

  it("detects file sets", () => {
    expect(detectImportFormat([{ path: "c/bruno.json", text: "{}" }, { path: "c/a.bru", text: "" }])).toBe("bruno");
    expect(detectImportFormat([{ path: "p/x.request.yaml", text: "" }])).toBe("postman-v3");
    expect(detectImportFormat([{ path: "a.http", text: "" }])).toBe("http");
    expect(detectImportFormat([{ path: "schema.graphql", text: SDL }])).toBe("graphql");
    expect(detectImportFormat([{ path: "env.json", text: postmanEnv }, { path: "c.json", text: postmanV21 }])).toBe("postman");
  });

  it("imports through the lazy entry point", async () => {
    const curl = await importText("curl -X POST https://x.io/a -d 'a=1'");
    expect(curl.kind).toBe("request");
    if (curl.kind === "request") expect((curl.item.json as Obj).http.method).toBe("POST");
    const postman = await importFiles([{ path: "c.json", text: postmanV21 }, { path: "e.json", text: postmanEnv }]);
    expect(postman.kind === "collection" && postman.collection.environments.map((e) => e.name)).toEqual(["Production"]);
    const openapi = await importText(petstore, { groupBy: "path" });
    expect(openapi.kind === "collection" && openapi.collection.items[0].name).toBe("pets");
    const gql = await importText(SDL, { graphqlUrl: "https://g", name: "G" });
    expect(gql.kind === "collection" && gql.collection.name).toBe("G");
    await expect(importText("nonsense")).rejects.toThrow("无法识别");
  });
});
