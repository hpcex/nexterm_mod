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
  hint: "此请求自己的代理，保存在集合的 nexterm.json 里，随集合共享。",
  inheritNow: "当前为：{{route}}",
  directHint: "不使用集合代理，仍经窗格的网络路由：{{route}}",
  customHint: "代理服务器经窗格的网络路由连接：{{route}}",
  protocol: "协议",
  host: "主机和端口",
  auth: "需要认证",
  user: "用户名 / 密码",
  password: "密码",
  bypass: "不经代理的主机",
  bypassHint: "逗号分隔，例如 localhost, *.corp",
  varsHint: "各项都可以使用变量；密码建议用环境里的秘密变量，例如 {{example}}。",
  passwordNote: "密码以明文写在 nexterm.json 里，会随集合共享；建议改用秘密变量，例如 {{example}}。",
  httpsNote: "HTTPS 代理：与代理之间的 TLS 按本机信任的根证书校验。",
  untrusted: "集合未受信任：此请求自己的代理不会使用（“不使用代理”仍然有效）。",
  saveFirst: "保存请求后才能设置它的代理。",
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
    collectionBypassed: "{{over}}（不经集合代理的主机）",
    noProxy: "{{over}}（此请求不使用代理）",
    ignored: "{{over}}（集合未受信任，未使用请求自己的代理）",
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
  hint: "This request's own proxy, kept in the collection's nexterm.json and shared with it.",
  inheritNow: "Currently: {{route}}",
  directHint: "The collection proxy is not used; the pane's route still is: {{route}}",
  customHint: "The proxy server is reached through the pane's route: {{route}}",
  protocol: "Protocol",
  host: "Host and port",
  auth: "Needs authentication",
  user: "User name / password",
  password: "Password",
  bypass: "Hosts not proxied",
  bypassHint: "Comma separated, e.g. localhost, *.corp",
  varsHint: "Every field takes variables; for the password, a secret environment variable such as {{example}} is best.",
  passwordNote: "The password is written into nexterm.json in clear text and shared with the collection; a secret variable such as {{example}} is better.",
  httpsNote: "HTTPS proxy: the TLS connection to the proxy is checked against this computer's trusted root certificates.",
  untrusted: "This collection is not trusted: the request's own proxy is not used (\"No proxy\" still applies).",
  saveFirst: "Save the request to set its proxy.",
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
    collectionBypassed: "{{over}} (host not proxied by the collection proxy)",
    noProxy: "{{over}} (no proxy for this request)",
    ignored: "{{over}} (request proxy ignored: collection not trusted)",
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
