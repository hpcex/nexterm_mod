# 插件（实验性）

在 **设置 → 插件** 中，可以安装本地插件包，也可以添加插件商店。Nexterm 使用 `.nexterm-plugin` 格式，不支持 VS Code 的 `.vsix` 文件。

## 安装本地插件

选择 **安装本地插件**，打开插件包，核对来源和申请的权限，再确认安装。只安装来自可信发布者的插件。

想试用仓库里的 Hello 计数器，可以在仓库根目录运行下面的命令，然后选择生成的插件包。

```powershell
node scripts/pack-plugin.mjs plugins/hello
```

## 添加插件商店

打开 **设置 → 插件 → 商店 → 添加商店**，填入商店地址。Nexterm 首次添加时会信任该地址提供的公钥，因此要先核对地址。后续更新会校验 Ed25519 签名及目录序号 `seq`。

## 查看插件权限

后台脚本在 Worker 中运行，界面在单独的 iframe 中运行。插件通过 SDK 与 Nexterm 通信。

| 权限 | 允许的操作 |
| --- | --- |
| `permissions.network` | 请求清单列出的 HTTPS 来源 |
| `permissions.networkRequest` | 运行时申请访问新的 HTTPS 来源，由用户确认 |
| `permissions.sessions` | 经确认打开临时 SSH 会话 |
| `permissions.credentials` | 使用 Windows 凭据管理器，按插件和来源隔离保存 |

<DocImage src="/media/diagrams/plugins.zh.png" alt="插件的 Worker、界面和 SDK 如何与 Nexterm 交互" width="2285" height="1085" />

## 开发与发布

插件可以向状态栏、工具栏、侧边栏、底部面板、标签页和对话框添加界面，也可以注册命令、快捷键、终端右键菜单、快速命令与会话来源。入口名称和参数见 [SDK 类型定义](https://github.com/rty813/nexterm/blob/main/plugins/sdk/nexterm.d.ts)与[插件开发文档](https://github.com/rty813/nexterm/blob/main/docs/plugin-sdk.zh-CN.md)。

商店是一个静态目录，可由[自建中继](/guide/relay)的 `/store/` 或其他 HTTPS 服务托管。使用 `scripts/plugin-store.mjs` 的 `keygen`、`build` 和 `verify` 子命令生成签名密钥、构建并校验目录。

```text
store/
├── index.json
├── index.json.sig
└── packages/<插件 ID>/<版本>.nexterm-plugin
```
