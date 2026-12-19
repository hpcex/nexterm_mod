/**
 * Strings of collection trust in the API workbench (`components/api/TrustPanel.tsx`, the TLS
 * notices of the timeline and the collection settings, NTLM with the Windows logon, `.env` paths):
 * `api.security.*`. Deep-merged into the resources of i18n.ts after i18n.api.ts. Chinese and
 * English must stay in step.
 */

const ZH = {
  security: {
    banner: "请先信任本机请求目录，才能启用以下功能。",
    trust: "信任此请求目录",
    revoke: "取消信任",
    untrustedHint: "未信任时会禁用脚本、代理、自定义证书设置和 Windows 登录，并限制环境变量与表达式访问。",
    feature: {
      scripts: "脚本",
      proxy: "默认代理 {{detail}}",
      insecureTls: "忽略证书错误",
      caCertificate: "自定义 CA 证书",
      clientCertificates: "客户端证书",
      windowsLogon: "以当前 Windows 账户进行 NTLM 登录",
      systemEnv: "本机环境变量 {{detail}}",
      outsideFiles: "上传请求目录外的文件 {{detail}}",
    },
    section: "信任",
    managed: "Nexterm 管理的请求目录始终受信任。",
    trusted: "已信任此请求目录。",
    untrusted: "未信任此请求目录。",
    enables: "信任后启用：",
    enabled: "已启用：",
    nothing: "此请求目录没有需要信任才能启用的内容。",
    revokeHint: "取消信任后，从下一个请求起按未受信任处理。",
    ignoredTls: "请求目录未受信任，未采用：{{list}}",
    listSep: "、",
    settingsIgnored: "此请求目录未受信任，这里的设置暂不生效。信任此请求目录后才会采用。",
    ntlm: {
      windowsLogon: "使用当前 Windows 登录账户（SSPI）",
      windowsLogonHint: "仅限 Windows 和已信任的请求目录。使用当前账户，无需填写密码。",
      emptyMeansLogon: "用户名和密码都留空时，以当前 Windows 登录账户认证。",
    },
    dotEnvOutside: ".env 文件必须在请求目录内，否则不会读取。",
  },
};

const EN = {
  security: {
    banner: "Trust this local request folder to enable the following features.",
    trust: "Trust this request folder",
    revoke: "Revoke trust",
    untrustedHint: "Untrusted folders disable scripts, proxies, custom TLS settings and Windows sign-in, and limit access to environment variables and expressions.",
    feature: {
      scripts: "Scripts",
      proxy: "Default proxy {{detail}}",
      insecureTls: "Ignore certificate errors",
      caCertificate: "Custom CA certificate",
      clientCertificates: "Client certificates",
      windowsLogon: "NTLM sign-in as the current Windows account",
      systemEnv: "This computer's environment variables {{detail}}",
      outsideFiles: "Uploading files outside the request folder {{detail}}",
    },
    section: "Trust",
    managed: "Managed request folders are always trusted.",
    trusted: "You trust this request folder.",
    untrusted: "You don't trust this request folder.",
    enables: "Trusting it turns on:",
    enabled: "Turned on:",
    nothing: "Nothing in this request folder needs trust.",
    revokeHint: "Once revoked, it is treated as untrusted from the next request on.",
    ignoredTls: "These settings are disabled until you trust this folder — {{list}}",
    listSep: ", ",
    settingsIgnored: "This request folder is not trusted: the settings here don't take effect until you trust it.",
    ntlm: {
      windowsLogon: "Use the current Windows logon (SSPI)",
      windowsLogonHint: "Use your signed-in Windows account in trusted folders. No password required.",
      emptyMeansLogon: "With both user name and password empty, the current Windows logon is used.",
    },
    dotEnvOutside: "The .env file must be inside the request folder, or it is not read.",
  },
};

export const apiSecurityResources = {
  "zh-CN": { api: ZH },
  "en-US": { api: EN },
};
