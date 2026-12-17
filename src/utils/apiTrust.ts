// Collection trust in the API workbench (`src-tauri/src/api/trust.rs`): what trusting a
// collection turns on, NTLM with the Windows logon, and `.env` paths the backend will not read.
import type { ApiTrustFeatures } from "../types/api";
import { isObject } from "./apiJson";

export interface TrustFeature {
  /** i18n key under `api.security.feature.` */
  key: "scripts" | "proxy" | "requestProxies" | "insecureTls" | "caCertificate" | "clientCertificates" | "windowsLogon" | "systemEnv" | "outsideFiles";
  /** The proxy address(es), or the environment variable names. */
  detail?: string;
}

/** What trusting the collection turns on, in display order. */
export function trustFeatures(f: ApiTrustFeatures | undefined | null): TrustFeature[] {
  if (!f) return [];
  const out: TrustFeature[] = [];
  if (f.scripts) out.push({ key: "scripts" });
  if (f.proxy) out.push({ key: "proxy", detail: f.proxy });
  if (f.requestProxies?.length) out.push({ key: "requestProxies", detail: f.requestProxies.join(", ") });
  if (f.insecureTls) out.push({ key: "insecureTls" });
  if (f.caCertificate) out.push({ key: "caCertificate" });
  if (f.clientCertificates) out.push({ key: "clientCertificates" });
  if (f.windowsLogon) out.push({ key: "windowsLogon" });
  if (f.systemEnv?.length) out.push({ key: "systemEnv", detail: f.systemEnv.join(", ") });
  if (f.outsideFiles?.length) out.push({ key: "outsideFiles", detail: f.outsideFiles.join(", ") });
  return out;
}

/** Names of TLS settings the backend left out (`ApiTlsInfo.ignored`) as feature keys. */
export function ignoredTlsKeys(ignored: string[] | undefined): TrustFeature["key"][] {
  const known: TrustFeature["key"][] = ["insecureTls", "caCertificate", "clientCertificates"];
  return (ignored ?? []).filter((k): k is TrustFeature["key"] => (known as string[]).includes(k));
}

/** An NTLM auth with no user name and no password: the backend signs in as the Windows logon. */
export function isNtlmWindowsLogon(auth: unknown): boolean {
  if (!isObject(auth) || auth.type !== "ntlm") return false;
  const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
  return empty(auth.username) && empty(auth.password);
}

/** The NTLM auth switched to (or away from) the Windows logon. */
export function withNtlmWindowsLogon(auth: Record<string, unknown>, on: boolean): Record<string, unknown> {
  if (on) return { ...auth, type: "ntlm", username: "", password: "", domain: "" };
  return { ...auth, type: "ntlm" };
}

/**
 * Whether a `.env` path (an environment's `dotEnvFilePath`) points outside the collection folder:
 * the backend does not read those. `root` is the collection folder.
 */
export function dotEnvOutside(root: string, path: string): boolean {
  const p = path.trim().replace(/\\/g, "/");
  if (!p) return false;
  if (/^([a-z]:\/|\/)/i.test(p)) {
    const r = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return !r || !p.toLowerCase().startsWith(`${r}/`);
  }
  let depth = 0;
  for (const seg of p.split("/")) {
    if (seg === "..") {
      depth -= 1;
      if (depth < 0) return true;
    } else if (seg && seg !== ".") {
      depth += 1;
    }
  }
  return false;
}
