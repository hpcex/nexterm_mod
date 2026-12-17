/**
 * Strings of the API pane's route status and its links to terminals and port forwards: the
 * "经由" picker's states and open SSH panes, routes as the timeline shows them, API forwards in
 * the port forward panel, "save as port forwarding rule", "copy as command", "run in terminal"
 * and "new API session through this session". `apiLinks.*`, deep-merged into the resources of
 * i18n.ts. Chinese and English must stay in step.
 */

const ZH = {
  route: {
    viaPane: "{{name}}（复用窗格“{{pane}}”的连接）",
    viaBackground: "{{name}}（后台登录）",
    pane: "SSH 窗格 {{name}}",
    collectionProxy: "集合代理 {{host}}",
    openPanes: "已打开的 SSH 窗格（未保存的会话）",
    paneHint: "经这个窗格的连接发送请求。窗格的会话没有保存，这个路由不能保存到会话。",
    paneGone: "（已关闭的窗格）",
  },
  state: {
    connecting: "连接中…",
    loggingIn: "后台登录中…",
    reusing: "复用窗格的连接…",
    connected: "已连接",
    failed: "失败",
  },
  forward: {
    fromApi: "来自 API 调试",
    fromApiTip: "API 窗格“{{name}}”的“在浏览器中打开”建立的临时转发，那个窗格关闭时停止",
    saveRule: "保存为端口转发规则",
    ruleSaved: "已把 {{target}} 保存为会话“{{name}}”的本地转发规则（127.0.0.1:{{port}}），以后随会话自动建立",
    ruleExists: "会话“{{name}}”已有转发到 {{target}} 的规则",
    noTarget: "无法从地址 {{url}} 得到主机和端口",
    blocked: {
      saveFirst: "经由的 SSH 窗格的会话没有保存：先保存会话才能保存规则",
      direct: "路由不经过 SSH 会话（直连），没有可以保存规则的会话",
      node: "路由经远程节点，端口转发规则只能保存到 SSH 会话",
      jump: "路由经会话里设置的跳板机，不是已保存的 SSH 会话；改为“经由已保存的 SSH 会话”后才能保存",
      proxy: "路由经代理，端口转发规则只能保存到 SSH 会话",
      missing: "经由的会话不存在或已删除",
      paneGone: "经由的 SSH 窗格已关闭",
    },
  },
  command: {
    copyGrpcurl: "复制为 grpcurl 命令",
    copyWebsocat: "复制为 websocat 命令",
  },
  terminal: {
    run: "在终端中运行",
    runPane: "在终端中运行（{{name}}，复用连接）",
    runSession: "在终端中运行（登录 {{name}}）",
    runNode: "在终端中运行（节点 {{name}}）",
    runLocal: "在终端中运行（本机 CMD）",
    secretTitle: "命令包含秘密变量",
    secretMsg: "命令里有秘密变量 {{names}} 的值。在终端中运行时，它们会显示在屏幕和回滚区里，也可能写进会话日志和 shell 的历史记录。",
    secretRun: "仍然运行",
    secretCopy: "复制命令（用占位符代替）",
    maskedCopied: "已复制命令，秘密变量的值换成了占位符",
    started: "已在新标签页中运行命令",
    unresolved: "已在新标签页中运行命令；这些变量没有值：{{names}}",
    noteJump: "命令在本机运行，不经过会话的跳板机",
    noteProxy: "命令在本机运行，不经过会话的代理",
    protoRemote: ".proto 文件在本机，远端终端里的 grpcurl 改用服务器反射",
  },
  session: {
    newApi: "新建 API 会话（经此会话）",
  },
};

const EN: typeof ZH = {
  route: {
    viaPane: "{{name}} (reusing the connection of pane “{{pane}}”)",
    viaBackground: "{{name}} (background login)",
    pane: "SSH pane {{name}}",
    collectionProxy: "Collection proxy {{host}}",
    openPanes: "Open SSH panes (unsaved sessions)",
    paneHint: "Requests go through this pane's connection. Its session isn't saved, so this route can't be saved to the session.",
    paneGone: "(closed pane)",
  },
  state: {
    connecting: "Connecting…",
    loggingIn: "Logging in in the background…",
    reusing: "Reusing the pane's connection…",
    connected: "Connected",
    failed: "Failed",
  },
  forward: {
    fromApi: "From API debugging",
    fromApiTip: "Temporary forward of “Open in browser” in API pane “{{name}}”; stops when that pane closes",
    saveRule: "Save as port forwarding rule",
    ruleSaved: "Saved {{target}} as a local forwarding rule of session “{{name}}” (127.0.0.1:{{port}}); it starts whenever the session connects",
    ruleExists: "Session “{{name}}” already has a rule forwarding to {{target}}",
    noTarget: "Couldn't get a host and port from {{url}}",
    blocked: {
      saveFirst: "The SSH pane the route goes through isn't a saved session: save the session first",
      direct: "The route doesn't go through an SSH session (direct): there's no session to save the rule to",
      node: "The route goes through a remote node; forwarding rules can only be saved to SSH sessions",
      jump: "The route goes through the session's jump host, not a saved SSH session; switch to “Via a saved SSH session” to save it",
      proxy: "The route goes through a proxy; forwarding rules can only be saved to SSH sessions",
      missing: "The session the route goes through doesn't exist any more",
      paneGone: "The SSH pane the route goes through is closed",
    },
  },
  command: {
    copyGrpcurl: "Copy as grpcurl command",
    copyWebsocat: "Copy as websocat command",
  },
  terminal: {
    run: "Run in terminal",
    runPane: "Run in terminal ({{name}}, same connection)",
    runSession: "Run in terminal (logs in to {{name}})",
    runNode: "Run in terminal (node {{name}})",
    runLocal: "Run in terminal (local CMD)",
    secretTitle: "The command contains secret variables",
    secretMsg: "The command contains the values of the secret variables {{names}}. In a terminal they show on screen and in the scrollback, and may end up in the session log and the shell history.",
    secretRun: "Run anyway",
    secretCopy: "Copy with placeholders instead",
    maskedCopied: "Command copied; secret values replaced with placeholders",
    started: "Running the command in a new tab",
    unresolved: "Running the command in a new tab; these variables have no value: {{names}}",
    noteJump: "The command runs on this computer, not through the session's jump host",
    noteProxy: "The command runs on this computer, not through the session's proxy",
    protoRemote: "The .proto files are on this computer; grpcurl in the remote terminal uses server reflection",
  },
  session: {
    newApi: "New API session (via this session)",
  },
};

export const apiLinkResources = {
  "zh-CN": { apiLinks: ZH },
  "en-US": { apiLinks: EN },
};
