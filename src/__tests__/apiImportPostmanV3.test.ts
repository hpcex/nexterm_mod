import { describe, expect, it } from "vitest";
import { isPostmanV3, postmanV3ToCollection } from "../utils/apiImport/postmanV3";
import type { ImportFile } from "../utils/apiImport/types";

type Obj = Record<string, any>;

// A collection as `postman workspace pull` / `postman collection migrate` writes it.
const files: ImportFile[] = [
  {
    path: "postman/collections/Bookstore API/.resources/definition.yaml",
    text: `$kind: collection
name: Bookstore API
description: Books and authors
variables:
  - key: base_url
    value: 'https://api.bookstore.com/v1'
  - key: apiToken
    secret: true
auth:
  type: bearer
  credentials:
    - key: token
      value: '{{apiToken}}'
scripts:
  - type: http:beforeRequest
    code: |-
      pm.variables.set('ts', Date.now());
    language: text/javascript
`,
  },
  {
    path: "postman/collections/Bookstore API/get all books.request.yaml",
    text: `$kind: http-request
method: GET
url: '{{base_url}}/books?limit=10'
order: 2000
queryParams:
  - key: limit
    value: '10'
scripts:
  - type: afterResponse
    code: |-
      pm.test('ok', () => pm.response.to.have.status(200));
`,
  },
  {
    path: "postman/collections/Bookstore API/get-book-by-id.request.yaml",
    text: `$kind: http-request
name: 'get book by :id'
method: GET
url: '{{base_url}}/books/:id'
order: 1000
pathVariables:
  - key: id
    value: '1'
examples: ./.resources/get-book-by-id.resources/examples/
`,
  },
  {
    path: "postman/collections/Bookstore API/.resources/get-book-by-id.resources/examples/200 OK.example.yaml",
    text: `$kind: http-example
name: 200 OK
request:
  method: GET
  url: https://api.bookstore.com/v1/books/1
response:
  statusCode: 200
  statusText: OK
  headers:
    - key: Content-Type
      value: application/json
  body:
    type: json
    content: '{"id":1,"title":"Dune"}'
order: 1000
`,
  },
  {
    path: "postman/collections/Bookstore API/Authors/.resources/definition.yaml",
    text: `$kind: collection
description: Author endpoints
order: 3000
auth:
  type: basic
  credentials:
    username: admin
    password: '{{adminPass}}'
`,
  },
  {
    path: "postman/collections/Bookstore API/Authors/add author.request.yaml",
    text: `$kind: http-request
method: POST
url: '{{base_url}}/authors'
headers:
  Content-Type: application/json
body:
  type: json
  content: |-
    {
      "name": "Frank Herbert"
    }
auth:
  type: noauth
settings:
  followRedirects: false
  disableUrlEncoding: true
`,
  },
  {
    path: "postman/collections/Bookstore API/Authors/upload.request.yaml",
    text: `$kind: http-request
method: POST
url: '{{base_url}}/authors/photo'
order: 500
body:
  type: formdata
  content:
    - key: file
      type: file
      src: ./photo.jpg
    - key: note
      type: text
      value: hello
`,
  },
  {
    path: "postman/collections/Bookstore API/search.request.yaml",
    text: `$kind: graphql-request
url: '{{base_url}}/graphql'
query: 'query { books { id } }'
variables: '{"a": 1}'
order: 4000
`,
  },
  {
    path: "postman/collections/Bookstore API/Greeter.request.yaml",
    text: `$kind: grpc-request
url: grpc.example.com:443
methodPath: helloworld.Greeter/SayHello
message:
  content: '{"name": "Ada"}'
metadata:
  - key: x-tenant
    value: acme
settings:
  secureConnection: true
scripts:
  - type: afterResponse
    code: pm.test('ok', () => pm.expect(pm.response.code).to.eql(0));
order: 5000
`,
  },
  {
    path: "postman/collections/Bookstore API/feed.request.yaml",
    text: `$kind: websocket-request
url: wss://ws.bookstore.com/feed
messages: ./.resources/feed.resources/messages/
order: 6000
`,
  },
  {
    path: "postman/collections/Bookstore API/.resources/feed.resources/messages/subscribe.message.yaml",
    text: `$kind: websocket-message
content: '{"op":"subscribe"}'
contentType: json
`,
  },
  {
    path: "postman/collections/Bookstore API/broker.request.yaml",
    text: `$kind: mqtt-request
url: mqtt://broker
order: 7000
`,
  },
  {
    path: "postman/environments/Staging.environment.yaml",
    text: `name: Staging
values:
  - key: base_url
    value: 'https://staging.bookstore.com/v1'
  - key: apiToken
    secret: true
  - key: debug
    value: 'true'
    disabled: true
`,
  },
];

describe("Postman Collection v3", () => {
  it("is detected from its file names", () => {
    expect(isPostmanV3(files)).toBe(true);
    expect(isPostmanV3([{ path: "a.json", text: "{}" }])).toBe(false);
  });

  const c = postmanV3ToCollection(files);

  it("builds the tree in `order`, with folder definitions", () => {
    const tree = (items: Obj[]): unknown => items.map((i) => (i.kind === "folder" ? { [i.name]: tree(i.items) } : i.name));
    expect(c.name).toBe("Bookstore API");
    expect(tree(c.items)).toEqual(["get book by :id", "get all books", { Authors: ["upload", "add author"] }, "search", "Greeter", "feed"]);
  });

  it("converts the collection definition", () => {
    expect(c.root.request).toEqual({
      auth: { type: "bearer", token: "{{apiToken}}" },
      variables: [
        { name: "base_url", value: "https://api.bookstore.com/v1" },
        { name: "apiToken", value: "" },
      ],
      scripts: [{ type: "before-request", code: "bru.setVar('ts', Date.now());" }],
    });
    expect(c.root.docs).toEqual({ content: "Books and authors", type: "text/markdown" });
  });

  it("converts HTTP requests, examples and settings", () => {
    const byId = c.items[0] as Obj;
    expect(byId.json.http).toEqual({
      method: "GET",
      url: "{{base_url}}/books/:id",
      params: [{ name: "id", value: "1", type: "path" }],
      auth: "inherit",
    });
    expect(byId.json.examples).toEqual([
      {
        name: "200 OK",
        request: { url: "https://api.bookstore.com/v1/books/1", method: "GET" },
        response: { status: 200, statusText: "OK", headers: [{ name: "Content-Type", value: "application/json" }], body: { type: "json", data: '{"id":1,"title":"Dune"}' } },
      },
    ]);
    const all = c.items[1] as Obj;
    expect(all.json.runtime.scripts).toEqual([{ type: "after-response", code: "test('ok', () => expect(res.getStatus()).to.equal(200));" }]);
    const authors = c.items[2] as Obj;
    expect(authors.folder.request.auth).toEqual({ type: "basic", username: "admin", password: "{{adminPass}}" });
    expect(authors.folder.docs).toEqual({ content: "Author endpoints", type: "text/markdown" });
    const add = authors.items[1];
    expect(add.json.http.headers).toEqual([{ name: "Content-Type", value: "application/json" }]);
    expect(add.json.http.body).toEqual({ type: "json", data: '{\n  "name": "Frank Herbert"\n}' });
    expect(add.json.http.auth).toBeUndefined();
    expect(add.json.settings).toMatchObject({ encodeUrl: false, followRedirects: false });
    expect(authors.items[0].json.http.body).toEqual({
      type: "multipart-form",
      data: [
        { name: "file", type: "file", value: ["./photo.jpg"] },
        { name: "note", type: "text", value: "hello" },
      ],
    });
  });

  it("converts GraphQL, gRPC and WebSocket requests", () => {
    expect((c.items[3] as Obj).json.graphql).toEqual({ method: "POST", url: "{{base_url}}/graphql", body: { query: "query { books { id } }", variables: '{"a": 1}' }, auth: "inherit" });
    const grpc = (c.items[4] as Obj).json;
    expect(grpc.grpc).toEqual({
      url: "grpcs://grpc.example.com:443",
      method: "/helloworld.Greeter/SayHello",
      metadata: [{ name: "x-tenant", value: "acme" }],
      message: [{ title: "message 1", message: '{"name": "Ada"}' }],
      auth: "inherit",
    });
    expect(grpc.runtime.scripts).toEqual([{ type: "grpc:after-call-end", code: "test('ok', () => expect(res.getStatus()).to.eql(0));" }]);
    const ws = (c.items[5] as Obj).json;
    expect(ws.websocket).toEqual({
      url: "wss://ws.bookstore.com/feed",
      message: [{ title: "subscribe", selected: true, message: { type: "json", data: '{"op":"subscribe"}' } }],
      auth: "inherit",
    });
  });

  it("imports environments without secret values and warns about the rest", () => {
    expect(c.environments).toEqual([
      {
        name: "Staging",
        json: {
          name: "Staging",
          variables: [
            { name: "base_url", value: "https://staging.bookstore.com/v1" },
            { secret: true, name: "apiToken" },
            { name: "debug", value: "true", disabled: true },
          ],
        },
      },
    ]);
    expect(c.secrets).toEqual([]);
    expect(c.warnings).toContain("broker：不支持 mqtt-request 类型的请求，已跳过。");
    expect(c.warnings.some((w) => w.includes("秘密变量"))).toBe(true);
  });

  it("reads the single-document form", () => {
    const doc = {
      $kind: "collection",
      name: "Single",
      items: [
        { $kind: "collection", name: "Folder", items: [{ $kind: "http-request", name: "Inner", method: "DELETE", url: "https://x/1" }] },
        { $kind: "http-request", name: "Outer", method: "GET", url: "https://x/?a=1", queryParams: { a: "1" }, examples: [{ $kind: "http-example", name: "ok", response: { statusCode: 204, statusText: "No Content", body: { type: "text", content: "" } } }] },
      ],
    };
    const single = postmanV3ToCollection([{ path: "single.json", text: JSON.stringify(doc) }]);
    expect(single.name).toBe("Single");
    expect(single.items.map((i) => i.name)).toEqual(["Folder", "Outer"]);
    const outer = single.items[1] as Obj;
    expect(outer.json.http.params).toEqual([{ name: "a", value: "1", type: "query" }]);
    expect(outer.json.examples[0].response).toEqual({ status: 204, statusText: "No Content", body: { type: "text", data: "" } });
  });
});
