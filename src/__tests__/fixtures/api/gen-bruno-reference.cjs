// Generates Bruno's own OpenCollection output for an import source (reference for tests).
const path = require("path");
const fs = require("fs");
const NM = process.argv[2];
const kind = process.argv[3];
const input = process.argv[4];
const out = process.argv[5];
const conv = require(path.join(NM, "@usebruno/converters/dist/cjs/index.js"));
const fsStore = require(path.join(NM, "@usebruno/filestore/dist/cjs/index.js"));
const YAML = require(path.join(NM, "yaml"));
const fmt = { format: "yml" };
const y = (s) => YAML.parse(s);
const toItems = (items) => items.map((item) => {
  if (item.type === "folder") {
    let folder;
    if (item?.root?.meta?.name) {
      item.root.meta.seq = item.seq;
      folder = y(fsStore.stringifyFolder(item.root, fmt));
    }
    return { kind: "folder", name: item.name, ...(folder ? { folder } : {}), items: toItems(item.items || []) };
  }
  return { kind: "request", name: item.name, json: y(fsStore.stringifyRequest(item, fmt)) };
});
(async () => {
  const text = fs.readFileSync(input, "utf8");
  let collection;
  const envs = [];
  if (kind === "postman") {
    const r = await conv.postmanToBruno(JSON.parse(text), {});
    collection = r.collection;
    for (const e of process.argv.slice(6)) envs.push(conv.postmanToBrunoEnvironment(JSON.parse(fs.readFileSync(e, "utf8"))));
  } else if (kind === "openapi") {
    collection = conv.openApiToBruno(text.trim().startsWith("{") ? JSON.parse(text) : text, { collectionFormat: "yml" });
  } else if (kind === "insomnia") {
    collection = conv.insomniaToBruno(text.trim().startsWith("{") ? JSON.parse(text) : text);
  }
  const brunoConfig = { type: "collection", ignore: ["node_modules", ".git"], name: collection.name, opencollection: "1.0.0" };
  const result = {
    name: collection.name,
    root: y(fsStore.stringifyCollection(collection.root, brunoConfig, fmt)),
    items: toItems(collection.items),
    environments: [...(collection.environments || []), ...envs].map((e) => ({ name: e.name, json: y(fsStore.stringifyEnvironment(e, fmt)) })),
  };
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
  console.log("ok", out);
})().catch((e) => { console.error(e); process.exit(1); });
