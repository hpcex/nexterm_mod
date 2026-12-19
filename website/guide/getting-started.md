# 安装与首次连接

Nexterm 是一款开源的 Windows 终端。装好后，可以先打开一个本地 PowerShell，也可以直接导入已有的 SSH 会话。

## 安装 Nexterm

1. 在 [GitHub Releases](https://github.com/rty813/nexterm/releases) 下载 Windows 安装包（EXE 或 MSI）。桌面客户端需要 64 位 Windows 10 或 11，以及 Microsoft Edge WebView2 运行时。
2. 运行安装程序，从开始菜单打开 Nexterm。安装包包含 Nexterm Node 和随附工具。
3. 首次启动时，在「选择配置存储位置」中选择保存会话、设置和命令历史的目录。一般保留默认的「用户目录」即可。

想把配置和程序放在一起，选择 **程序运行目录（便携）**。Nexterm 会把配置放在程序旁的 `data` 目录里。如果程序装在不可写的目录中，可以改选「指定目录」。更换存储位置需要重启，先结束正在运行的任务。

## 打开第一个会话

在窗口顶部的快速连接栏中输入以下内容之一，按回车。示例里的用户名、主机名和端口请换成自己的。

| 要打开的会话 | 快速连接栏输入 |
| --- | --- |
| 本地 PowerShell | `powershell` |
| 本地 WSL | `wsl` |
| SSH（默认端口） | `ssh dev@server.example.com` |
| SSH（指定端口） | `ssh dev@server.example.com:2222` |
| Windows 远程桌面 | `rdp://desktop.example.com` |

首次连接 SSH 时，核对服务器的主机密钥指纹，确认后按提示登录。常用连接可以在左侧「会话管理」中点 **新建**，填好连接信息并保存。以后双击会话名称即可打开。

<DocImage src="/media/hero.jpg" alt="左侧选择会话，中间运行命令，右侧查看远程文件" width="1124" height="680" />

如果已经在用 WindTerm、Xshell 等客户端，点击欢迎页的 **导入**。可迁移的会话、分组和密码取决于来源，详见[导入会话与配置](/guide/migration)。

## 连上服务器后

| 操作 | 入口 |
| --- | --- |
| 在本机编辑远程配置 | 按 `Ctrl+Shift+O` 打开[文件浏览器](/guide/file-manager) |
| 查找已经滚出屏幕的日志 | 按 `Ctrl+Shift+F` [搜索终端历史](/guide/performance) |
| 查看 Linux 进程和容器 | 点击 SSH 窗格上方的[服务器资源](/guide/server-monitor) |
| 调试内网接口 | 在 [API 会话](/guide/api)顶部选择经由已有的 SSH 会话发送请求 |
| 并排打开几个会话 | 使用[分屏与快捷命令](/guide/workspace) |
| 让 Claude Code 或 Codex 使用已有连接 | 在设置中[配置 MCP](/guide/mcp) |

## 更新与随附组件

Nexterm 可以在应用内检查 GitHub Releases 上的更新，并用 SHA-256 校验下载文件。安装包随附 Windows 本地终端使用的 OpenConsole、X11 转发使用的 VcXsrv、[Android 镜像](/guide/adb)使用的 scrcpy 服务端，以及[远程节点](/guide/remote-node)的命令行和图形界面程序。
