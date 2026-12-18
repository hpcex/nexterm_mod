/**
 * Strings of the API workbench's smaller features: `.proto` and environment imports, saving a
 * request to another collection, a missing collection folder, the collection proxy, connection
 * reuse, a request's certificate check, variable candidate values, secrets taken from the
 * credential manager and the history settings (`api.more.*`, plus `api.import.f.proto` and
 * `api.collection.s.proxy`). Deep-merged into the resources of i18n.ts after i18n.api.ts.
 * Chinese and English must stay in step.
 */

const ZH = {
  import: { f: { proto: ".proto 文件" } },
  collection: { s: { proxy: "代理" } },
  more: {
    import: {
      envsAdded: "已添加环境：{{names}}",
      grpcUrl: "服务地址",
      protoHint: "按 RPC 方法生成请求和示例消息。",
      envOnlyHint: "仅导入环境，同名环境自动编号。",
    },
    copy: {
      keepFolders: "保留原文件夹路径",
      removeDraft: "保存后从草稿中删除",
      done: "已保存到 {{name}}：{{path}}",
      moved: "已移到 {{name}}：{{path}}",
    },
    missing: {
      pick: "选择请求目录",
      choose: "选择其他目录…",
      create: "重新初始化请求目录",
      notSaved: "会话没有保存，无法更新请求目录",
      created: "已初始化请求目录 {{folder}}",
    },
    tls: {
      request: "证书校验",
      inheritVerify: "跟随默认设置（校验）",
      inheritInsecure: "跟随默认设置（忽略错误）",
      verify: "校验证书",
      insecure: "忽略证书错误",
      requestHint: "仅对此请求生效",
    },
    reuse: {
      label: "复用连接",
      hint: "同一主机可复用连接，切换路线后重新连接。",
    },
    proxy: {
      hint: "仅在目录受信任且会话直连时生效。",
      mode: "代理",
      inherit: "跟随会话",
      on: "使用下面的代理",
      off: "不使用代理",
      remove: "清除代理设置",
      protocol: "协议",
      host: "主机和端口",
      auth: "需要认证",
      user: "用户名 / 密码",
      password: "密码",
      bypass: "不经代理的主机",
      passwordNote: "密码会以明文共享，建议使用秘密变量。",
    },
    variants: {
      base: "候选值",
      first: "默认",
      add: "添加候选值",
      pick: "选择使用的候选值",
      rename: "重命名当前候选值",
      remove: "删除当前候选值",
    },
    secretRef: {
      use: "使用凭据管理器中的凭据",
      hint: "发送时读取凭据，不显示原值。",
      label: "凭据 {{name}} 的{{field}}",
      missing: "（凭据已删除）",
      clear: "不再使用凭据",
      pickCredential: "选择凭据",
      none: "凭据管理器里没有可用的凭据",
      pickField: "选择字段",
      apply: "使用",
      f: { password: "密码", passphrase: "私钥口令", username: "用户名" },
    },
    history: {
      settings: "历史设置",
      record: "记录发送的请求",
      keep: "保留最近",
      hint: "仅保存在本机，范围 {{min}}–{{max}} 条。",
    },
  },
};

const EN: typeof ZH = {
  import: { f: { proto: ".proto files" } },
  collection: { s: { proxy: "Proxy" } },
  more: {
    import: {
      envsAdded: "Environments added: {{names}}",
      grpcUrl: "Server address",
      protoHint: "Create requests and sample messages for each RPC method.",
      envOnlyHint: "Import environments only. Duplicate names are numbered.",
    },
    copy: {
      keepFolders: "Keep the folder path",
      removeDraft: "Remove it from the drafts after saving",
      done: "Saved to {{name}}: {{path}}",
      moved: "Moved to {{name}}: {{path}}",
    },
    missing: {
      pick: "Choose the request folder",
      choose: "Choose another folder…",
      create: "Initialize the request folder",
      notSaved: "The session is not saved, so its folder cannot be changed",
      created: "Initialized the folder at {{folder}}",
    },
    tls: {
      request: "Certificate check",
      inheritVerify: "Use session default (verify)",
      inheritInsecure: "Use session default (ignore errors)",
      verify: "Verify certificates",
      insecure: "Ignore certificate errors",
      requestHint: "This request only",
    },
    reuse: {
      label: "Reuse connections",
      hint: "Reuse connections to the same host until the route changes.",
    },
    proxy: {
      hint: "Applies only to direct connections from trusted folders.",
      mode: "Proxy",
      inherit: "Use session settings",
      on: "Use this proxy",
      off: "No proxy",
      remove: "Clear proxy settings",
      protocol: "Protocol",
      host: "Host and port",
      auth: "Needs authentication",
      user: "User name / password",
      password: "Password",
      bypass: "Hosts not proxied",
      passwordNote: "Passwords are shared in clear text. Use a secret variable.",
    },
    variants: {
      base: "Value",
      first: "Default",
      add: "Add a candidate value",
      pick: "The candidate value in use",
      rename: "Rename this candidate value",
      remove: "Remove this candidate value",
    },
    secretRef: {
      use: "Use a credential of the credential manager",
      hint: "Read at send time. The value stays hidden.",
      label: "{{field}} of credential {{name}}",
      missing: "(deleted credential)",
      clear: "Stop using the credential",
      pickCredential: "Choose a credential",
      none: "No usable credentials in the credential manager",
      pickField: "Choose a field",
      apply: "Use",
      f: { password: "password", passphrase: "key passphrase", username: "user name" },
    },
    history: {
      settings: "History settings",
      record: "Record sent requests",
      keep: "Keep the last",
      hint: "Stored locally. Range {{min}}–{{max}}.",
    },
  },
};

export const apiMoreResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
