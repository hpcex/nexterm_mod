# Nexterm

[English](README.md) | 简体中文

<img src="src-tauri/icons/128x128.png" alt="" width="64" align="right" />

**Nexterm** 是一款高性能 Windows 一体化终端与运维客户端，基于 Rust + Tauri v2 + React + [xterm.js](https://xtermjs.org) 构建，集**多协议终端、远程桌面（RDP / VNC）、数据库客户端与文件管理**于一体。

延续 WindTerm 的高效交互（会话树、嵌套分屏、快捷命令、一键迁移），面向日常开发、运维与 AI 协同场景打造。仅支持 Windows 10 / 11，当前版本 `0.4.1`（[下载发布版](https://github.com/rty813/nexterm/releases)）。

![Nexterm 主界面：会话树、分屏运行 htop 与 Claude Code、SFTP 文件浏览器、快捷命令栏](docs/media/screenshot.jpg)

## 核心亮点

- **全协议与远程桌面**：在一个窗口内并排使用 SSH、本地 ConPTY、串口、ADB 与内嵌 RDP / VNC。
- **内置数据库客户端**：SQL 编辑器、可视化筛选与表格编辑、导入导出，覆盖主流关系型数据库与 Redis / MongoDB，同样可走跳板机与代理。
- **一体化文件工作流**：内置独立的**文件管理会话**（SFTP / SCP / FTP / FTPS / WebDAV / S3，仿资源管理器窗格）与 SSH 侧边栏 SFTP（无 SFTP 自动降级 SCP），支持并发传输、免下载预览与**本地编辑保存自动回传**。
- **AI Agent 深度协同**：实时感知 **Claude Code / Codex / Antigravity CLI (agy)** 状态并推送桌面通知；内置人工审批的 **MCP 服务器**（支持终端、数据库、文件会话与 **RDP / VNC 远程桌面**，详见 [MCP 指南](docs/mcp.zh-CN.md)）。
- **远程节点与零知识远程访问**：经自建中继（同一局域网时也可按 IP 直连）把另一台电脑设为**远程节点**，代为访问其内网与串口 / ADB / 本地 Shell（详见 [远程节点指南](docs/remote-node.zh-CN.md)）；手机 / 浏览器扫码即连，端到端加密，支持一次性会话分享。
- **无限回滚与插件扩展**：后端 zstd 压缩保存全部输出历史，无缝回滚与毫秒级全量搜索；支持可安装插件与插件商店。

## 功能概览

### 连接与协议

- **SSH**（`russh`）：密码、交互式与私钥认证（OpenSSH / PEM，Ed25519 / RSA），支持 ProxyJump 跳板机、ProxyCommand、保活、登录后脚本与主机密钥确认。
- **代理与防空闲**：支持 SOCKS5 / SOCKS4(a) / HTTP CONNECT 代理；后端防空闲自动发送（避开全屏程序与运行中命令），防止 `TMOUT` 注销。
- **本地与硬件**：内置新版微软 ConPTY（OpenConsole）运行 PowerShell / CMD / WSL；支持 Telnet、Raw TCP 与串口。
- **内嵌 RDP / VNC**：支持 NLA、TOFU 证书确认、双向剪贴板（含文件/文件夹）、本机音频播放、随窗格自适应分辨率与 macOS 屏幕共享，可走 SSH 跳板机或代理。
- **端口转发与终端传输**：本地（`-L`）/ 远程（`-R`）/ 动态（`-D`）转发；内置 VcXsrv 一键 X11 转发；支持 **ZMODEM / XMODEM / YMODEM**（含接收重名冲突处理）与会话日志。
- **Shell 集成**：自动注入目录与命令追踪（OSC 133 / 633 / 7），支持 SSH（`bash` / `zsh` / `fish`）、WSL 与本地 PowerShell，也可右键一键安装到嵌套 Shell / 串口。

### 数据库客户端

- **多种引擎**：MySQL（及 MariaDB、TiDB、OceanBase、Doris、StarRocks）、PostgreSQL（及 Redshift、openGauss、Greenplum）、SQLite、SQL Server、ClickHouse、Redis、MongoDB；支持 TLS，可走 SSH 跳板机或代理，可设为只读会话。
- **对象树与信息面板**：浏览库、模式、表、视图与集合，选中后显示行数、大小、索引等信息；查看表结构与建表语句。
- **SQL 编辑器**：语法高亮与库表列补全；支持 `Ctrl+Enter` 执行选中内容或光标所在语句、`Ctrl+\` 执行当前行、`Ctrl+Shift+\` 执行到光标处、`F5` 全部执行、`Ctrl+Shift+E` 解释执行计划（MySQL / PostgreSQL / ClickHouse / SQLite），提供大小写转换（`Ctrl+Shift+U` / `Ctrl+Shift+L`）、打开/保存 SQL 文件（`Ctrl+O` / `Ctrl+S`）及完整编辑器右键菜单（格式化、注释、查找替换等），执行脚本随时可取消；多结果分页签，事务跟随编辑器标签页；危险语句（DROP、TRUNCATE、无 WHERE 的修改）执行前确认。Mongo shell 共用同一套执行范围快捷键。
- **表格浏览与编辑**：分页、可视化筛选（括号分组、快速筛选）与排序，按数据类型着色；双击修改、新增与删除，保存时一个事务提交；导出 CSV / TSV / Excel / JSON / INSERT，导入 CSV。
- **MongoDB 与 Redis**：MongoDB 文档表格（子文档可展开）、索引视图、mongosh 风格查询编辑器、修改后保存写入、导入 JSON / CSV；Redis 键浏览（按模式与类型扫描）、各类型值编辑与命令行。
- **连接迁移**：从 **Navicat**（含 MongoDB 副本集）和 **dbx** 导入数据库连接。

![数据库窗格：PostgreSQL 对象树与表信息面板，右侧浏览和编辑表数据](docs/media/database.jpg)

### 文件管理会话与远程文件浏览器

- **独立文件管理会话**：支持 **SFTP / SCP / FTP / FTPS / WebDAV / S3**，不依赖终端，在工作区以仿资源管理器窗格打开；FTP / FTPS 支持主动/被动模式与 GBK 等自定义文件名编码，S3 支持 SigV4 签名、分片上传、未填 Bucket 时列出全部 Bucket 以及自建服务自动路径寻址；同样可走代理、SSH 跳板机与远程节点。
- **资源管理器交互**：前进 / 后退 / 上一级、可编辑地址栏、导航窗格（收藏、最近、按需展开目录树）、详细信息 / 图标视图、原地重命名与右侧详细信息预览窗格。
- **SSH 侧边栏自动降级与联动**：在 SSH 窗格中按 `Ctrl+Shift+O` 打开，无 SFTP 时自动降级 SCP + Shell；支持路径补全、**跟随终端 `cd`** 与跨服务器常用目录书签（`Ctrl+D`）。
- **预览与本地编辑**：免下载预览代码、JSON、Markdown、CSV/TSV、图片与 PDF（大文本支持仅读取开头快速预览）；用本机编辑器打开远端文件，保存即自动回传，并对 `.sh` / `.bat` / `.exe` 等可执行文件规避误执行。
- **高吞吐并发队列**：支持拖拽上传、权限修改、暂停 / 续传 / 重试与冲突策略，统一展示 ZMODEM 进度；高延迟链路（200 ms）下 SFTP 上传约快 4 倍、下载约快 3.5 倍。

![文件管理会话：以图标视图浏览 S3 存储桶，左侧为目录树，右侧为选中文件的预览与详细信息](docs/media/file-manager.jpg)

### Android 设备（ADB）

- **直连 adb server**：支持 USB / 无线调试 / Android 11+ 配对，自动定位或一键下载官方 `platform-tools`；快速连接栏支持 `adb`、`adb <序列号|IP>`。
- **屏幕镜像与录屏**：内置 [scrcpy](https://github.com/Genymobile/scrcpy) 服务端 + WebCodecs 硬件解码，支持键鼠/中文输入、熄屏镜像、双向剪贴板、截图与无重编码 MP4 录屏。
- **Logcat 与设备管理**：工作区独立 Logcat 标签页（按级别、`tag:`、`pid:`、`package:`、正则实时筛选且不丢日志）；支持设备文件浏览、APK 安装/导出、应用与进程管理、资源监控。
- **远端主机 ADB**：在 Linux SSH 窗格右键即可透传管理插在远端主机上的 Android 设备（不支持端口转发时自动回退 `nc` 中转）。

### AI Agent 与 MCP 协同

- **实时状态与通知**：标签页自动显示 Claude Code / Codex / Antigravity CLI (agy) 的**工作中 / 待审批 / 已完成 / 出错**状态；后台任务完成、请求权限或报错时闪屏并弹窗通知，点击直达窗格。
- **一键 Hooks + 读屏兜底**：本机、SSH 与 WSL 一键安装状态 Hooks，未安装时自动回退读屏识别。
- **受控 MCP 托管**：将 Nexterm 注册为 MCP 服务器，AI 可读屏、查历史、执行命令、操作 `vim` / `top` 等交互程序，并在 SSH 窗格或独立**文件管理会话**（SFTP / SCP / FTP / FTPS / WebDAV / S3）上浏览目录与上传/下载文件；在数据库窗格中浏览库表、查看表结构、执行查询（使用独立连接，只读会话照样拦截写入，危险语句需显式声明）；在 **RDP / VNC 远程桌面窗格** 中直接截取后端画面并执行点击、拖拽、滚轮、输入与组合键操作（托管期间锁定本地输入与分辨率，窗格实时标出 AI 光标）。每次接管或新建会话均需**弹窗确认**，随时可暂停或收回控制。详见 [MCP 服务器与 AI 协同指南](docs/mcp.zh-CN.md)。

<p align="center">
  <a href="docs/media/mcp-demo.mp4"><img src="docs/media/mcp-demo.gif" alt="MCP 演示：Claude Code 通过 Nexterm 打开 WSL 查看磁盘占用" width="820" /></a>
  <br />
  <sub>Claude Code 通过内置 MCP 打开 WSL 窗格、查看磁盘占用后自动关闭（2.5 倍速，点击查看完整视频）。</sub>
</p>

![MCP 控制 RDP 示例：Codex 通过 Nexterm 的 desktop_action 删除远程 Windows 文件夹中的 ZIP 文件](docs/media/mcp-rdp.jpg)

### 远程节点、远程访问与会话分享

- **远程节点（Remote Node）**：在另一台电脑上运行随附的 **Nexterm Node**（图形界面 `nexterm-node-gui` 或命令行 `nexterm-node`，命令行版也支持 Linux x86_64 / aarch64）并登记 10 位节点 ID，控制端即可经自建中继由节点代为发起 SSH / Telnet / TCP / RDP / VNC / 数据库 / 文件传输连接（直达节点内网），或直接使用节点机上的串口、ADB 设备与本地 Shell。在同一局域网时也可以不经过中继，直接填节点的 IP 或主机名连接（局域网直连）。协议与凭据全程留在控制端，SPAKE2 / X25519 + AES-256-GCM 端到端加密，支持一次性/永久密码、新连接确认、信任设备、快速连接 `@节点` 后缀与审计日志。详见 [远程节点使用指南](docs/remote-node.zh-CN.md)。
- **自建中继 + 端到端加密**：配套轻量自建中继（[relay/README.md](relay/README.md)，含 Docker），扫码或打开链接即可从手机 / 浏览器操控电脑终端；密钥仅存于 URL `#` 后，中继只转发 AES-256-GCM 密文。
- **移动友好与完整能力**：支持 PWA 添加到主屏幕、触控快捷栏与**「接管尺寸」**自适应屏幕；支持远程登录/确认主机密钥、会话管理、最大 1 GB 文件传输及只读模式（最多 8 台设备）。
- **一次性会话分享**：右键标签/窗格生成独立临时链接与二维码（内存密钥，关闭/到期即失效）；访客免安装默认只读，申请控制并经批准后可单人输入与接管尺寸。

<p align="center">
  <img src="docs/media/remote-node.jpg" alt="Nexterm Node 图形界面：显示 10 位节点 ID、一次性密码、永久密码状态与当前连接" width="640" />
  <br />
  <sub>Nexterm Node 图形界面：在线显示 10 位节点 ID、一次性密码与连接状态。</sub>
</p>

<p align="center">
  <a href="docs/media/phone-remote.mp4"><img src="docs/media/phone-remote.gif" alt="手机远程演示：在手机上操控电脑的 SSH 会话" width="820" /></a>
  <br />
  <sub>手机端直接操控电脑 SSH 会话，「接管尺寸」自动适配屏幕（1.5 倍速，点击查看完整视频）。</sub>
</p>

### 工作区、触发器与二进制调试

- **灵活布局与高效输入**：多级会话树（支持拖拽排序与移入分组、新建空分组/子分组、自定义分组与会话图标，以及在设置中开关悬停操作按钮）、任意嵌套分屏与标签拖出独立窗口；快速连接栏（`ssh` / `rdp://` / `vnc://` / `adb` / `wsl` / `powershell`）、**广播输入**、多会话定时发送器、命令面板、多行分组快捷命令与历史/词库自动补全。
- **阅读与提醒**：命令完成弹窗提醒（含耗时与退出码）、输出折叠、关键字高亮、专注模式（`F11`）、窗口置顶、锁屏与关闭到托盘。
- **触发器**：内置超链接（含 OSC 8）、十六进制转十/八进制、Unix 时间戳转换、压缩包一键生成解压命令；支持正则、命名分组与隔离 Worker 脚本自定义触发器。
- **串口与二进制（Hex）**：串口 / Raw TCP 支持十六进制视图、内置 **WinHex 风格数据解释器**（点选任意字节即看大/小端 8–64 位整型、浮点与二进制位，单击复制）及多格式 Hex 发包器。

![数据解释器：二进制模式的串口窗格与右下角小端解读面板](docs/media/data-interpreter.jpg)

### 完整回滚与搜索

- **无缝回滚全部历史**：可一直上滚至会话第一行，滚动条按全量历史定位；支持全历史正则/全词搜索（`Ctrl+Shift+F`）与滚动条命中标记。
- **时间行号与导出**：`Ctrl+Shift+S` 显示每行时间戳与行号；「保存到文件」及 MCP `read_history` / `search_history` 均覆盖完整历史，内存与临时文件上限可在设置中调整。

### 同步、迁移与个性化

- **云同步与版本恢复**：支持同步至 **S3 兼容存储、WebDAV、GitHub Gist、本地/网络文件夹**，提供冲突合并、历史版本回滚与加密导出/导入（PBKDF2 + AES-256-GCM）；本机专属配置自动隔离。
- **一键迁移**：支持从 **WindTerm**（含可选密码、快捷命令与配色）、`~/.ssh/config`、**Xshell**、**MobaXterm**、**SecureCRT** 与 **FinalShell** 导入会话，从 **Navicat**、**dbx** 导入数据库连接。
- **安全与运维工具**：凭据管理器（多会话共用密钥/密码）；本机凭据与敏感配置经 Windows DPAPI 加密；Linux SSH 会话内置「服务器资源」实时监控面板。
- **个性化与维护**：20 套内置主题 + 自定义主题 + 终端背景图（可透过终端、数据库与文件管理窗格半透明显示）；可自定义快捷键、工具栏、中英文界面与设置搜索（`Ctrl+F`）；支持 GitHub Releases 应用内自动更新（校验 SHA-256）与应用代理设置。

### 插件（实验版）

支持在**设置 → 插件**中安装本地 `.nexterm-plugin` 包或添加公开插件商店（首次信任 Ed25519 公钥并校验包哈希），安装前展示权限审批，支持启停、重载、排序与同步。**请仅安装来源可信的插件**（不支持 VS Code `.vsix`）。

快速体验：运行 `node scripts/pack-plugin.mjs plugins/hello` 打包 [Hello 模板](plugins/hello/) 后安装。

- [插件开发指南](docs/plugin-sdk.zh-CN.md) · [SDK 类型定义](plugins/sdk/nexterm.d.ts) · [平台设计](docs/plugin-platform.zh-CN.md) · [发布插件商店](docs/plugin-store.zh-CN.md)

## 性能

采用 WindTerm 官方[吞吐测试方法](https://github.com/kingToolbox/WindTerm#terminal-performance)对比（耗时越短越好；Nexterm 默认开启完整回滚历史）：

| 测试项 | Nexterm | WindTerm 2.7.0 |
| --- | --- | --- |
| `cat` 100 MB 随机 base64 文本 | 5.53 s | **4.98 s** |
| `seq 1 1000000` | **1.43 s** | 2.04 s |
| `seq 1 2000000` | **2.23 s** | 2.97 s |
| `seq 1 5000000` | 5.38 s | **4.73 s** |
| `seq 1 10000000` | 10.15 s | **7.54 s** |

内存占用（整个进程树专用工作集，含 WebView2）：

| 状态 | Nexterm | WindTerm 2.7.0 |
| --- | --- | --- |
| 空闲，打开一个会话 | 218 MB | **43 MB** |
| 输出 `seq 1 1000000` 后 | 峰值 350 MB，稳定后 248 MB | **75 MB** |

<details>
<summary>测试环境、内存分析与复现方式</summary>

- **内存去向**：约 170 MB 为 WebView2 固定开销；xterm.js 仅保留最近 1 万行，更早内容压缩存在后端（输出 `seq 1 1000000` 后 `nexterm.exe` 本身约占 20 MB），峰值主要为待回收的 JS 垃圾。
- **完整历史开销**：后端独立线程解析并压缩输出，高吞吐时约多占 1 个 CPU 核心；连续单次测 `seq 1 10000000`，开启 8.9 s、关闭 8.7 s。
- **测试环境**：AMD Ryzen 7 5700G / 32 GB RAM / Windows，经 Telnet 连接本机 WSL，同窗口尺寸，预热 1 次后取 3 次中位数（DSR 回包计时；WindTerm 不回复 DSR，按 CPU 回落空闲计时）。
- **复现**：在被测终端运行 [`bench/bench.sh`](bench/bench.sh)，在 Windows 上运行 [`bench/mem.ps1`](bench/mem.ps1)。

</details>

<details>
<summary>技术实现：完整回滚历史如何在 WebView 中做到低内存与毫秒级搜索</summary>

WebView 里的 xterm.js 按字符格存储（12 字节/格），直接存 1000 万行需约 15 GB。Nexterm 在 Rust 后端保存全量历史并按需喂给前端（[`src-tauri/src/history/`](src-tauri/src/history/)、[`src/services/historyScroll.ts`](src/services/historyScroll.ts)）：

1. **后端无界面终端**：输出在发往 xterm.js 的同时复制给后台 [`alacritty_terminal`](https://crates.io/crates/alacritty_terminal)，准确还原光标移动、`\r` 进度条与清屏，并按逻辑行合并自动折行。
2. **紧凑压缩**：每行仅存文本、颜色区段与时间戳，每 2000 行一块用 zstd 压缩（`seq 1 10000000` 约 78 MB 文本压缩后仅 ~6 MB）。
3. **有界内存 + 加密落盘**：单窗格超过内存上限（默认 32 MB）时，最旧块用内存随机密钥（AES-256-GCM）加密写入临时文件，关闭即删；超磁盘上限（默认 2 GB）则淘汰最旧行。
4. **无缝按需拼接**：上滚接近缓冲区顶部时，前端向后端拉取更早行并直接拼入 xterm.js（最多额外加载 ~3 万行，回到底部即释放），选择、复制、触发器与高亮全部无感生效。
5. **多线程全量搜索**：后端先对块文本做整块初筛再逐行定位，1000 万行全扫约 0.1 s，并缓存每块命中数以加速滚动条标记。

</details>

## 从源码构建

环境要求：[Node.js](https://nodejs.org) >= 20、[Rust](https://rustup.rs) stable（MSVC）、[Tauri v2 Windows 依赖](https://tauri.app/start/prerequisites/)。

```powershell
git clone https://github.com/rty813/nexterm.git
cd nexterm
npm install

npm run tauri:dev      # 开发模式
npm run tauri:build    # 生产构建 → src-tauri/target/release/nexterm.exe（构建前请退出已运行的实例）
```

运行测试：

```powershell
npm test                                                 # 前端测试（Vitest）
cargo test --manifest-path src-tauri/Cargo.toml --lib    # Rust 单元测试
cd relay; npm test                                       # 中继与加密协议测试
```

### 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/` | 前端（React + TypeScript），`utils/` 存放与 UI 解耦的纯逻辑与单元测试 |
| `src-tauri/` | Rust 后端：协议与代理、RDP / VNC、数据库、文件管理（SFTP / SCP / FTP / WebDAV / S3）、ADB / scrcpy、完整历史、MCP、远程访问与分享等；`crates/` 包含 `nexterm-core`、`nexterm-node` 与 `nexterm-node-gui` |
| `docs/` | 子文档：[MCP 指南](docs/mcp.zh-CN.md)、[远程节点指南](docs/remote-node.zh-CN.md)、[插件开发与商店](docs/plugin-sdk.zh-CN.md) |
| `relay/` | 远程访问自建中继、PWA 与会话分享页（Node.js） |
| `plugins/` | Hello 示例插件与 SDK 类型定义 |
| `bench/` | 吞吐与内存基准测试脚本 |

## 参与与社区

- 欢迎提交 Issue 与 PR；提交前请运行前端和 Rust 测试，新增界面文案需同时提供中英文。
- 社区交流：[LINUX DO](https://linux.do/)

## 许可证

[MIT](LICENSE-MIT) 或 [Apache-2.0](LICENSE-APACHE) 双许可证任选其一。Windows 构建内置的 [VcXsrv](https://sourceforge.net/projects/vcxsrv/)（`src-tauri/resources/vcxsrv/`）为独立 GPL-2.0 程序，随包附带的 [scrcpy](https://github.com/Genymobile/scrcpy) 服务端（`src-tauri/resources/scrcpy/`）为 Apache-2.0，其余依赖遵循各自许可证。
