const path = require("path");
const fs = require("fs");
const NM = process.argv[2];
const dir = process.argv[3];
const out = process.argv[4];
const fsStore = require(path.join(NM, "@usebruno/filestore/dist/cjs/index.js"));
const YAML = require(path.join(NM, "yaml"));
const y = (s) => YAML.parse(s);
const yml = { format: "yml" };
const bru = { format: "bru" };
const walk = (d) => {
  const items = [];
  for (const name of fs.readdirSync(d)) {
    const p = path.join(d, name);
    if (fs.statSync(p).isDirectory()) {
      if (name === "environments") continue;
      const folderFile = path.join(p, "folder.bru");
      const root = fs.existsSync(folderFile) ? fsStore.parseFolder(fs.readFileSync(folderFile, "utf8"), bru) : null;
      const item = { type: "folder", name: root?.meta?.name || name, seq: root?.meta?.seq, root, items: walk(p) };
      items.push(item);
    } else if (name.endsWith(".bru") && name !== "folder.bru" && name !== "collection.bru") {
      items.push(fsStore.parseRequest(fs.readFileSync(p, "utf8"), bru));
    }
  }
  return items.sort((a, b) => (a.seq ?? 1e9) - (b.seq ?? 1e9) || a.name.localeCompare(b.name));
};
const toItems = (items) => items.map((item) => {
  if (item.type === "folder") {
    let folder;
    if (item?.root?.meta?.name) {
      item.root.meta.seq = item.seq;
      folder = y(fsStore.stringifyFolder(item.root, yml));
    }
    return { kind: "folder", name: item.name, ...(folder ? { folder } : {}), items: toItems(item.items || []) };
  }
  return { kind: "request", name: item.name, json: y(fsStore.stringifyRequest(item, yml)) };
});
const cfg = JSON.parse(fs.readFileSync(path.join(dir, "bruno.json"), "utf8"));
const root = fsStore.parseCollection(fs.readFileSync(path.join(dir, "collection.bru"), "utf8"), bru);
const brunoConfig = { ...cfg, opencollection: "1.0.0" };
delete brunoConfig.version;
const envDir = path.join(dir, "environments");
const environments = fs.readdirSync(envDir).map((f) => {
  const env = fsStore.parseEnvironment(fs.readFileSync(path.join(envDir, f), "utf8"), bru);
  env.name = f.replace(/\.bru$/, "");
  return { name: env.name, json: y(fsStore.stringifyEnvironment(env, yml)) };
});
const result = { name: cfg.name, root: y(fsStore.stringifyCollection(root, brunoConfig, yml)), items: toItems(walk(dir)), environments };
fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
console.log("ok");
