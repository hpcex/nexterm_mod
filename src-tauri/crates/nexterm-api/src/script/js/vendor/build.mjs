// Bundles the libraries Bruno's Safe Mode gives scripts (bruno-js/src/sandbox/bundle-libraries.js
// and sandbox/quickjs/shims/lib) into one file each, for the QuickJS runtime in ../../engine.rs.
// Each file sets `globalThis.__nx_lib` when evaluated; the runtime loads a file the first time a
// script uses the library. License texts of everything bundled go to LICENSES.txt.
//
// Run (from this directory): npm install && node build.mjs [outDir]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(process.argv[2] || here);

const LIBS = {
  chai: `
    import chai from "chai";
    import chaiString from "chai-string";
    chai.use(chaiString);
    export default { chai, expect: chai.expect, assert: chai.assert };
  `,
  moment: `import moment from "moment"; export default moment;`,
  "crypto-js": `import CryptoJS from "crypto-js"; export default CryptoJS;`,
  tv4: `import tv4 from "tv4"; export default tv4;`,
  ajv: `
    import Ajv from "ajv";
    import addFormats from "ajv-formats";
    export default { Ajv, addFormats };
  `,
  buffer: `import { Buffer } from "buffer"; export default { Buffer };`,
  uuid: `import * as uuid from "uuid"; export default { ...uuid };`,
  nanoid: `import { nanoid, customAlphabet, customRandom, urlAlphabet, random } from "nanoid"; export default { nanoid, customAlphabet, customRandom, urlAlphabet, random };`,
  query: `import { get } from "@usebruno/query"; export default { get };`,
};

// crypto-js looks for Node's `crypto` when there is no `globalThis.crypto`; the runtime always
// provides `globalThis.crypto.getRandomValues`, so the module is never needed.
const stubCrypto = {
  name: "stub-crypto",
  setup(build) {
    build.onResolve({ filter: /^crypto$/ }, () => ({ path: "crypto", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = globalThis.crypto;", loader: "js" }));
  },
};

function packageOf(file) {
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf("node_modules");
  if (i < 0) return null;
  const name = parts[i + 1].startsWith("@") ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1];
  return path.join(here, "node_modules", name);
}

const licenses = new Map();

for (const [name, entry] of Object.entries(LIBS)) {
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: here, loader: "js", sourcefile: `${name}-entry.js` },
    bundle: true,
    format: "iife",
    globalName: "__nx_lib",
    platform: "browser",
    target: "es2020",
    minify: true,
    legalComments: "none",
    define: { global: "globalThis" },
    plugins: [stubCrypto],
    metafile: true,
    write: false,
  });
  const pkgs = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const dir = packageOf(input);
    if (dir) pkgs.add(dir);
  }
  const names = [];
  for (const dir of [...pkgs].sort()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const license = typeof pkg.license === "string" ? pkg.license : (pkg.licenses || pkg.license || []).map((l) => l.type || l).join(" OR ");
    names.push(`${pkg.name}@${pkg.version} (${license})`);
    const file = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
    const text = file ? fs.readFileSync(path.join(dir, file), "utf8").trim() : `${license} (no license file in the package)`;
    licenses.set(`${pkg.name}@${pkg.version}`, text);
  }
  const banner = `/* Bundled for Nexterm by build.mjs: ${names.join(", ")}. License texts: LICENSES.txt */\n`;
  fs.writeFileSync(path.join(outDir, `${name}.js`), banner + result.outputFiles[0].text);
  console.log(`${name}.js`, result.outputFiles[0].text.length, names.join(", "));
}

const header = "Third-party code bundled into the *.js files of this directory (see build.mjs).\n";
const body = [...licenses.entries()].map(([pkg, text]) => `${"=".repeat(78)}\n${pkg}\n${"=".repeat(78)}\n${text}\n`).join("\n");
fs.writeFileSync(path.join(outDir, "LICENSES.txt"), header + "\n" + body);
