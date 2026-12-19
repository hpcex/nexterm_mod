import { describe, expect, it } from "vitest";
import { exportCollection, type CollectionData } from "../utils/apiExport";
import { importFiles } from "../utils/apiImport";
import { collectionData } from "../utils/apiPaneOps";

const sample: CollectionData = {
  name: "Orders/Example",
  environments: [{ name: "Production", json: { variables: [{ name: "token", value: "ENV_VALUE" }] } }],
  root: { request: { auth: { type: "bearer", token: "{{token}}" }, headers: [{ name: "X-App", value: "Shop" }] } },
  items: [{
    kind: "folder", name: "Users", folder: { docs: { content: "User docs" }, request: { auth: "inherit" } },
    items: [{ kind: "request", name: "List", json: {
      http: {
        method: "GET", url: "{{base}}/users/:id?tag=1&tag={{tag}}#users", auth: "inherit",
        params: [
          { type: "path", name: "id", value: "{{id}}" },
          { type: "query", name: "tag", value: "1" }, { type: "query", name: "skip", value: "off", disabled: true },
          { type: "query", name: "tag", value: "{{tag}}" },
        ],
        headers: [{ name: "Accept", value: "text/plain" }, { name: "X-Off", value: "disabled", disabled: true }],
      },
      docs: "List users", settings: { maxRedirects: 8 },
    } }],
  }],
};

describe("Reqable 3.0 export", () => {
  it("exports one template without environment values and preserves query order, flags and fragments", async () => {
    const result = await exportCollection("reqable", sample, { secrets: [{ environment: "Production", name: "token", value: "LOCAL_SECRET" }] });
    expect(result.files.map((f) => f.name)).toEqual(["Orders_Example.reqable_collection.json"]);
    expect(result.warnings).toEqual([]);
    expect(result.files[0].text).not.toMatch(/ENV_VALUE|LOCAL_SECRET|Production/);
    const doc = JSON.parse(result.files[0].text);
    const folder = doc.items[0];
    const request = folder.items[0];
    expect(new Set([doc.id, folder.id, request.id]).size).toBe(3);
    expect(doc).toMatchObject({ version: "3.0", info: "Reqable Collection APIs", type: "collection", revision: -1, properties: { name: sample.name, authorization: { mode: "bearer", data: { token: "{{token}}" } } } });
    expect(folder).toMatchObject({ type: "folder", properties: { name: "Users", documentation: { content: "User docs" } } });
    expect(request).toMatchObject({ type: "api", name: "List", method: "GET", authorization: { mode: "inherit" }, settings: { maxRedirect: 8 } });
    expect(request.url).toEqual({ base: "{{base}}/users/{{id}}", fragment: "users", query: [
      { key: "tag", value: "1" }, { key: "skip", value: "off", disabled: true }, { key: "tag", value: "{{tag}}" },
    ] });
    const back = await importFiles(result.files.map((f) => ({ path: f.name, text: f.text })));
    expect(back).toMatchObject({ format: "reqable", collection: { items: [{ items: [{ json: { docs: "List users", http: {
      url: "{{base}}/users/{{id}}?tag=1&tag={{tag}}#users",
      headers: [{ name: "Accept", value: "text/plain" }, { name: "X-Off", value: "disabled", disabled: true }],
    } } }] }] } });
  });

  it("merges inherited defaults when exporting just one folder", async () => {
    const files: Record<string, Record<string, unknown>> = {
      "opencollection.yml": sample.root,
      "outer/folder.yml": { request: { headers: [{ name: "x-app", value: "Mobile" }] } },
      "outer/inner/folder.yml": { request: { auth: { type: "basic", username: "u", password: "{{pw}}" } } },
    };
    const { data } = await collectionData("Inner", { path: "outer/inner", name: "Inner", kind: "folder", children: [] }, [], async (path) => files[path] ?? null);
    const doc = JSON.parse((await exportCollection("reqable", data)).files[0].text);
    expect(doc.properties.headers).toEqual([{ key: "x-app", value: "Mobile" }]);
    expect(doc.properties.authorization).toEqual({ mode: "basic", data: { key: "u", value: "{{pw}}" } });
  });

  it("round trips body types and only exports the selected variant", async () => {
    const bodies = [
      { type: "json", data: '{"v":"{{v}}"}' }, { type: "text", data: "body" }, { type: "xml", data: "<a/>" },
      { type: "form-urlencoded", data: [{ name: "a", value: "one", disabled: true }] },
      { type: "multipart-form", data: [{ name: "name", type: "text", value: "text" }, { name: "file", type: "file", value: ["demo.bin"] }] },
      { type: "file", data: [{ filePath: "demo.bin", selected: true }] },
    ];
    const data: CollectionData = { ...sample, items: bodies.map((body, i) => ({
      kind: "request", name: "test " + i, json: { http: { method: "POST", url: "https://example.test", body: i ? body : [
        { title: "A", body: { type: "text", data: "UNSELECTED" } }, { title: "B", selected: true, body },
      ] } },
    })) };
    const out = await exportCollection("reqable", data);
    expect(out.warnings).toHaveLength(1);
    expect(out.files[0].text).not.toContain("UNSELECTED");
    expect(JSON.parse(out.files[0].text).items.map((i: { body: { mode: string } }) => i.body.mode)).toEqual(["json", "raw", "xml", "urlencode", "multipart", "binary"]);
    const roundTrip = await importFiles([{ path: out.files[0].name, text: out.files[0].text }]);
    expect(roundTrip).toMatchObject({ collection: { items: bodies.map((body) => ({ json: { http: { body } } })) } });
  });

  it("reports unsupported features without exporting script data", async () => {
    const out = await exportCollection("reqable", { ...sample, items: [
      { kind: "request", name: "A", json: { http: { url: "https://example.test", auth: { type: "oauth2" } }, runtime: { scripts: [{ code: "SCRIPT_DATA" }] } } },
      { kind: "request", name: "B", json: { graphql: { url: "https://example.test", body: { query: "{ hello }", variables: '{"id":{{id}}}' } } } },
    ] });
    expect(out.warnings).toHaveLength(3);
    expect(out.files[0].text).not.toContain("SCRIPT_DATA");
    expect(JSON.parse(out.files[0].text).items[1].body.text).toContain("{{id}}");
  });
});
