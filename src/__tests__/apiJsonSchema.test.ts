import { describe, expect, it } from "vitest";
import { jsonCursor, jsonSchemaCompletions, schemaAt, type JsonSchema } from "../utils/apiJsonSchema";

// Shaped like `grpc::message_schema`: the root is the message, nested messages via $defs.
const schema: JsonSchema = {
  type: "object",
  title: "demo.CreateUser",
  properties: {
    name: { type: "string", description: "Display name", "x-proto-type": "string" },
    role: { $ref: "#/$defs/demo.Role", "x-proto-type": "demo.Role" },
    active: { type: "boolean" },
    address: { $ref: "#/$defs/demo.Address" },
    tags: { type: "array", items: { type: "string" } },
    friends: { type: "array", items: { $ref: "#/$defs/demo.Address" } },
    labels: { type: "object", additionalProperties: { $ref: "#/$defs/demo.Role" } },
    at: { type: "string", examples: ["1970-01-01T00:00:00Z"] },
  },
  $defs: {
    "demo.Role": { type: "string", enum: ["ROLE_UNSPECIFIED", "ADMIN", "USER"] },
    "demo.Address": { type: "object", properties: { city: { type: "string" }, zip: { type: "string" } } },
  },
};

const at = (s: string) => {
  const pos = s.indexOf("|");
  return { text: s.slice(0, pos) + s.slice(pos + 1), pos };
};

describe("jsonCursor", () => {
  it("finds a key being typed and the keys already there", () => {
    const { text, pos } = at('{ "name": "a", "ro|" }');
    expect(jsonCursor(text, pos)).toEqual({ path: [], at: "key", from: 15, to: 19, prefix: "ro", quoted: true, present: ["name"] });
  });

  it("finds values inside nested objects and lists", () => {
    let c = at('{ "address": { "city": | } }');
    expect(jsonCursor(c.text, c.pos)).toMatchObject({ path: ["address", "city"], at: "value", prefix: "" });
    c = at('{ "friends": [ {}, { "c|');
    expect(jsonCursor(c.text, c.pos)).toMatchObject({ path: ["friends", 1], at: "key", prefix: "c" });
    c = at('{ "tags": ["a", "b", |');
    expect(jsonCursor(c.text, c.pos)).toMatchObject({ path: ["tags", 2], at: "value" });
  });

  it("skips {{variables}} and escaped quotes, nothing inside a variable", () => {
    let c = at('{ "name": "say \\"hi\\"", "x": {{id}}, |');
    expect(jsonCursor(c.text, c.pos)).toMatchObject({ at: "key", present: ["name", "x"] });
    c = at('{ "name": {{na|');
    expect(jsonCursor(c.text, c.pos)).toBeNull();
  });

  it("has nothing to complete right after a value", () => {
    const { text, pos } = at('{ "name": "a" |}');
    expect(jsonCursor(text, pos)).toBeNull();
  });
});

describe("schemaAt", () => {
  it("follows refs, list items and map values", () => {
    expect(schemaAt(schema, ["friends", 0, "city"])).toEqual({ type: "string" });
    expect(schemaAt(schema, ["labels", "anything"])?.enum).toEqual(["ROLE_UNSPECIFIED", "ADMIN", "USER"]);
    expect(schemaAt(schema, ["nope"])).toBeUndefined();
  });
});

describe("jsonSchemaCompletions", () => {
  it("offers the missing property names with a value skeleton", () => {
    const { text, pos } = at('{ "name": "a", "|" }');
    const r = jsonSchemaCompletions(schema, text, pos, false)!;
    expect(r.options.map((o) => o.label)).toEqual(["role", "active", "address", "tags", "friends", "labels", "at"]);
    expect(r.options.find((o) => o.label === "address")?.apply).toBe('"address": {}');
    expect(r.options.find((o) => o.label === "tags")?.apply).toBe('"tags": []');
    // The auto-closed quote after the cursor is replaced too.
    expect(r.to).toBe(pos + 1);
  });

  it("does not repeat the colon when it is already there", () => {
    const { text, pos } = at('{ "na|": "x" }');
    const r = jsonSchemaCompletions(schema, text, pos, false)!;
    expect(r.options).toEqual([expect.objectContaining({ label: "name", apply: '"name"', detail: "string", info: "Display name" })]);
  });

  it("lists every key only when asked", () => {
    const { text, pos } = at("{\n  |\n}");
    expect(jsonSchemaCompletions(schema, text, pos, false)).toBeNull();
    expect(jsonSchemaCompletions(schema, text, pos, true)?.options).toHaveLength(8);
  });

  it("offers enum values, booleans and examples", () => {
    let c = at('{ "role": "AD|" }');
    expect(jsonSchemaCompletions(schema, c.text, c.pos, false)?.options).toEqual([{ label: "ADMIN", apply: '"ADMIN"', type: "enum" }]);
    c = at('{ "active": t|');
    expect(jsonSchemaCompletions(schema, c.text, c.pos, false)?.options.map((o) => o.apply)).toEqual(["true"]);
    c = at('{ "labels": { "k": |');
    expect(jsonSchemaCompletions(schema, c.text, c.pos, true)?.options.map((o) => o.label)).toEqual(["ROLE_UNSPECIFIED", "ADMIN", "USER"]);
    c = at('{ "at": |');
    expect(jsonSchemaCompletions(schema, c.text, c.pos, true)?.options.map((o) => o.apply)).toEqual(['"1970-01-01T00:00:00Z"']);
  });

  it("completes keys of objects in lists", () => {
    const { text, pos } = at('{ "friends": [ { "zip": "1", "| } ] }');
    expect(jsonSchemaCompletions(schema, text, pos, false)?.options.map((o) => o.label)).toEqual(["city"]);
  });
});
