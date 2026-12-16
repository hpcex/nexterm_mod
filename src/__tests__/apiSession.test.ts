import { describe, expect, it } from "vitest";
import { apiLocation, apiTargetSummary, folderName, methodClass, needsProtectedConfirm } from "../utils/apiSession";
import { categoryOf, kindsOf } from "../utils/sessionKinds";
import { isTerminalSession } from "../types/domain";
import { takesVia } from "../utils/viaSession";

describe("api sessions", () => {
  it("locates the collection", () => {
    expect(apiLocation(undefined)).toBe("drafts");
    expect(apiLocation({ collectionId: "abc" })).toBe("managed");
    expect(apiLocation({ collectionId: "abc", folder: "D:\\repo\\api" })).toBe("folder");
    expect(apiLocation({ folder: "  " })).toBe("drafts");
    expect(folderName("D:\\repo\\api\\")).toBe("api");
    expect(apiTargetSummary({ api: { folder: "D:\\repo\\api" } })).toBe("API · D:\\repo\\api");
    expect(apiTargetSummary({ api: null })).toBe("API");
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
