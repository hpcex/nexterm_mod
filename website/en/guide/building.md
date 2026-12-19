# Build from source

The desktop client uses Rust, Tauri v2, React and xterm.js. For website changes, install Node.js and go straight to [Preview the docs](#docs).

## Windows prerequisites

- [Node.js](https://nodejs.org) 20 or later
- Stable [Rust](https://rustup.rs) with the MSVC toolchain
- [Tauri v2 Windows prerequisites](https://tauri.app/start/prerequisites/)

Run these commands in PowerShell. With an existing checkout, run just `npm ci` from the repository root.

```powershell
git clone https://github.com/rty813/nexterm.git
cd nexterm
npm ci
```

## Run and package the client

Start development mode with `npm run tauri:dev`. For a release build, quit any running Nexterm instance and run `npm run tauri:build`. The executable is written to `src-tauri/target/release/nexterm.exe`.

## Run tests

From the repository root, run the frontend and Rust tests, then install relay dependencies and run the protocol tests.

```powershell
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm --prefix relay ci
npm --prefix relay test
```

## Preview the docs {#docs}

The site has its own dependencies. Run the commands below and open the local URL printed by VitePress.

```powershell
npm --prefix website ci
npm --prefix website run dev
```

Use `npm --prefix website run build` to check internal links and generate the site in `website/.vitepress/dist`.

## Source directories

| Directory | Contents |
| --- | --- |
| `src/` | React UI, TypeScript utilities and tests |
| `src-tauri/` | Rust backend, shared core and node binaries |
| `relay/` | Relay server, browser client and sharing page |
| `plugins/` | Hello example and SDK types |
| `website/` | VitePress homepage and bilingual guides |
| `bench/` | Terminal and memory benchmarks |

Nexterm is available under [MIT](https://github.com/rty813/nexterm/blob/main/LICENSE-MIT) or [Apache-2.0](https://github.com/rty813/nexterm/blob/main/LICENSE-APACHE).
