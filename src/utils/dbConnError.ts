// Connection errors of database sessions: the driver's text tidied, and what it most likely means.

/** Why a connection failed, as far as the message tells; the card shows `db.connErr.<reason>`. */
export type ConnReason = "unreachable" | "refused" | "timeout" | "dns" | "auth" | "tls" | "database" | "replicaSet" | "via" | "other";

/** The driver's message without its debugging tail (labels, raw server reply, "Kind:" prefix). */
export function tidyConnError(text: string): string {
  let t = text.trim();
  const cut = [", labels: {", ", labels: Some(", ", source: None", ", server response:"].map((m) => t.indexOf(m)).filter((i) => i > 0);
  if (cut.length) t = t.slice(0, Math.min(...cut));
  t = t.replace(/^(无法连接 \w+[:：]\s*)?Kind:\s*/, "$1");
  return t.trim();
}

/** The likely reason of a failed connection, from the error text. */
export function connReason(text: string): ConnReason {
  const t = text.toLowerCase();
  // The saved SSH session gone through (Rust `via.rs`) is missing or its login failed: not this
  // server's login (no login prompt for it).
  if (/经由的?会话/.test(t)) return "via";
  if (/authentication failed|auth(entication)? error|access denied|password authentication|login failed|wrong password|invalid password|noauth|wrongpass|scram|unauthorized|invalidaccesskeyid|signaturedoesnotmatch|用户名或密码错误|身份验证失败|认证失败|登录失败/.test(t)) return "auth";
  if (/unknown database|database .* does not exist|cannot open database|no such database/.test(t)) return "database";
  if (/certificate|tls|ssl|handshake/.test(t)) return "tls";
  if (/no such host|failed to lookup|name or service not known|nodename nor servname|dns|getaddrinfo|could not resolve/.test(t)) return "dns";
  if (/refused|10061|actively refused/.test(t)) return "refused";
  // A replica set name was given but the members found are not one (or the other way round).
  if (/replicaset|replica set|setname|rsprimary|rsghost/.test(t) && /server selection/.test(t)) return "replicaSet";
  if (/server selection timeout|no available servers|unreachable|no route to host|network is unreachable|10065|10051/.test(t)) return "unreachable";
  if (/timed out|timeout|10060/.test(t)) return "timeout";
  return "other";
}

/** The addresses in a MongoDB topology dump (`Address: 1.2.3.4:27017`), to name them in the hint. */
export function topologyAddresses(text: string): string[] {
  return [...new Set([...text.matchAll(/Address:\s*([^\s,}]+)/g)].map((m) => m[1]))];
}
