# 导入会话与配置

在欢迎页或会话管理器的工具栏点 **导入**。Nexterm 会查找本机已有的配置文件。找到后，点对应的客户端查看导入选项。如果列表里没显示，可以手动选择文件或目录。

**Xshell、MobaXterm 和 FinalShell 保存的密码不会导入。** 首次打开导入的会话时，请按提示输入密码。

<DocImage src="/media/import-dialog.jpg" alt="导入窗口中按客户端列出已找到的配置" width="820" height="837" />

## 从终端客户端导入

| 来源 | 选择的文件或目录 | 可以导入的内容 |
| --- | --- | --- |
| WindTerm | WindTerm 配置目录 | 分组、主机配置、快捷命令和配色方案，可选择是否导入密码 |
| OpenSSH | `~/.ssh/config` | 主机别名、地址、用户、端口、私钥路径和 `ProxyJump` 等设置 |
| Xshell | `.xsh` 会话文件或所在目录 | 会话和目录结构 |
| MobaXterm | 会话导出文件或 `MobaXterm.ini` | 会话配置。便携版的 INI 文件在程序旁边 |
| SecureCRT | 配置目录里的 `Sessions`，或「导出设置」生成的 XML | 会话和已保存的密码。使用配置口令时需要提供该口令 |
| FinalShell | 保存连接的目录 | SSH 连接和分组 |

SecureCRT 的默认配置目录是 `%APPDATA%\VanDyke\Config`。从 `Sessions` 导入时，Nexterm 也会读取旁边的 `Credentials` 目录，并把会话关联到对应的凭据。

## 从数据库客户端导入

- **Navicat** 支持导入导出的 `.ncx` 文件，包括关系型数据库连接和 MongoDB 副本集。
- **dbx** 选择它的数据目录。便携版使用程序旁的 `data` 文件夹。

导入后，在会话管理器里打开一个[数据库连接](/guide/database)，核对地址和默认数据库。

## 从 API 客户端导入

打开 [API 会话](/guide/api#import-export)，在会话顶部点击 **导入**，选择 Reqable、Postman 或 OpenAPI 文件。预览请求和文件夹后，再确认导入。

## 同步或备份 Nexterm 配置

在多台电脑上使用 Nexterm，可以选择 S3 兼容存储、WebDAV、GitHub Gist 或本地及网络共享文件夹。同步内容包括会话、快捷命令、主题、常规设置、命令历史和插件列表。同步目标、日志目录、远程访问开关和只读选项保留在本机。中继地址和主机令牌会随设置同步。

备份或上传包含已保存会话或凭据时，必须设置加密密码。同步支持合并冲突和恢复历史快照。只需要搬迁一次时，可以导出带密码的离线备份，再到另一台电脑导入。备份使用 PBKDF2 和 AES-256-GCM 加密。
