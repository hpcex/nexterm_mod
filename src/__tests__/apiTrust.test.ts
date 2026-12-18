import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { dotEnvOutside, ignoredTlsKeys, isNtlmWindowsLogon, trustFeatures, withNtlmWindowsLogon } from "../utils/apiTrust";

describe("collection trust", () => {
  const none = { scripts: false, insecureTls: false, caCertificate: false, clientCertificates: false, windowsLogon: false, systemEnv: [] };

  it("lists what trusting turns on", () => {
    expect(trustFeatures(null)).toEqual([]);
    expect(trustFeatures(none)).toEqual([]);
    expect(
      trustFeatures({ scripts: true, proxy: "p.corp:3128", insecureTls: true, caCertificate: true, clientCertificates: true, windowsLogon: true, systemEnv: ["HOME", "TOKEN"], outsideFiles: ["../a.bin"] })
    ).toEqual([
      { key: "scripts" },
      { key: "proxy", detail: "p.corp:3128" },
      { key: "insecureTls" },
      { key: "caCertificate" },
      { key: "clientCertificates" },
      { key: "windowsLogon" },
      { key: "systemEnv", detail: "HOME, TOKEN" },
      { key: "outsideFiles", detail: "../a.bin" },
    ]);
    expect(ignoredTlsKeys(["insecureTls", "other", "clientCertificates"])).toEqual(["insecureTls", "clientCertificates"]);
    expect(ignoredTlsKeys(undefined)).toEqual([]);
  });

  it("tells NTLM with the Windows logon apart", () => {
    expect(isNtlmWindowsLogon({ type: "ntlm" })).toBe(true);
    expect(isNtlmWindowsLogon({ type: "ntlm", username: " ", password: "", domain: "CORP" })).toBe(true);
    expect(isNtlmWindowsLogon({ type: "ntlm", username: "bob", password: "" })).toBe(false);
    expect(isNtlmWindowsLogon({ type: "ntlm", username: "", password: "pw" })).toBe(false);
    expect(isNtlmWindowsLogon({ type: "basic" })).toBe(false);
    expect(isNtlmWindowsLogon("inherit")).toBe(false);
    expect(withNtlmWindowsLogon({ type: "ntlm", username: "bob", password: "pw", domain: "CORP" }, true)).toEqual({ type: "ntlm", username: "", password: "", domain: "" });
  });

  it("finds .env paths outside the collection", () => {
    const root = "C:\\repo\\api";
    expect(dotEnvOutside(root, "")).toBe(false);
    expect(dotEnvOutside(root, ".env.dev")).toBe(false);
    expect(dotEnvOutside(root, "env/../.env")).toBe(false);
    expect(dotEnvOutside(root, "./env/.env")).toBe(false);
    expect(dotEnvOutside(root, "../.env")).toBe(true);
    expect(dotEnvOutside(root, "env/../../x.env")).toBe(true);
    expect(dotEnvOutside(root, "C:\\Users\\me\\.aws\\credentials")).toBe(true);
    expect(dotEnvOutside(root, "c:/repo/api/env/.env")).toBe(false);
    expect(dotEnvOutside(root, "C:\\repo\\api-other\\.env")).toBe(true);
    expect(dotEnvOutside(root, "/etc/passwd")).toBe(true);
  });

  it("has its strings in both languages", () => {
    const keys = [
      "api.security.banner",
      "api.security.untrustedHint",
      "api.security.feature.windowsLogon",
      "api.security.feature.systemEnv",
      "api.security.feature.outsideFiles",
      "api.security.ignoredTls",
      "api.security.settingsIgnored",
      "api.security.ntlm.windowsLogon",
      "api.security.ntlm.emptyMeansLogon",
      "api.security.dotEnvOutside",
      "api.security.revoke",
    ];
    for (const lng of ["zh-CN", "en-US"]) for (const k of keys) expect(i18n.exists(k, { lng }), `${lng} ${k}`).toBe(true);
    expect(i18n.exists("api.trust.banner")).toBe(false);
  });
});
