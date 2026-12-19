# 从源码构建

桌面客户端使用 Rust、Tauri v2、React 和 xterm.js。只想修改官网和文档时，安装 Node.js 后直接跳到[本地预览文档](#docs)即可。

## 准备 Windows 开发环境

- [Node.js](https://nodejs.org) 20 或更高版本
- [Rust](https://rustup.rs) 稳定版，使用 MSVC 工具链
- [Tauri v2 的 Windows 构建依赖](https://tauri.app/start/prerequisites/)

在 PowerShell 中获取源码并安装依赖。已经有仓库副本时，直接进入仓库根目录运行 `npm ci`。

```powershell
git clone https://github.com/rty813/nexterm.git
cd nexterm
npm ci
```

## 开发和打包

运行 `npm run tauri:dev` 启动开发模式。准备打包时，先退出正在运行的 Nexterm，再运行 `npm run tauri:build`。生成的桌面程序位于 `src-tauri/target/release/nexterm.exe`。

## 运行测试

从仓库根目录运行。前两条分别测试前端和 Rust 库，后两条安装中继依赖并运行协议测试。

```powershell
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm --prefix relay ci
npm --prefix relay test
```

## 本地预览文档 {#docs}

网站单独管理依赖。在仓库根目录执行以下命令，打开终端显示的本地地址。

```powershell
npm --prefix website ci
npm --prefix website run dev
```

运行 `npm --prefix website run build` 可以检查站内链接并生成静态站点，输出目录为 `website/.vitepress/dist`。

## 源码目录

| 目录 | 内容 |
| --- | --- |
| `src/` | React 界面、TypeScript 工具和测试 |
| `src-tauri/` | Rust 后端及 `crates/` 中的核心库和节点程序 |
| `relay/` | 中继服务器、浏览器客户端和分享页面 |
| `plugins/` | Hello 示例插件与 SDK 类型定义 |
| `website/` | VitePress 首页和双语文档 |
| `bench/` | 终端输出和内存测试脚本 |

项目采用 [MIT](https://github.com/rty813/nexterm/blob/main/LICENSE-MIT) 或 [Apache-2.0](https://github.com/rty813/nexterm/blob/main/LICENSE-APACHE) 许可证。
