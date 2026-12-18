/**
 * Strings of a request's own proxy in the API workbench (`components/api/RequestProxySettings.tsx`,
 * `utils/apiProxy.ts`, the proxy routes of `utils/apiRoute.ts`): `apiProxy.*`, and the trust
 * feature `api.security.feature.requestProxies`. Deep-merged into the resources of i18n.ts after
 * the other API files. Chinese and English must stay in step.
 */

const ZH = {
  title: "代理",
  mode: "模式",
  inherit: "继承",
  direct: "不使用代理",
  custom: "自定义",
  inheritNow: "当前为：{{route}}",
  directHint: "跳过默认代理，仍经由 {{route}}",
  customHint: "连接路线 · {{route}}",
  protocol: "协议",
  host: "主机和端口",
  auth: "需要认证",
  user: "用户名 / 密码",
  password: "密码",
  bypass: "不经代理的主机",
  bypassHint: "逗号分隔，例如 localhost, *.corp",
  varsHint: "密码可使用变量，如 {{example}}。",
  passwordNote: "密码将以明文保存并随文件共享。建议改用 {{example}}。",
  httpsNote: "使用系统证书校验 HTTPS 代理。",
  untrusted: "请求目录未受信任，自定义代理已停用。",
  problem: {
    host: "请填写代理主机",
    port: "端口需为 1–65535 或变量",
  },
  mark: {
    custom: "此请求使用自己的代理：{{host}}",
    direct: "此请求不使用代理",
  },
  route: {
    request: "经请求代理 {{kind}} {{host}}",
    requestOver: "经请求代理 {{kind}} {{host}}（{{over}}）",
    requestBypassed: "{{over}}（不经请求代理的主机）",
    collectionBypassed: "{{over}}（不经默认代理的主机）",
    noProxy: "{{over}}（此请求不使用代理）",
    ignored: "{{over}}（请求目录未受信任，未使用请求自己的代理）",
  },
  command: {
    grpcurlSocks: "grpcurl 只支持 HTTP 代理（HTTPS_PROXY），命令里没有带上此请求的 SOCKS 代理。",
    websocatProxy: "websocat 只支持 SOCKS5 代理（--socks5），命令里没有带上此请求的代理。",
  },
};

const EN: typeof ZH = {
  title: "Proxy",
  mode: "Mode",
  inherit: "Inherit",
  direct: "No proxy",
  custom: "Custom",
  inheritNow: "Currently: {{route}}",
  directHint: "The default proxy is not used. Route · {{route}}",
  customHint: "Route · {{route}}",
  protocol: "Protocol",
  host: "Host and port",
  auth: "Needs authentication",
  user: "User name / password",
  password: "Password",
  bypass: "Hosts not proxied",
  bypassHint: "Comma separated, e.g. localhost, *.corp",
  varsHint: "Use a variable such as {{example}} for the password.",
  passwordNote: "Passwords are shared in clear text. Use a variable such as {{example}}.",
  httpsNote: "HTTPS proxies use system certificates.",
  untrusted: "Folder not trusted. Custom proxy disabled.",
  problem: {
    host: "Enter the proxy host",
    port: "The port must be 1–65535 or a variable",
  },
  mark: {
    custom: "This request has its own proxy: {{host}}",
    direct: "This request uses no proxy",
  },
  route: {
    request: "Via request proxy {{kind}} {{host}}",
    requestOver: "Via request proxy {{kind}} {{host}} ({{over}})",
    requestBypassed: "{{over}} (host not proxied by the request proxy)",
    collectionBypassed: "{{over}} (host not proxied by the default proxy)",
    noProxy: "{{over}} (no proxy for this request)",
    ignored: "{{over}} (request proxy ignored: folder not trusted)",
  },
  command: {
    grpcurlSocks: "grpcurl only takes HTTP proxies (HTTPS_PROXY): the command leaves out this request's SOCKS proxy.",
    websocatProxy: "websocat only takes SOCKS5 proxies (--socks5): the command leaves out this request's proxy.",
  },
};

export const apiProxyResources = {
  "zh-CN": { apiProxy: ZH, api: { security: { feature: { requestProxies: "请求自己的代理 {{detail}}" } } } },
  "en-US": { apiProxy: EN, api: { security: { feature: { requestProxies: "Requests' own proxies {{detail}}" } } } },
};
