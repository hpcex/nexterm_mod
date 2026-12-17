import { describe, expect, it } from "vitest";
import { buildSchema } from "graphql";
import i18n from "../i18n";
import {
  addValueVariant,
  copyTargetOf,
  credentialFields,
  folderOptions,
  gqlSchemaKey,
  historyLimit,
  nextVariantTitle,
  proxyForm,
  proxyFromForm,
  removeValueVariant,
  renameValueVariant,
  requestTlsChoice,
  tlsChoiceOf,
  insecureOfChoice,
  selectValueVariant,
  valueVariants,
  withRequestTls,
} from "../utils/apiMore";
import { detectImportFormat, detectTextFormat, importFiles, importText } from "../utils/apiImport";
import { protoDirName, protoToCollection, type ProtoDescription } from "../utils/apiImport/proto";
import { postmanFilesToCollection } from "../utils/apiImport/postman";
import { parseTransport, protocolOf, startMessage, stopMessages, subscriptionItem } from "../utils/apiGraphqlWire";
import { hoverText, schemaFromCached } from "../utils/apiGraphql";
import { typedValue, withTypedValue } from "../utils/apiDoc";

describe("copy to another collection", () => {
  it("targets and folders", () => {
    expect(copyTargetOf({ kind: "managed", id: "abc", name: "A" })).toEqual({ collectionId: "abc" });
    expect(copyTargetOf({ kind: "folder", folder: "D:\\c", name: "c" })).toEqual({ folder: "D:\\c" });
    expect(folderOptions(["users/admin", "Users", "orders"]).map((f) => [f.path, f.name, f.depth])).toEqual([
      ["orders", "orders", 0],
      ["Users", "Users", 0],
      ["users/admin", "admin", 1],
    ]);
  });
});

describe("GraphQL schema cache key", () => {
  it("uses the interpolated URL without the operation parameters", () => {
    expect(gqlSchemaKey("id:x", "dev", "https://g/graphql")).toBe("id:x|dev|https://g/graphql");
    expect(gqlSchemaKey("id:x", "dev", "https://g/graphql?query=%7Ba%7D&variables=%7B%7D&v=2#frag")).toBe("id:x|dev|https://g/graphql?v=2");
    expect(gqlSchemaKey("id:x", "", "https://g/graphql?operationName=Q")).toBe("id:x||https://g/graphql");
    expect(gqlSchemaKey("id:x", "prod", "https://g/graphql")).not.toBe(gqlSchemaKey("id:x", "dev", "https://g/graphql"));
  });
  it("rebuilds cached schemas from introspection or SDL", () => {
    const s = schemaFromCached({ sdl: "type Query { a: Int }" });
    expect(s.getQueryType()?.name).toBe("Query");
  });
});

describe("GraphQL hover", () => {
  const schema = buildSchema(`
    """The root"""
    type Query {
      """Finds a user."""
      user(
        """The user id."""
        id: ID!
      ): User
    }
    """A person."""
    type User { name: String }
  `);
  const q = 'query { user(id: "1") { name } }';
  it("describes fields, arguments and types", () => {
    const field = hoverText(schema, q, q.indexOf("user") + 1);
    expect(field?.title).toContain("user");
    expect(field?.description).toBe("Finds a user.");
    const arg = hoverText(schema, q, q.indexOf("id:") + 1);
    expect(arg?.title).toContain("id");
    expect(arg?.description).toBe("The user id.");
    expect(hoverText(schema, q, 0)).toBeNull();
  });
});

describe("variable candidate values", () => {
  it("switches, adds, renames and removes", () => {
    expect(valueVariants("x")).toBeNull();
    const two = addValueVariant("a", "Value 2", "Default");
    expect(two).toEqual([
      { title: "Default", value: "a" },
      { title: "Value 2", value: "", selected: true },
    ]);
    expect(valueVariants(two)).toEqual({ titles: ["Default", "Value 2"], selected: 1 });
    const back = selectValueVariant(two, 0);
    expect(valueVariants(back)?.selected).toBe(0);
    expect((back as { selected?: boolean }[]).filter((v) => v.selected).length).toBe(1);
    // The value editor edits the selected one.
    expect(typedValue(back)).toEqual({ text: "a", type: "string", variants: true });
    expect(withTypedValue(back, "b", "string")).toEqual([
      { title: "Default", value: "b", selected: true },
      { title: "Value 2", value: "" },
    ]);
    expect(valueVariants(renameValueVariant(back, 1, "Staging"))?.titles).toEqual(["Default", "Staging"]);
    expect(nextVariantTitle(two, "Value")).toBe("Value 3");
    expect(removeValueVariant(two, 1)).toBe("a");
    const three = addValueVariant(two, "c");
    expect(valueVariants(removeValueVariant(three, 2))).toEqual({ titles: ["Default", "Value 2"], selected: 0 });
    // A typed value keeps its type as the first candidate.
    expect(addValueVariant({ type: "number", data: "5" }, "n")[0]).toEqual({ title: "Default", value: { type: "number", data: "5" } });
  });
});

describe("collection proxy form", () => {
  it("reads and writes Bruno's shape", () => {
    expect(proxyForm(undefined).mode).toBe("inherit");
    const p = { inherit: false, config: { protocol: "socks5", hostname: "p", port: 1080, auth: { username: "u", password: "s" }, bypassProxy: "localhost" } };
    const f = proxyForm(p);
    expect(f).toEqual({ mode: "on", protocol: "socks5", hostname: "p", port: "1080", authOn: true, username: "u", password: "s", bypassProxy: "localhost" });
    expect(proxyFromForm(f)).toEqual(p);
    expect(proxyFromForm({ ...f, mode: "off", port: "", authOn: false })).toEqual({
      inherit: true,
      disabled: true,
      config: { protocol: "socks5", hostname: "p", auth: { username: "u", password: "s", disabled: true }, bypassProxy: "localhost" },
    });
    expect(proxyForm({ disabled: true, inherit: false, config: { port: "8080" } })).toMatchObject({ mode: "off", port: "8080" });
    expect(proxyFromForm({ ...f, port: "99999" }).config).not.toHaveProperty("port");
  });
});

describe("request certificate check", () => {
  it("keeps a map by request path", () => {
    expect(requestTlsChoice(undefined, "a.yml")).toBe("inherit");
    const m = withRequestTls(undefined, "a.yml", "insecure");
    expect(m).toEqual({ "a.yml": true });
    expect(requestTlsChoice(m, "a.yml")).toBe("insecure");
    const m2 = withRequestTls(m, "b.yml", "verify");
    expect(m2).toEqual({ "a.yml": true, "b.yml": false });
    expect(requestTlsChoice(m2, "b.yml")).toBe("verify");
    expect(withRequestTls(withRequestTls(m2, "a.yml", "inherit"), "b.yml", "inherit")).toBeUndefined();
  });

  it("reads and stores a single choice (an unsaved request's own)", () => {
    expect([true, false, undefined, "x"].map(tlsChoiceOf)).toEqual(["insecure", "verify", "inherit", "inherit"]);
    expect((["insecure", "verify", "inherit"] as const).map(insecureOfChoice)).toEqual([true, false, undefined]);
  });
});

describe("history size and credentials", () => {
  it("clamps like the backend", () => {
    expect(historyLimit(undefined)).toBe(500);
    expect(historyLimit("x")).toBe(500);
    expect(historyLimit(2000.7)).toBe(2000);
    expect(historyLimit(1)).toBe(10);
    expect(historyLimit(1e9)).toBe(100000);
  });
  it("offers the fields a credential has", () => {
    expect(credentialFields({ username: "root", hasPassword: true, hasPassphrase: false })).toEqual(["password", "username"]);
    expect(credentialFields({ username: "", hasPassword: false, hasPassphrase: true })).toEqual(["passphrase"]);
  });
});

const SVC_PROTO = 'syntax = "proto3";\npackage api;\nimport "common/types.proto";\nservice Svc {\n  rpc Get(common.Ref) returns (common.Ref);\n}\n';
const DESC: ProtoDescription = {
  services: [
    {
      name: "api.Svc",
      description: "The service.",
      file: "api/svc.proto",
      methods: [{ name: "Get", path: "/api.Svc/Get", kind: "unary", inputType: "common.Ref", outputType: "common.Ref", description: "Gets one.", example: '{\n  "id": ""\n}' }],
    },
  ],
  protoFiles: ["api/svc.proto"],
  importPaths: ["", "shared"],
};

describe(".proto import", () => {
  it("is detected", () => {
    expect(detectTextFormat(SVC_PROTO)).toBe("proto");
    expect(detectTextFormat("service S {\n  rpc A (X) returns (Y);\n}")).toBe("proto");
    expect(detectImportFormat([{ path: "api/svc.proto", text: SVC_PROTO }])).toBe("proto");
  });

  it("makes a gRPC request per method with the files under protos/", () => {
    const files = [
      { path: "api/svc.proto", text: SVC_PROTO },
      { path: "shared\\common\\types.proto", text: 'syntax = "proto3";\npackage common;\nmessage Ref { string id = 1; }\n' },
      { path: "README.md", text: "x" },
    ];
    const c = protoToCollection(files, DESC, { url: "grpcs://api.example.com" });
    expect(c.name).toBe("Svc");
    expect(c.files?.map((f) => f.path)).toEqual(["protos/Svc/api/svc.proto", "protos/Svc/shared/common/types.proto"]);
    expect(c.root).toEqual({ config: { protobuf: { protoFiles: [{ type: "file", path: "protos/Svc/api/svc.proto" }], importPaths: [{ path: "protos/Svc" }, { path: "protos/Svc/shared" }] } } });
    expect(c.items).toEqual([
      {
        kind: "request",
        name: "Get",
        json: {
          info: { name: "Get", type: "grpc", seq: 1 },
          grpc: { url: "grpcs://api.example.com", method: "/api.Svc/Get", methodType: "unary", protoFilePath: "protos/Svc/api/svc.proto", message: [{ title: "message 1", message: '{\n  "id": ""\n}' }], auth: "inherit" },
          docs: "Gets one.",
        },
      },
    ]);
    // Several services: a folder each.
    const two = protoToCollection(files, { ...DESC, services: [...DESC.services, { ...DESC.services[0], name: "api.Other", description: undefined }] }, { name: "My API" });
    expect(two.name).toBe("My API");
    expect(two.items.map((i) => [i.kind, i.name])).toEqual([
      ["folder", "Svc"],
      ["folder", "Other"],
    ]);
    expect(protoDirName("My API / v1")).toBe("My-API-v1");
    expect(protoDirName("..")).toBe("protos");
    expect(() => protoToCollection(files, { ...DESC, services: [] })).toThrow();
  });

  it("asks the backend to compile", async () => {
    const seen: string[] = [];
    const r = await importText(SVC_PROTO, {
      protoDescribe: async (fs) => {
        seen.push(...fs.map((f) => f.path));
        return DESC;
      },
    });
    expect(seen).toEqual(["pasted.proto"]);
    expect(r.kind === "collection" && r.collection.items.length).toBe(1);
    await expect(importFiles([{ path: "a.proto", text: SVC_PROTO }], { format: "proto" })).rejects.toThrow();
  });
});

describe("Postman environments without a collection", () => {
  it("imports only environments", () => {
    const env = { name: "Staging", values: [{ key: "host", value: "s.example", enabled: true }, { key: "token", value: "t0k3n", type: "secret", enabled: true }], _postman_variable_scope: "environment" };
    const c = postmanFilesToCollection([{ path: "staging.json", text: JSON.stringify(env) }]);
    expect(c.environmentsOnly).toBe(true);
    expect(c.items).toEqual([]);
    expect(c.name).toBe("Staging");
    expect(c.environments).toEqual([{ name: "Staging", json: { name: "Staging", variables: [{ name: "host", value: "s.example" }, { secret: true, name: "token" }] } }]);
    expect(c.secrets).toEqual([{ environment: "Staging", name: "token", value: "t0k3n" }]);
    expect(() => postmanFilesToCollection([{ path: "x.json", text: "{}" }])).toThrow();
  });
});

describe("GraphQL subscriptions over both protocols", () => {
  it("offers both and lets the request choose", () => {
    const offered = subscriptionItem({ graphql: { url: "https://g" } });
    expect((offered.websocket as { headers: { value: string }[] }).headers).toEqual([{ name: "Sec-WebSocket-Protocol", value: "graphql-transport-ws, graphql-ws" }]);
    const chosen = subscriptionItem({ graphql: { url: "https://g", headers: [{ name: "Sec-WebSocket-Protocol", value: "graphql-ws" }] } });
    expect((chosen.websocket as { headers: { value: string }[] }).headers[0].value).toBe("graphql-ws");
    const off = subscriptionItem({ graphql: { url: "https://g", headers: [{ name: "Sec-WebSocket-Protocol", value: "graphql-ws", disabled: true }] } });
    expect((off.websocket as { headers: { value: string }[] }).headers[0].value).toBe("graphql-transport-ws, graphql-ws");
  });
  it("speaks subscriptions-transport-ws", () => {
    expect(protocolOf("graphql-ws")).toBe("legacy");
    expect(protocolOf("graphql-transport-ws")).toBe("transport");
    expect(protocolOf(undefined)).toBe("transport");
    expect(startMessage("1", "subscription { a }", "", "S")).toBe('{"id":"1","type":"start","payload":{"query":"subscription { a }","variables":{},"operationName":"S"}}');
    expect(stopMessages("1", "legacy")).toEqual(['{"id":"1","type":"stop"}', '{"type":"connection_terminate"}']);
    expect(stopMessages("1", "transport")).toEqual(['{"id":"1","type":"complete"}']);
    expect(parseTransport('{"type":"data","id":"1","payload":{"data":{"a":1}}}')).toEqual({ type: "next", id: "1", payload: { data: { a: 1 } } });
    expect(parseTransport('{"type":"ka"}')).toEqual({ type: "ka" });
    expect(parseTransport('{"type":"connection_error","payload":{"message":"no"}}')).toEqual({ type: "error", id: "", payload: { message: "no" } });
  });
});

describe("strings", () => {
  it("are there in both languages", () => {
    const keys = [
      "api.import.f.proto",
      "api.collection.s.proxy",
      "api.more.copy.keepFolders",
      "api.more.missing.choose",
      "api.more.tls.request",
      "api.more.reuse.label",
      "api.more.proxy.hint",
      "api.more.variants.add",
      "api.more.secretRef.f.passphrase",
      "api.more.history.keep",
    ];
    for (const lng of ["zh-CN", "en-US"]) for (const k of keys) expect(i18n.exists(k, { lng }), `${lng} ${k}`).toBe(true);
  });
});
