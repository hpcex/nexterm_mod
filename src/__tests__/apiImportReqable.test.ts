import { describe, expect, it } from "vitest";
import { detectTextFormat, importText } from "../utils/apiImport";
import { reqableToCollection } from "../utils/apiImport/reqable";

const REQABLE = {
  version: "3.0",
  info: "Reqable Collection APIs",
  type: "collection",
  properties: { name: "Demo", headers: [], authorization: { mode: "inherit" } },
  items: [
    {
      type: "folder",
      properties: { name: "Users", headers: [], authorization: { mode: "inherit" } },
      items: [
        {
          type: "api",
          name: "List",
          method: "GET",
          url: { base: "https://api.example.test/users", query: [{ key: "page", value: "1", disabled: true }] },
          headers: [
            { key: "Host", value: "api.example.test", internal: true },
            { key: "X-Request", value: "yes" },
            { key: "X-Disabled", value: "no", disabled: true },
          ],
          body: { mode: "none" },
          authorization: { mode: "inherit" },
          settings: { maxRedirect: 10, sslVerify: true },
        },
      ],
    },
    {
      type: "api",
      name: "Create",
      method: "POST",
      url: { base: "https://api.example.test/users" },
      headers: [{ key: "Content-Type", value: "application/json", internal: true }],
      body: { mode: "json", text: '{"name":"Ada"}' },
      authorization: { mode: "bearer", data: { token: "secret-token" } },
      settings: { maxRedirect: 3, sslVerify: true },
    },
  ],
};

describe("Reqable collection import", () => {
  it("detects Reqable JSON and maps folders, requests, params, headers, auth and bodies", async () => {
    const text = JSON.stringify(REQABLE);
    expect(detectTextFormat(text)).toBe("reqable");
    const imported = reqableToCollection(text);
    expect(imported.name).toBe("Demo");
    expect(imported.items.map((item) => item.name)).toEqual(["Users", "Create"]);
    const folder = imported.items[0];
    expect(folder.kind).toBe("folder");
    if (folder.kind !== "folder") return;
    expect(folder.items[0]).toMatchObject({
      kind: "request",
      name: "List",
      json: {
        http: {
          method: "GET",
          url: "https://api.example.test/users",
          params: [{ name: "page", value: "1", type: "query", disabled: true }],
          headers: [{ name: "X-Request", value: "yes" }, { name: "X-Disabled", value: "no", disabled: true }],
          auth: "inherit",
        },
      },
    });
    const create = imported.items[1];
    expect(create.kind).toBe("request");
    if (create.kind !== "request") return;
    expect(create.json.http).toMatchObject({
      method: "POST",
      body: { type: "json", data: '{"name":"Ada"}' },
      auth: { type: "bearer", token: "secret-token" },
    });
    expect(create.json.settings).toMatchObject({ maxRedirects: 3 });
  });

  it("loads through the lazy import entry point", async () => {
    const result = await importText(JSON.stringify(REQABLE));
    expect(result.kind).toBe("collection");
    if (result.kind === "collection") expect(result.collection.items).toHaveLength(2);
  });
});

