<p align="center">
  <img src="src-tauri/icons/128x128.png" alt="Nexterm" width="88" />
</p>

<h1 align="center">Nexterm</h1>

<p align="center">
  A high-performance Windows terminal and remote client. Work with SSH, local shells, serial devices, databases, APIs, remote files and remote desktops in one app.
</p>

<p align="center">
  <a href="https://github.com/rty813/nexterm/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/rty813/nexterm?style=flat-square&logo=github&label=release" /></a>
  <a href="https://github.com/rty813/nexterm/actions/workflows/build.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/rty813/nexterm/build.yml?branch=main&style=flat-square&label=build" /></a>
  <a href="https://github.com/rty813/nexterm/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/rty813/nexterm?style=flat-square&logo=github&label=stars" /></a>
  <a href="LICENSE-MIT"><img alt="Dual license" src="https://img.shields.io/badge/license-MIT%20%2F%20Apache--2.0-2563eb?style=flat-square" /></a>
</p>

<p align="center">
  <a href="https://rty813.github.io/nexterm/en/"><strong>Documentation</strong></a>
  · <a href="https://github.com/rty813/nexterm/releases"><strong>Download</strong></a>
  · <a href="https://github.com/rty813/nexterm/issues"><strong>Report an issue</strong></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><sub>Windows 10 / 11 · Rust + Tauri v2 + React</sub></p>

<p align="center">
  <img src="docs/media/screenshot.jpg" alt="Nexterm main window with split terminal panes, a session tree and the file browser" width="920" />
</p>

## What it covers

- **Terminals and remote desktops**. SSH, WSL, PowerShell, CMD, serial, Telnet, raw TCP, ADB, RDP and VNC in the same workspace, with nested panes, session search, quick commands and port forwarding.
- **Database work**. SQL editing, table browsing and editing, visual filters, import/export, Redis keys, MongoDB documents, TLS, proxies and SSH jump hosts.
- **[Test APIs](https://rty813.github.io/nexterm/en/guide/api)** over HTTP, GraphQL, WebSocket and gRPC. Switch environments, reach private endpoints through SSH and exchange requests with Reqable.
- **Remote files**. SFTP, SCP, FTP, FTPS, WebDAV and S3 with an Explorer-style file manager, previews, concurrent transfers and local editing with automatic upload on save.
- **Agents and MCP**. Find Claude Code, Codex, Antigravity CLI and OpenCode conversations by project, and review tasks across windows. The built-in MCP server provides approval-based access to terminals, files, databases and remote desktops. See the [guide](https://rty813.github.io/nexterm/en/guide/mcp#agent-workbench).
- **Remote access**. Remote Nodes, a self-hosted relay, end-to-end encrypted browser and phone access, and one-off session sharing.
- **History and extensions**. Full scrollback with whole-history search, migration from other terminal clients, themes, synchronized settings and experimental plugins.

<p align="center">
  <a href="https://rty813.github.io/nexterm/en/guide/api"><img src="website/public/media/api/workspace-en.png" alt="API session showing a JSON order request sent through SSH to staging and its 201 Created response side by side" width="920" /></a>
</p>

## Start here

- [Documentation home](https://rty813.github.io/nexterm/en/)
- [Install and connect](https://rty813.github.io/nexterm/en/guide/getting-started)
- [Connections and protocols](https://rty813.github.io/nexterm/en/guide/protocols)
- [AI agents and MCP](https://rty813.github.io/nexterm/en/guide/mcp)
- [Remote nodes](https://rty813.github.io/nexterm/en/guide/remote-node)
- [Build from source](https://rty813.github.io/nexterm/en/guide/building)
- [Performance and benchmarks](https://rty813.github.io/nexterm/en/guide/benchmark)

The documentation site contains the feature guides, screenshots, videos, connection examples and troubleshooting notes.

## Quick connect

Type one of these entries in the Quick Connect bar and press Enter.

```text
powershell
wsl
ssh user@example.com
ssh user@example.com:2222
rdp://desktop.example.com
https://example.com/
```

Use the welcome screen's **Import** action to bring in sessions from WindTerm, Xshell, MobaXterm, SecureCRT, FinalShell and `~/.ssh/config`.

## Arrange sidebars

The two buttons in the top left toggle the entire left and right sidebars and preserve their groups. **Ctrl+Shift+B** toggles the left sidebar by default. Click a lit icon or **×** in its header to hide a group. Other groups fill the space. Click the icon again to restore the group at its previous position and height. Hiding the last group closes the sidebar.

**Double-click the title** to temporarily fill that sidebar. Double-click again or use the restore button to bring back the other groups. Each sidebar can be maximized independently. Maximization is not saved across restarts.

Use the activity bars on either side to open the file browser, server resources, port forwarding, sender, command history, Agent workbench and tmux sessions. Drag an icon or panel title to the opposite side to move it. Drop it on the top or bottom edge of a panel to create a group, or in the middle to join that group. Drag icons to reorder them within a group. Drag a divider to resize, or double-click a horizontal divider to give the adjacent groups equal height. Press Esc to cancel a panel drag.

Use **…** on the right of a panel header to arrange groups or to open the session and credential managers from the sessions panel. Right-click an activity icon to hide it. Use **…** at the bottom of either activity bar to restore hidden icons or reset the layout. The main window remembers your layout. File transfers, screen recordings and sender jobs continue when you switch or hide panels. Dots on the icons indicate active jobs or alerts. Stop a job in its panel.

## Build from source

Requirements include Node.js 20 or newer, stable Rust with the MSVC toolchain and the [Tauri v2 Windows prerequisites](https://tauri.app/start/prerequisites/).

```powershell
git clone https://github.com/rty813/nexterm.git
cd nexterm
npm install

npm run tauri:dev
npm run tauri:build
```

Run the available test suites with `npm test`, `cargo test --manifest-path src-tauri/Cargo.toml --lib` and `cd relay; npm test`.

## Contributing

Issues and pull requests are welcome. Please include English and Simplified Chinese UI text when adding user-facing features. See the [online documentation](https://rty813.github.io/nexterm/en/) for the current usage and development guides.

## License

Nexterm is available under the [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE) license. Bundled VcXsrv and scrcpy components keep their own licenses.
