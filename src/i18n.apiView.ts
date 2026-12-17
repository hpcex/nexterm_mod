/**
 * Strings of the API workbench's response viewing: the pane console (`ApiConsole.tsx`,
 * `api.paneConsole.*`), the live body, charset, server-sent event reconnecting and markers
 * (`api.view.*`), and the message log's pause / export / event filter (`api.msg.log.*`).
 * Deep-merged into the resources of i18n.ts after i18n.apiStreams.ts. Chinese and English must
 * stay in step.
 */

const ZH = {
  view: {
    marker: {
      skipped: "{{count}} 条消息未显示（界面处理不过来时跳过）",
      reconnect: "重新连接（第 {{attempt}} 次）",
      reconnectWithId: "重新连接（第 {{attempt}} 次，Last-Event-ID: {{lastId}}）",
      complete: "订阅已结束",
    },
    charset: {
      label: "{{name}}",
      hint: "响应体按 {{name}} 解码（{{source}}）",
      source: { bom: "字节顺序标记", header: "Content-Type 指定", document: "页面中的声明", guess: "按内容推测" },
    },
    live: {
      body: "响应体",
      headers: "响应头",
      waiting: "等待响应体…",
      cut: "接收中只显示开头 {{size}}，完整内容在接收完成后显示",
      binary: "响应体不是文本，接收完成后显示",
    },
    sse: {
      autoReconnect: "断线自动重连",
      autoReconnectHint: "事件流结束或断开后按服务器的 retry 间隔（默认 3 秒）重新连接，并带上 Last-Event-ID；连续失败时逐渐延长间隔",
      reconnectIn: "{{seconds}} 秒后第 {{attempt}} 次重连",
      reconnectNow: "立即重连",
      cancelReconnect: "停止重连",
      reconnecting: "正在重连（第 {{attempt}} 次）…",
      gaveUp: "连续 {{count}} 次没有收到事件，已停止重连",
    },
  },
  msg: {
    log: {
      pause: "暂停滚动",
      resume: "继续",
      pauseHint: "暂停后列表停在当前内容，方便查看；新消息照常接收",
      paused: "已暂停，{{count}} 条新消息未显示",
      export: "导出到文件（JSON Lines 或文本，按当前过滤）",
      exportTitle: "导出消息记录",
      exported: "已导出",
      exportFailed: "导出失败：{{error}}",
      allNames: "全部事件",
      jsonl: "JSON Lines",
      text: "文本",
    },
  },
  paneConsole: {
    title: "控制台",
    show: "展开控制台",
    hide: "收起控制台",
    resize: "拖动调整高度",
    all: "全部",
    network: "网络",
    script: "脚本",
    allLevels: "所有级别",
    level: { error: "错误", warn: "警告", info: "信息", log: "日志", debug: "调试" },
    filter: "过滤",
    copy: "复制（按当前过滤）",
    clear: "清空",
    empty: "这个窗格发出的请求（请求行、请求头、响应头、耗时、错误）和脚本的 console 输出会显示在这里",
    noMatch: "没有匹配的记录",
    dropped: "较早的 {{count}} 条已丢弃（最多保留 {{max}} 条）",
    counts: "{{error}} 个错误，{{warn}} 个警告",
    words: {
      more: "…（还有 {{count}} 个字符）",
      binary: "<二进制，{{size}}>",
      file: "<文件 {{path}}>",
      events: "<{{count}} 个服务器推送事件>",
      stopped: "已停止",
      reused: "复用连接",
      total: "总计",
    },
    ws: {
      closed: "已关闭",
      connectTime: "连接耗时",
    },
  },
};

const EN: typeof ZH = {
  view: {
    marker: {
      skipped: "{{count}} messages not shown (left out while the view was behind)",
      reconnect: "Reconnected (attempt {{attempt}})",
      reconnectWithId: "Reconnected (attempt {{attempt}}, Last-Event-ID: {{lastId}})",
      complete: "Subscription completed",
    },
    charset: {
      label: "{{name}}",
      hint: "The body is decoded as {{name}} ({{source}})",
      source: { bom: "byte order mark", header: "from Content-Type", document: "declared in the document", guess: "guessed from the content" },
    },
    live: {
      body: "Body",
      headers: "Headers",
      waiting: "Waiting for the body…",
      cut: "Only the first {{size}} is shown while it arrives; the whole body shows when it is complete",
      binary: "The body is not text; it shows when it is complete",
    },
    sse: {
      autoReconnect: "Reconnect automatically",
      autoReconnectHint: "When the event stream ends or drops, connect again after the server's retry time (3 seconds by default) with Last-Event-ID; the wait grows after failed attempts",
      reconnectIn: "Reconnecting in {{seconds}} s (attempt {{attempt}})",
      reconnectNow: "Reconnect now",
      cancelReconnect: "Stop reconnecting",
      reconnecting: "Reconnecting (attempt {{attempt}})…",
      gaveUp: "Stopped reconnecting after {{count}} attempts without events",
    },
  },
  msg: {
    log: {
      pause: "Pause scrolling",
      resume: "Resume",
      pauseHint: "The list stays as it is while paused, for reading; new messages are still received",
      paused: "Paused, {{count}} new messages not shown",
      export: "Export to a file (JSON Lines or text, as filtered)",
      exportTitle: "Export the message log",
      exported: "Exported",
      exportFailed: "Export failed: {{error}}",
      allNames: "All events",
      jsonl: "JSON Lines",
      text: "Text",
    },
  },
  paneConsole: {
    title: "Console",
    show: "Show the console",
    hide: "Hide the console",
    resize: "Drag to resize",
    all: "All",
    network: "Network",
    script: "Scripts",
    allLevels: "All levels",
    level: { error: "Error", warn: "Warning", info: "Info", log: "Log", debug: "Debug" },
    filter: "Filter",
    copy: "Copy (as filtered)",
    clear: "Clear",
    empty: "Requests sent from this pane (request line, headers, response headers, timings, errors) and the console output of scripts show up here",
    noMatch: "No matching entries",
    dropped: "{{count}} older entries dropped (at most {{max}} are kept)",
    counts: "{{error}} errors, {{warn}} warnings",
    words: {
      more: "… ({{count}} more characters)",
      binary: "<binary, {{size}}>",
      file: "<file {{path}}>",
      events: "<{{count}} server-sent events>",
      stopped: "stopped",
      reused: "reused connection",
      total: "total",
    },
    ws: {
      closed: "closed",
      connectTime: "connect",
    },
  },
};

export const apiViewResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
