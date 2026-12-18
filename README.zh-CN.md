<p align="center">
  <img src="src-tauri/icons/128x128.png" alt="Nexterm" width="88" />
</p>

<h1 align="center">Nexterm</h1>

<p align="center">
  高性能的 Windows 终端与远程客户端。支持 SSH、本地 Shell、串口、数据库、API 调试、远程文件和远程桌面。
</p>

<p align="center">
  <a href="https://github.com/rty813/nexterm/releases"><img alt="最新版本" src="https://img.shields.io/github/v/release/rty813/nexterm?style=flat-square&logo=github&label=release" /></a>
  <a href="https://github.com/rty813/nexterm/actions/workflows/build.yml"><img alt="构建状态" src="https://img.shields.io/github/actions/workflow/status/rty813/nexterm/build.yml?branch=main&style=flat-square&label=build" /></a>
  <a href="https://github.com/rty813/nexterm/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/rty813/nexterm?style=flat-square&logo=github&label=stars" /></a>
  <a href="LICENSE-MIT"><img alt="双许可证" src="https://img.shields.io/badge/license-MIT%20%2F%20Apache--2.0-2563eb?style=flat-square" /></a>
</p>

<p align="center">
  <a href="https://rty813.github.io/nexterm/"><strong>使用文档</strong></a>
  · <a href="https://github.com/rty813/nexterm/releases"><strong>下载</strong></a>
  · <a href="https://github.com/rty813/nexterm/issues"><strong>反馈问题</strong></a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><sub>Windows 10 / 11 · Rust + Tauri v2 + React</sub></p>

<p align="center">
  <img src="docs/media/screenshot.jpg" alt="Nexterm 主界面，包含分屏终端、会话树和文件浏览器" width="920" />
</p>

## 主要能力

- **终端与远程桌面**：SSH、WSL、PowerShell、CMD、串口、Telnet、Raw TCP、ADB、RDP 和 VNC 共用一个工作区，支持嵌套分屏、会话搜索、快捷命令和端口转发。
- **数据库工作流**：SQL 编辑、表浏览与编辑、可视化筛选、导入导出、Redis 键管理、MongoDB 文档、TLS、代理和 SSH 跳板机。
- **[API 调试](https://rty813.github.io/nexterm/guide/api)** 支持 HTTP、GraphQL、WebSocket 和 gRPC。在同一会话里切换环境、经由 SSH 访问内网接口，也可以导入和导出 Reqable 请求。
- **远程文件**：SFTP、SCP、FTP、FTPS、WebDAV 和 S3，提供资源管理器式文件管理器、预览、并发传输，以及本地编辑后自动回传。
- **Agent 与 MCP** 支持按项目查找 Claude Code、Codex、Antigravity CLI 和 OpenCode 会话，并集中查看跨窗口任务。内置 MCP 服务器可在审批后操作终端、文件、数据库和远程桌面，详见[使用指南](https://rty813.github.io/nexterm/guide/mcp#agent-工作台)。
- **远程访问**：远程节点、自建中继、端到端加密的手机 / 浏览器访问，以及一次性会话分享。
- **历史与扩展**：完整终端回滚和全历史搜索，支持从其他终端迁移、主题、自定义同步设置和实验性插件。

<p align="center">
  <a href="https://rty813.github.io/nexterm/guide/api"><img src="website/public/media/api/workspace-zh.png" alt="API 调试示例，在测试环境经由 SSH 创建订单，左右对照 JSON 请求与 201 Created 响应" width="920" /></a>
</p>

## 从这里开始

- [文档首页](https://rty813.github.io/nexterm/)
- [安装与首次连接](https://rty813.github.io/nexterm/guide/getting-started)
- [连接与协议](https://rty813.github.io/nexterm/guide/protocols)
- [AI Agent 与 MCP](https://rty813.github.io/nexterm/guide/mcp)
- [远程节点](https://rty813.github.io/nexterm/guide/remote-node)
- [从源码构建](https://rty813.github.io/nexterm/guide/building)
- [性能对比](https://rty813.github.io/nexterm/guide/benchmark)

更多功能演示、连接示例和故障排查步骤见文档站。

## 快速连接

在顶部快速连接栏输入以下内容之一，然后按回车。

```text
powershell
wsl
ssh user@example.com
ssh user@example.com:2222
rdp://desktop.example.com
https://example.com/
```

如果已有 WindTerm、Xshell、MobaXterm、SecureCRT、FinalShell 或 `~/.ssh/config` 中的会话，可以在欢迎页点击 **导入**。

## 调整侧栏

左上角两个按钮分别开关整个左侧栏和右侧栏，保留分组布局。默认按 **Ctrl+Shift+B** 开关左侧栏。单击亮起的图标或标题栏的 **×** 可以隐藏该组，其他分组会自动填满剩余空间。再点图标可以恢复原来的位置和高度。隐藏最后一组会收起整个侧栏。

**双击面板标题**可以临时占满所在侧栏，再次双击或点击还原按钮即可恢复。两侧可以独立操作，最大化状态不会保存到下次启动。

从两侧活动栏打开文件浏览器、服务器资源、端口转发、发送器、命令历史、Agent 工作台和 tmux 会话。将图标或面板标题拖到另一侧可以换栏，拖到面板上沿或下沿可以新建分组，拖到中间可以合并。分组内的图标可以拖动排序。拖动分隔线调整宽度或高度，双击横向分隔线均分相邻两组。按 Esc 取消面板拖动。

点击标题栏右侧的 **…** 调整分组和位置，或在会话面板打开会话管理器和凭据管理器。右键活动栏图标可以隐藏该图标，用活动栏底部的 **…** 找回图标或恢复默认布局。主窗口会记住布局。切换或隐藏面板时，文件传输、录屏和发送任务会继续运行，图标上的圆点表示任务或告警状态。请在对应面板内停止任务。

## 从源码构建

环境要求包括 Node.js 20 或更新版本、带 MSVC 工具链的 stable Rust，以及 [Tauri v2 Windows 依赖](https://tauri.app/start/prerequisites/)。

```powershell
git clone https://github.com/rty813/nexterm.git
cd nexterm
npm install

npm run tauri:dev
npm run tauri:build
```

运行测试可以使用 `npm test`、`cargo test --manifest-path src-tauri/Cargo.toml --lib` 和 `cd relay; npm test`。

## 参与贡献

欢迎提交 Issue 和 Pull Request。新增面向用户的功能时，请同时提供英文和简体中文界面文案。当前的使用与开发说明请参考[在线文档](https://rty813.github.io/nexterm/)。

## 许可证

Nexterm 采用 [MIT](LICENSE-MIT) 或 [Apache-2.0](LICENSE-APACHE) 许可证。随包附带的 VcXsrv 和 scrcpy 组件继续遵循各自许可证。
