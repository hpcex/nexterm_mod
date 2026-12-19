import { describe, expect, it } from "vitest";
import { apiFolderOwner, apiLocation, apiTargetSummary, folderName, methodClass, needsProtectedConfirm } from "../utils/apiSession";
import { categoryOf, kindsOf } from "../utils/sessionKinds";
import { isTerminalSession } from "../types/domain";
import { takesVia } from "../utils/viaSession";

describe("api sessions", () => {
  it("defaults to session storage and reserves drafts for quick requests", () => {
    expect(apiLocation(undefined)).toBe("managed");
    expect(apiLocation({ drafts: true })).toBe("drafts");
    expect(apiLocation({})).toBe("managed");
    expect(apiLocation({ folder: "D:\\repo\\api" })).toBe("folder");
    expect(apiLocation({ folder: "  " })).toBe("managed");
    expect(folderName("D:\\repo\\api\\")).toBe("api");
    expect(apiTargetSummary({ api: { folder: "D:\\repo\\api" } })).toBe("API · D:\\repo\\api");
    expect(apiTargetSummary({ api: {} })).toBe("API · Nexterm");
    expect(apiTargetSummary({ api: { drafts: true } })).toBe("API");
  });

  it("allows a route edit but rejects reusing the folder in another session", () => {
    const saved = [{ protocol: "api", id: "a", api: { folder: "D:\\repo\\Api" } }] as import("../types/domain").SessionConfig[];
    expect(apiFolderOwner(saved, "a", "D:/repo/api/")).toBeUndefined();
    expect(apiFolderOwner(saved, "b", "D:/repo/api/")).toBe(saved[0]);
    expect(apiFolderOwner(saved, "b", "D:/repo/other")).toBeUndefined();
  });

  it("asks before changing data in protected environments", () => {
    expect(needsProtectedConfirm("POST", "prod", ["prod"])).toBe(true);
    expect(needsProtectedConfirm("get", "prod", ["prod"])).toBe(false);
    expect(needsProtectedConfirm("DELETE", "dev", ["prod"])).toBe(false);
    expect(needsProtectedConfirm("DELETE", undefined, ["prod"])).toBe(false);
  });

  it("is its own non-terminal category that can go through a session", () => {
    expect(categoryOf("api")).toBe("api");
    expect(kindsOf("api")).toEqual([{ protocol: "api" }]);
    expect(isTerminalSession({ protocol: "api" })).toBe(false);
    expect(takesVia("api")).toBe(true);
    expect(methodClass("patch")).toBe("patch");
    expect(methodClass("PROPFIND")).toBe("other");
  });
});
