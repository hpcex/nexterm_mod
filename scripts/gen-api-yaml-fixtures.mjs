// Generates the YAML writer fixtures of crates/nexterm-api (src/yaml/tests.rs) with the same
// library and options Bruno uses (bruno-filestore/src/formats/yml/utils.ts), so the Rust writer
// can be checked byte for byte:
//   tests/yaml/cases.json        input values           -> tests/yaml/cases.expected.json
//   tests/yaml/bruno/*.yml       files from Bruno's repo -> tests/yaml/bruno.expected.json
// Run: node scripts/gen-api-yaml-fixtures.mjs
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

const dir = path.resolve("src-tauri/crates/nexterm-api/tests/yaml");
const OPTIONS = { lineWidth: 0, indent: 2, minContentWidth: 0, defaultStringType: "PLAIN" };
const BLOCK_KEYS = ["info", "http", "graphql", "grpc", "websocket", "routes", "runtime", "settings", "examples", "docs", "items", "request"];

function stringifyYml(obj) {
  const lines = YAML.stringify(obj, OPTIONS).split("\n");
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
      const key = line.split(":")[0];
      if (BLOCK_KEYS.includes(key) && result.length > 0 && result[result.length - 1].trim() !== "") result.push("");
    }
    result.push(line);
  }
  return result.join("\n");
}

const cases = JSON.parse(fs.readFileSync(path.join(dir, "cases.json"), "utf8"));
const expected = cases.map(({ name, value }) => ({ name, value, plain: YAML.stringify(value, OPTIONS), bruno: stringifyYml(value) }));
fs.writeFileSync(path.join(dir, "cases.expected.json"), JSON.stringify(expected, null, 1) + "\n");

const brunoDir = path.join(dir, "bruno");
const files = fs.readdirSync(brunoDir).filter((f) => f.endsWith(".yml")).sort();
const bruno = files.map((file) => {
  const text = fs.readFileSync(path.join(brunoDir, file), "utf8");
  const value = YAML.parse(text);
  return { file, value, bruno: stringifyYml(value) };
});
fs.writeFileSync(path.join(dir, "bruno.expected.json"), JSON.stringify(bruno, null, 1) + "\n");
console.log(`${expected.length} cases, ${bruno.length} Bruno files`);
