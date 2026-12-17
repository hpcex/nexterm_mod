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
      protoHint: "按 service 和 rpc 方法生成 gRPC 请求和示例消息；.proto 文件复制到集合的 protos/ 目录，并加入集合的 protobuf 设置。",
      envOnlyHint: "只有环境：导入到当前集合时只添加环境，同名的环境会加上序号。",
    },
    copy: {
      pickFolder: "选择集合目录",
      notCollection: "{{folder}} 不是 OpenCollection 集合目录",
      folderCollection: "本机文件夹中的集合…",
      noCollections: "数据目录里还没有其他集合",
      keepFolders: "放到相同的文件夹路径下（缺少的文件夹会新建）",
      removeDraft: "保存后从草稿中删除",
      openAfter: "保存后打开目标集合",
      done: "已保存到 {{name}}：{{path}}",
      moved: "已移到 {{name}}：{{path}}",
    },
    missing: {
      pick: "选择集合目录",
      choose: "选择其他目录…",
      create: "在原位置新建集合",
      notCollection: "{{folder}} 不是集合目录，也不是空目录",
      notSaved: "会话没有保存，无法更新集合目录",
      created: "已在 {{folder}} 新建集合",
    },
    tls: {
      request: "证书校验",
      inheritVerify: "同集合设置（校验）",
      inheritInsecure: "同集合设置（忽略错误）",
      verify: "校验证书",
      insecure: "忽略证书错误",
      requestHint: "只对这个请求生效，保存在集合的 nexterm.json 里",
    },
    reuse: {
      label: "在请求之间复用连接",
      hint: "默认每个请求新建连接，性能页里的连接和 TLS 耗时才有意义。开启后同一窗格发往同一主机的请求复用空闲连接（证书和 HTTP 版本设置相同时），切换路由后重新建立。",
    },
    proxy: {
      hint: "集合文件里的代理（与 Bruno 通用）。只在会话直连时使用；会话设置了代理、跳板机、节点或经由会话时以会话为准；不受信任的集合不使用集合代理。",
      mode: "代理",
      inherit: "跟随会话（不使用集合代理）",
      on: "使用下面的代理",
      off: "不使用代理",
      remove: "从集合文件中删除代理设置",
      protocol: "协议",
      host: "主机和端口",
      auth: "需要认证",
      user: "用户名 / 密码",
      password: "密码",
      bypass: "不经代理的主机",
      passwordNote: "密码以明文写在集合文件里，会随集合共享；可以改用变量（例如环境里的秘密变量）。",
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
      hint: "值取自凭据管理器，发送请求时读取，不显示在这里",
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
      hint: "条请求（{{min}} - {{max}}），只保存在本机。超出的旧记录在下次发送时删除。",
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
      protoHint: "Creates a gRPC request with an example message for every rpc method of every service; the .proto files are copied to the collection's protos/ folder and added to its protobuf settings.",
      envOnlyHint: "Environments only: importing into this collection adds them; a name already taken gets a number.",
    },
    copy: {
      pickFolder: "Choose the collection folder",
      notCollection: "{{folder}} is not an OpenCollection folder",
      folderCollection: "A collection in a folder on this computer…",
      noCollections: "No other collections in the data folder yet",
      keepFolders: "Use the same folder path (missing folders are created)",
      removeDraft: "Remove it from the drafts after saving",
      openAfter: "Open the collection after saving",
      done: "Saved to {{name}}: {{path}}",
      moved: "Moved to {{name}}: {{path}}",
    },
    missing: {
      pick: "Choose the collection folder",
      choose: "Choose another folder…",
      create: "Create a collection there",
      notCollection: "{{folder}} is neither a collection folder nor empty",
      notSaved: "The session is not saved, so its folder cannot be changed",
      created: "Created a collection in {{folder}}",
    },
    tls: {
      request: "Certificate check",
      inheritVerify: "As the collection (verify)",
      inheritInsecure: "As the collection (ignore errors)",
      verify: "Verify certificates",
      insecure: "Ignore certificate errors",
      requestHint: "For this request only; kept in the collection's nexterm.json",
    },
    reuse: {
      label: "Reuse connections between requests",
      hint: "By default every request opens its own connection, so the connect and TLS times on the Performance tab mean something. When on, requests of this pane to the same host reuse idle connections (with the same certificate and HTTP version settings); changing the route starts over.",
    },
    proxy: {
      hint: "The proxy in the collection file (shared with Bruno). Used only when the session connects directly; a session with a proxy, jump host, node or via session uses its own route, and untrusted collections never use the collection proxy.",
      mode: "Proxy",
      inherit: "As the session (no collection proxy)",
      on: "Use this proxy",
      off: "No proxy",
      remove: "Remove the proxy settings from the collection file",
      protocol: "Protocol",
      host: "Host and port",
      auth: "Needs authentication",
      user: "User name / password",
      password: "Password",
      bypass: "Hosts not proxied",
      passwordNote: "The password is written into the collection file in clear text and shared with it; a variable (for example a secret environment variable) can be used instead.",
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
      hint: "The value comes from the credential manager when a request is sent; it is not shown here",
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
      hint: "requests ({{min}} - {{max}}), on this computer only. Older ones are removed when the next request is recorded.",
    },
  },
};

export const apiMoreResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
