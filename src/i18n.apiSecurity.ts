/**
 * Strings of collection trust in the API workbench (`components/api/TrustPanel.tsx`, the TLS
 * notices of the timeline and the collection settings, NTLM with the Windows logon, `.env` paths):
 * `api.security.*`. Deep-merged into the resources of i18n.ts after i18n.api.ts. Chinese and
 * English must stay in step.
 */

const ZH = {
  security: {
    banner: "此集合位于外部目录，信任后才会启用：",
    trust: "信任此集合",
    revoke: "取消信任",
    untrustedHint:
      "未信任时：脚本不运行，集合代理、TLS 设置和客户端证书不生效，NTLM 不能以当前 Windows 账户登录，process.env 只含集合自己的 .env；断言和响应后变量照常运行，但表达式只能读取 req、res 和变量。",
    feature: {
      scripts: "脚本",
      proxy: "集合代理 {{detail}}",
      insecureTls: "忽略证书错误",
      caCertificate: "自定义 CA 证书",
      clientCertificates: "客户端证书",
      windowsLogon: "以当前 Windows 账户进行 NTLM 登录",
      systemEnv: "本机环境变量 {{detail}}",
      outsideFiles: "上传集合目录外的文件 {{detail}}",
    },
    section: "信任",
    managed: "数据目录里的集合始终受信任。",
    trusted: "已信任此集合。",
    untrusted: "未信任此集合。",
    enables: "信任后启用：",
    enabled: "已启用：",
    nothing: "此集合没有需要信任才能启用的内容。",
    revokeHint: "取消信任后，从下一个请求起按未受信任处理。",
    ignoredTls: "集合未受信任，未采用：{{list}}",
    listSep: "、",
    settingsIgnored: "此集合未受信任，这里的设置暂不生效。信任此集合后才会采用。",
    ntlm: {
      windowsLogon: "使用当前 Windows 登录账户（SSPI）",
      windowsLogonHint:
        "不需要密码：由 Windows 以当前登录的账户完成 NTLM 认证。仅在 Windows 上、且集合受信任时可用；文件里用户名和密码留空（Bruno 打开时视为未填写）。",
      emptyMeansLogon: "用户名和密码都留空时，以当前 Windows 登录账户认证。",
    },
    dotEnvOutside: ".env 文件必须在集合目录内，否则不会读取。",
  },
};

const EN = {
  security: {
    banner: "This collection is in a folder of yours; these take effect only after you trust it:",
    trust: "Trust this collection",
    revoke: "Revoke trust",
    untrustedHint:
      "Untrusted: scripts don't run, the collection's proxy, TLS settings and client certificates are ignored, NTLM can't sign in as the current Windows account, and process.env holds only the collection's own .env; assertions and post-response variables still run, but their expressions can only read req, res and variables.",
    feature: {
      scripts: "Scripts",
      proxy: "Collection proxy {{detail}}",
      insecureTls: "Ignore certificate errors",
      caCertificate: "Custom CA certificate",
      clientCertificates: "Client certificates",
      windowsLogon: "NTLM sign-in as the current Windows account",
      systemEnv: "This computer's environment variables {{detail}}",
      outsideFiles: "Uploading files outside the collection folder {{detail}}",
    },
    section: "Trust",
    managed: "Collections in the data folder are always trusted.",
    trusted: "You trust this collection.",
    untrusted: "You don't trust this collection.",
    enables: "Trusting it turns on:",
    enabled: "Turned on:",
    nothing: "Nothing in this collection needs trust.",
    revokeHint: "Once revoked, it is treated as untrusted from the next request on.",
    ignoredTls: "Collection not trusted; not applied: {{list}}",
    listSep: ", ",
    settingsIgnored: "This collection is not trusted: the settings here don't take effect until you trust it.",
    ntlm: {
      windowsLogon: "Use the current Windows logon (SSPI)",
      windowsLogonHint:
        "No password needed: Windows signs in with the account you are logged on with. Only on Windows and in trusted collections; the file leaves user name and password empty (Bruno sees them as not filled in).",
      emptyMeansLogon: "With both user name and password empty, the current Windows logon is used.",
    },
    dotEnvOutside: "The .env file must be inside the collection folder, or it is not read.",
  },
};

export const apiSecurityResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
