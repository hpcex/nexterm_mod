/**
 * Strings of the collection runner's newer parts (`components/api/RunnerTab.tsx`): stream limits,
 * assertions, script errors, skipped requests and stream message counts (`api.runner.*`).
 * Deep-merged into the resources of i18n.ts after i18n.api.ts. Chinese and English must stay in
 * step.
 */

const ZH = {
  runner: {
    streams: "流式请求",
    streamMax: "收到",
    streamMaxPlaceholder: "默认",
    streamMaxUnit: "条或",
    streamMs: "秒后结束",
    streamHint:
      "达到条数或时长后结束接收，再执行断言和脚本。",
    assertions: "断言 {{passed}}/{{total}}",
    skippedCount: "{{count}} 跳过",
    skipped: "已跳过（bru.runner.skipRequest）",
    assert: "断言",
    test: "测试",
    scriptError: "脚本错误",
    messages: "收到 {{count}} 条消息",
    sentMessages: "发送 {{count}} 条",
    ended: {
      count: "达到条数",
      time: "达到时长",
      closed: "对方结束",
      complete: "订阅结束",
      error: "出错",
      cancelled: "已取消",
    },
  },
};

const EN: typeof ZH = {
  runner: {
    streams: "Streams",
    streamMax: "End after",
    streamMaxPlaceholder: "default",
    streamMaxUnit: "messages or",
    streamMs: "seconds",
    streamHint:
      "Run assertions and scripts when the message or time limit is reached.",
    assertions: "assertions {{passed}}/{{total}}",
    skippedCount: "{{count}} skipped",
    skipped: "Skipped (bru.runner.skipRequest)",
    assert: "Assert",
    test: "Test",
    scriptError: "Script error",
    messages: "{{count}} messages received",
    sentMessages: "{{count}} sent",
    ended: {
      count: "message count reached",
      time: "time limit reached",
      closed: "ended by the server",
      complete: "subscription completed",
      error: "error",
      cancelled: "cancelled",
    },
  },
};

export const apiRunnerResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
