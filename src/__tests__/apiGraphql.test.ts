import { describe, expect, it } from "vitest";
import { buildSchema, getIntrospectionQuery, graphqlSync } from "graphql";
import i18n from "../i18n";
import { docType, operationsOf, prettifyQuery, queryForOperation, rootTypes, schemaFromIntrospection, schemaFromText, searchSchema } from "../utils/apiGraphql";
import { completeMessage, connectionInit, parseTransport, stripJsonComments, subscribeMessage, subscriptionItem, variablesForWire } from "../utils/apiGraphqlWire";

const SDL = `
"""A person"""
type User implements Node { id: ID! name: String @deprecated(reason: "use fullName") fullName: String posts(first: Int = 10): [Post!]! }
interface Node { id: ID! }
type Post implements Node { id: ID! title: String }
union Result = User | Post
enum Role { ADMIN USER }
input NewUser { name: String! role: Role }
type Query { user(id: ID!): User search(q: String): [Result] }
type Mutation { addUser(input: NewUser!): User }
type Subscription { userAdded: User }
`;

describe("graphql documents", () => {
  it("lists operations and separates one", () => {
    const q = `query A { user(id: "{{id}}") { ...F } }\nmutation B { addUser(input: {name: "x"}) { id } }\nfragment F on User { id name }`;
    expect(operationsOf(q)).toEqual([
      { name: "A", type: "query" },
      { name: "B", type: "mutation" },
    ]);
    const a = queryForOperation(q, "A");
    expect(a).toContain("query A");
    expect(a).toContain("fragment F on User");
    expect(a).not.toContain("mutation B");
    expect(operationsOf("query { x(n: {{n}}) }")).toBeNull();
    expect(operationsOf("  ")).toEqual([]);
    expect(operationsOf("subscription S { userAdded { id } }")).toEqual([{ name: "S", type: "subscription" }]);
  });

  it("formats without losing comments", () => {
    expect(prettifyQuery("query{user(id:1){id}}")).toEqual({ ok: true, text: "{\n  user(id: 1) {\n    id\n  }\n}" });
    expect(prettifyQuery("# hi\nquery { a }")).toEqual({ ok: false, reason: "comments" });
    expect(prettifyQuery("query {")).toMatchObject({ ok: false, reason: "syntax" });
  });
});

describe("graphql schemas", () => {
  const sdlSchema = buildSchema(SDL);
  const introspection = graphqlSync({ schema: sdlSchema, source: getIntrospectionQuery({ descriptions: true }) }).data;

  it("builds from introspection and from files", () => {
    const s = schemaFromIntrospection(introspection);
    expect(rootTypes(s)).toEqual([
      { op: "query", name: "Query" },
      { op: "mutation", name: "Mutation" },
      { op: "subscription", name: "Subscription" },
    ]);
    expect(schemaFromText(SDL).getType("User")).toBeTruthy();
    expect(schemaFromText(JSON.stringify({ data: introspection })).getType("Post")).toBeTruthy();
    expect(schemaFromText(JSON.stringify(introspection)).getType("Role")).toBeTruthy();
  });

  it("describes types for the docs", () => {
    const user = docType(sdlSchema, "User")!;
    expect(user.kind).toBe("object");
    expect(user.description).toBe("A person");
    expect(user.related).toEqual(["Node"]);
    const posts = user.fields.find((f) => f.name === "posts")!;
    expect(posts).toMatchObject({ type: "[Post!]!", typeName: "Post", args: [{ name: "first", type: "Int", defaultValue: "10" }] });
    expect(user.fields.find((f) => f.name === "name")?.deprecated).toBe("use fullName");
    expect(docType(sdlSchema, "Result")).toMatchObject({ kind: "union", related: ["User", "Post"] });
    expect(docType(sdlSchema, "Role")?.enumValues.map((v) => v.name)).toEqual(["ADMIN", "USER"]);
    expect(docType(sdlSchema, "NewUser")?.fields.map((f) => f.type)).toEqual(["String!", "Role"]);
    expect(docType(sdlSchema, "Nope")).toBeNull();
    expect(searchSchema(sdlSchema, "user").slice(0, 3)).toEqual([{ type: "User" }, { type: "NewUser" }, { type: "Query", field: "user" }]);
  });
});

describe("graphql over websocket", () => {
  it("strips comments from variables", () => {
    expect(stripJsonComments('{ "a": "//not", /* c */ "b": {{n}} } // end')).toBe('{ "a": "//not",  "b": {{n}} } ');
    expect(stripJsonComments('{"s": "a\\"//b"}')).toBe('{"s": "a\\"//b"}');
    expect(variablesForWire(" // nothing\n")).toBe("{}");
  });

  it("speaks graphql-transport-ws", () => {
    expect(connectionInit()).toBe('{"type":"connection_init"}');
    expect(subscribeMessage("1", 'subscription { a(x: "q") }', '{ "n": {{n}} }', "S")).toBe('{"id":"1","type":"subscribe","payload":{"query":"subscription { a(x: \\"q\\") }","variables":{ "n": {{n}} },"operationName":"S"}}');
    expect(completeMessage("1")).toBe('{"id":"1","type":"complete"}');
    expect(parseTransport('{"type":"next","id":"1","payload":{"data":{"a":1}}}')).toEqual({ type: "next", id: "1", payload: { data: { a: 1 } } });
    expect(parseTransport('{"type":"connection_ack"}')).toEqual({ type: "connection_ack", payload: undefined });
    expect(parseTransport("hello")).toEqual({ type: "other", raw: "hello" });
  });

  it("opens the subscription with the request's URL, headers and auth", () => {
    const item = subscriptionItem({
      info: { name: "live", type: "graphql" },
      graphql: { url: "{{base}}/graphql", headers: [{ name: "X-A", value: "1" }, { name: "sec-websocket-protocol", value: "old" }], auth: { type: "bearer", token: "t" } },
      settings: { timeout: 5000, encodeUrl: true },
      runtime: { variables: [{ name: "base", value: "https://h" }], scripts: [] },
    });
    expect(item).toEqual({
      info: { name: "live", type: "websocket" },
      websocket: {
        url: "{{base}}/graphql",
        headers: [
          { name: "X-A", value: "1" },
          { name: "Sec-WebSocket-Protocol", value: "graphql-transport-ws, graphql-ws" },
        ],
        auth: { type: "bearer", token: "t" },
      },
      settings: { timeout: 5000 },
      runtime: { variables: [{ name: "base", value: "https://h" }] },
    });
  });

  it("has the editor's strings in both languages", () => {
    for (const lng of ["zh-CN", "en-US"]) {
      for (const k of ["api.gql.query", "api.gql.subscribe", "api.gql.state.open", "api.gql.noSchemaHint"]) expect(i18n.exists(k, { lng }), `${lng} ${k}`).toBe(true);
    }
  });
});
