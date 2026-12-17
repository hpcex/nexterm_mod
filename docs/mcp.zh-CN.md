# MCP 服务器与 AI 协同

Nexterm 内置 MCP 服务器，默认由用户审批 **Claude Code**、**Codex**、**Antigravity CLI (`agy`)** 等支持 MCP 的 AI Agent 对已打开的**终端**、**数据库**、**文件会话**和 **RDP / VNC 远程桌面**窗格的控制请求，也可按需打开已保存的会话。你可以在设置中选择自动允许 MCP 控制和打开会话。

## 接入方式

在 Nexterm 中打开 **设置 → 常规**（或窗格右键菜单 → **AI 控制**），一键复制对应 Agent 的接入命令并在终端运行：

- **Claude Code**：复制 Claude Code 接入命令
- **Codex**：复制 Codex 接入命令
- **Antigravity CLI (`agy`)**：复制 Antigravity CLI 接入命令

底层使用 `nexterm.exe mcp` 作为 stdio 桥，转发到正在运行的 Nexterm 本地 HTTP 端点（`127.0.0.1` + Bearer Token，记录在数据目录的 `mcp-endpoint.json` 中），因此端口变化无需重新配置客户端。

## 安全与控制机制

- **先申请、后操作**：Agent 可用 `list_panes` 查看窗格列表，但读写、输入、查库、截图或键鼠操作前必须先通过 `request_control` 获得控制权，或用 `open_session` 打开新会话。你也可以在窗格右键菜单主动选择 **AI 控制** 交出窗格。
- **托管期间锁输入**：Agent 持有窗格期间，该窗格的本地键盘（以及远程桌面窗格的本地鼠标、系统快捷键钩子和窗口自适应分辨率）会被锁定，防止人机冲突。
- **随时暂停或收回**：窗格顶部横幅实时显示 Agent 当前动作，随时可点击 **暂停** 临时接管，或点击 **收回控制** 立即结束托管（终端中正在执行的命令会发送 `Ctrl+C`，数据库会取消执行中的查询，远程桌面会释放所有按键与鼠标并恢复窗口尺寸）。
- **免确认选项**：可在 **设置 → 常规** 中开启「MCP 控制和打开会话无需确认」，此时 `request_control` 会直接获得控制权，`open_session` 会直接打开新会话。用户手动暂停的窗格恢复控制时仍会弹窗询问。SSH 主机密钥、RDP 证书和账号凭据等连接安全确认仍需用户处理。Agent 能在终端中执行任意命令，请只在信任的环境中开启。

## 远程桌面控制（RDP / VNC）

AI Agent 可以通过视觉截图与键鼠操作直接操控 Nexterm 中打开的 RDP 或 VNC 远程桌面，无需在远端机器安装任何额外代理。

![MCP 控制 RDP 示例：Codex 通过 Nexterm 的 desktop_action 删除远程 Windows 文件夹中的 ZIP 文件](media/mcp-rdp.jpg)

### 工具说明

| 工具 | 说明 |
| --- | --- |
| `desktop_screenshot` | 直接从后端帧缓冲截取远端画面（不依赖 WebView 渲染，窗口最小化也能截图），返回 PNG 图片。全屏截图默认长边缩至 `1280` 像素（可通过 `max_side` 调整）；也支持传 `region`（`x, y, w, h`）按远端原始像素局部放大，用于看清小字。 |
| `desktop_action` | 在远端桌面执行鼠标和键盘动作，默认动作后等待画面静止（`settle_ms`，默认 400 ms）并自动附带一张最新全屏截图（设 `screenshot: false` 可关闭）。 |

`desktop_action` 支持的动作：

- **鼠标点击与移动**：`left_click`、`right_click`、`middle_click`、`double_click`、`triple_click`（可配 `text` 按住 `ctrl` / `shift` 等修饰键）、`mouse_move`、`left_click_drag`（`start_coordinate` → `coordinate`）、`left_mouse_down` / `left_mouse_up`（按住未松开超过 30 秒会自动释放）、`scroll`（`up` / `down` / `left` / `right`）。
- **文本与快捷键**：`type`（输入文本，换行转 Enter、制表符转 Tab；VNC 下非 Latin-1 字符依赖服务端支持 Unicode keysym）、`key`（xdotool 风格组合键，如 `Return`、`ctrl+c`、`super+r`、`alt+F4`、`ctrl+alt+Delete`，空格分隔依次按下）、`hold_key`（按住组合键 `duration` 秒后松开）。
- **等待**：`wait`（等待 `duration` 秒）。

### 坐标与画面行为

- **统一坐标基准**：所有点击、拖拽坐标一律对应**最近一次全屏 `desktop_screenshot` 的图片坐标**；`region` 局部放大截图不改变坐标基准。
- **锁定远端分辨率**：Agent 持有桌面窗格期间，窗格尺寸变化会被暂存而不会触发远端分辨率重设，避免坐标偏移；归还控制后自动恢复同步。
- **可视化光标**：Agent 移动或点击时，截图中及 Nexterm 窗格上都会标出 AI 的鼠标位置与点击涟漪，便于实时观察。
- **安全边界**：登录界面、UAC 提权提示、`Ctrl+Alt+Del` 安全桌面等系统隔离界面仍由人工接管处理。

### Windows RDP 关联 PowerShell（实验功能）

复用当前 RDP 连接，在独立的终端标签页中直接操作远端 PowerShell，无需安装额外软件或开放新的网络端口。

尤其适合 AI 自动化操作。授权后，AI 可以直接执行命令、读取文本结果，无需反复截图和识别屏幕内容，减少图片传输和 Token 消耗，提高操作效率和准确性。

点击 RDP 顶部工具栏 **启动终端通道** 旁的问号，可查看功能介绍、操作步骤和脚本签名说明。查看说明不会挂载驱动器。按 Esc、点击关闭按钮或点击说明框外部即可收起。

点击后，按钮原位显示启动进度，鼠标移开时跟随工具栏收起。可拖动顶部把手或固定工具栏。较窄的窗格只显示图标，悬停可查看名称和当前状态。

1. 在允许运行内置脚本和微软 ConPTY 组件的 Windows 桌面中点击 **启动终端通道**。Nexterm 经当前 RDP 临时挂载只读启动盘 N，仅提供 `nexterm-rdp-console.ps1`、`conpty.dll`、`OpenConsole.exe` 和 `ConPTY-LICENSE.txt`，不共享本机目录，不改变剪贴板。
2. 挂载确认后，Nexterm 直接在远端「运行」窗口键入 PowerShell 命令并回车启动脚本；键入期间桌面画面暂停、不接收键鼠输入，「运行」窗口和命令不会显示出来。命令通过 `-WindowStyle Hidden` 隐藏控制台窗口。请等独立终端标签页出现后再操作远端桌面。同一登录会话只允许一个宿主。
3. 若约 20 秒内未连接，工具栏会提示 **需手动启动**。可能是远端桌面已锁定、有弹窗，或脚本被策略拦截。可按帮助说明在远端手动打开「运行」并输入命令，或在「此电脑」中打开启动盘 N 运行 `nexterm-rdp-console.ps1`。
4. x64 宿主在打开通道前，将两个微软组件复制到远端用户的 `%TEMP%\Nexterm-ConPTY-<随机标识>` 后加载。通道打开后即卸载只读盘。终端输入、输出、窗口尺寸和进程退出码经 RDP 动态虚拟通道（DVC）传输。
5. 关闭终端标签页只解除关联，重新打开标签页可以接着使用仍在运行的远端 PowerShell。点击 **关闭终端通道** 结束。宿主正常退出时清理临时组件，异常终止时可能留下文件。切换旧版宿主时请先关闭旧版终端通道，再重新启动。

**Windows 提示脚本未签名？**

当前内置脚本未做数字签名。启动成功不代表 Windows 已验证发布者身份。若组织要求签名或限制运行脚本，请停止共享并联系管理员。

**状态和权限**

- `list_panes` 中的 `consoleDrive` 表示挂载状态。`consoleState` 为 `ready` 才表示 PowerShell 已产生输出。
- 在 RDP 工具栏悬停 PowerShell 按钮可查看远端 ConPTY 来源。`list_panes` 中的 `consolePty` 在宿主报告后出现：`bundled <版本>` 表示使用随附组件；`system (<原因>)` 表示回退到了系统 ConPTY，原因为 `architecture`（架构不适用）、`copy`（复制失败）、`load`（加载失败）或 `create`（终端创建失败）。
- 已有 `linkedTerminal` 时，单独对该终端调用 `request_control`。终端的 `transport` 为 `rdp`，`parentPane` 指回原桌面。仅当 `consoleReady` 为真且尚无关联标签时，可用 `open_session` 传 `rdp_pane` 和 `reason` 申请打开。不要同时传 `session` 或 `target`。
- 关联终端须本机单独确认，仅限获批的 stdio 客户端。归还桌面控制权后再使用终端的 `run_command`、`wait_for`、`read_screen`，结束时调用 `release_control`。

启用 Shell 集成后，`run_command` 返回本次命令的输出、退出码和耗时。命令超时后用 `wait_for` 继续读取。启用完整回滚历史时，Nexterm 会根据执行前的提示行和命令回显提取已渲染的正文，命令结束时还会核对新的 PowerShell 提示行。续读时会跳过开头已经返回且内容相同的整行，保留缩进和重复行。例如，超时前已经返回 `q1:`，回答后会从 `q1: yes` 这一行开始返回，包含后续输出。

若关闭了完整回滚历史，或无法确认命令所在的行，Nexterm 会使用终端数据流中的输出。此时 Windows 的屏幕重绘可能导致内容重复或缺失。可用 `read_screen` 核对当前屏幕。

在独立终端标签页中可手动响应 `Read-Host` 等交互提示。MCP 的 `run_command` 适合无需交互的命令；命令超时后若在等输入（`Read-Host`、确认提示等），agent 可用 `send_keys` 回答，再用 `wait_for` 等命令结束并取输出。此功能依赖 ConPTY，需要 Windows 10 1809 或 Windows Server 2019 及以上版本。

## 终端、文件与数据库工具

`read_screen` 读取活动终端的最新屏幕，`scrollback` 额外包含其上方的回滚行。用户手动向上滚动不会改变读取范围，读屏也不会移动用户的视口。启用完整回滚历史（默认）时读取后端终端，结果包含已收到的全部输出，窗口被遮挡或最小化也不受影响；此时 `scrollback` 按逻辑行计数，跨越屏幕顶部的折行整行返回。关闭完整回滚历史时由窗格所在窗口在已排队的输出解析完成后返回快照，`scrollback` 按屏幕行计数。全屏程序只返回当前备用屏幕，`scrollback` 不会带出之前的主屏幕。

`send_keys` 和无 Shell 集成时的 `run_command` 也使用同样的读屏方式。如果输入已发送但无法获取快照，请用 `wait_for` 或 `read_screen` 核对结果，避免重复发送按键或命令。关闭完整回滚历史时，读屏需要窗口回应。

`open_session` 在等待窗口确认期间超时后会取消请求。窗口恢复响应时，已取消的请求不会再打开新标签。

除远程桌面外，Nexterm MCP 服务器还提供以下工具：

| 类别 | 工具 | 说明 |
| --- | --- | --- |
| 窗格与会话 | `list_panes`、`request_control`、`release_control`、`list_sessions`、`open_session`、`close_pane` | 查看窗格、申请/归还控制、列出已保存会话并打开新标签（支持终端、数据库、文件会话与 RDP/VNC），以及关闭自己打开的窗格。 |
| 终端交互 | `run_command`、`send_keys`、`wait_for`、`read_screen`、`read_history`、`search_history` | 执行命令（配合 Shell 集成可拿精确输出与退出码）、操控 `vim`/`top` 等交互程序、等待长任务，以及读取/搜索完整后端历史。 |
| 文件传输 | `list_files`、`upload_file`、`download_file`、`transfer_status` | 在 SSH 窗格（SFTP，无 SFTP 时自动回退 SCP）以及独立文件管理会话（SFTP / SCP / FTP / FTPS / WebDAV / S3）上浏览远端目录、收发文件或文件夹，并查询后台传输进度。 |
| 数据库 | `db_list_objects`、`db_describe`、`db_query` | 浏览库/模式/表/集合、查看表结构与建表语句、执行 SQL / MongoDB `runCommand` / Redis 命令。使用独立的 `mcp` 连接槽位（跨调用保持事务）；只读会话拦截写入；`DROP` / `TRUNCATE` / 无 `WHERE` 修改等危险语句需显式确认。 |
