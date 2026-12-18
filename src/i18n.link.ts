/**
 * Strings of the entry points into the API workbench and "through this session" connections
 * (server monitor ports and containers, port forwards, terminal links and commands, the session
 * tree, quick connect). Deep-merged into the resources of i18n.ts.
 */

export const linkResources = {
  "zh-CN": {
    apiLink: {
      debugApiVia: "调试 API（经此会话）",
      connectDbVia: "连接数据库（{{engine}}，经此会话）",
      connectDesktopVia: "远程桌面连接（{{protocol}}，经此会话）",
      asDatabase: "作为数据库连接",
      saveFirst: "先保存这个 SSH 会话才能经由它",
      containerIp: "容器 IP",
      noContainerIp: "没有取到容器“{{name}}”的 IP 地址（容器没有运行，或使用了 host 网络）",
      terminalUrlVia: "经此会话调试 API",
      terminalUrl: "在 API 调试中打开",
      openCommand: "在 API 调试中打开",
      openCommandVia: "在 API 调试中打开（经此会话）",
      sessionDebug: "经此会话调试 API",
      tabVia: "{{base}}（经 {{name}}）",
      notACommand: "不是 curl / grpcurl / websocat 命令",
      importFailed: "无法在 API 调试中打开：{{error}}",
    },
  },
  "en-US": {
    apiLink: {
      debugApiVia: "Debug API (via this session)",
      connectDbVia: "Connect database ({{engine}}, via this session)",
      connectDesktopVia: "Remote desktop ({{protocol}}, via this session)",
      asDatabase: "Connect as database",
      saveFirst: "Save this SSH session first to connect through it",
      containerIp: "container IP",
      noContainerIp: "Couldn't get the IP address of container \"{{name}}\" (it isn't running, or uses the host network)",
      terminalUrlVia: "Debug API via this session",
      terminalUrl: "Open in API debugger",
      openCommand: "Open in API debugger",
      openCommandVia: "Open in API debugger (via this session)",
      sessionDebug: "Debug API via this session",
      tabVia: "{{base}} (via {{name}})",
      notACommand: "Not a curl / grpcurl / websocat command",
      importFailed: "Couldn't open it in the API debugger: {{error}}",
    },
  },
};
