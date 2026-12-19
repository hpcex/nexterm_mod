import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { BatchTasks } from "../components/BatchTasks";
import { batchGroups, batchTargets, exportBatch, groupTargets, INSPECTION_TEMPLATES, retryTargets, type BatchRun } from "../utils/batch";
import type { SessionConfig } from "../types/domain";
import { batchResources } from "../i18n.batch";
import { repeatedBatchEndpoints } from "../utils/batch";

const session = (id: string, group: string, protocol = "ssh"): SessionConfig => ({
  id, label: `Server ${id}`, group, protocol, host: `${id}.example.test`, port: 22, username: "test",
  authType: "password", term: "xterm-256color", keepAliveSecs: 30,
} as SessionConfig);

const targets = batchTargets([session("a", "Prod > East"), session("b", "Prod>West"), session("c", "Production"), session("local", "", "cmd")], [{ paneId: "live-a", session: session("a", "Prod>East") }]);

const run: BatchRun = {
  id: "mock-run", command: "printf 'hello'", concurrency: 2, timeoutSecs: 30, finished: true,
  results: targets.map((target, index) => ({
    target, status: index === 0 ? "succeeded" : index === 1 ? "failed" : index === 2 ? "timedOut" : "cancelled",
    stdout: 'line 1\n"quoted", text', stderr: index === 1 ? "permission denied" : "", elapsedMs: 12, exitCode: index === 1 ? 1 : null,
    error: index === 1 ? "batch.error.failed" : null, truncated: false,
  })),
};

afterEach(async () => { vi.unstubAllGlobals(); await i18n.changeLanguage("zh-CN"); });

describe("batch target selection and retries", () => {
  it("flags repeats across saved and live targets for review", () => {
    expect(repeatedBatchEndpoints(targets)).toEqual(["test@a.example.test:22"]);
    expect(repeatedBatchEndpoints(targets.slice(1))).toEqual([]);
  });
  it("includes saved and connected SSH while excluding other protocols", () => {
    expect(targets.map((target) => target.id)).toEqual(["pane:live-a", "saved:a", "saved:b", "saved:c"]);
    expect(targets[1].group).toBe("Prod>East");
  });

  it("includes descendants of selected groups with path boundaries", () => {
    expect(batchGroups(targets)).toEqual(["Prod", "Prod>East", "Prod>West", "Production"]);
    expect(groupTargets(targets, "Prod").map((target) => target.id)).toEqual(["pane:live-a", "saved:a", "saved:b"]);
    expect(groupTargets(targets, "Prod>East")).toHaveLength(2);
  });

  it("retries failed, timed out and cancelled hosts only", () => {
    expect(retryTargets(run).map((target) => target.id)).toEqual(["saved:a", "saved:b", "saved:c"]);
    expect(retryTargets({ ...run, results: [] })).toEqual([]);
  });
});

describe("batch exports", () => {
  it("quotes CSV output and includes exit code, errors, time and the executed command", () => {
    const csv = exportBatch(run, "csv", (key) => i18n.t(key));
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain('"line 1\n""quoted"", text"');
    expect(csv).toContain('"1","12"');
    expect(csv).toContain("printf 'hello'");
    expect(csv).toContain(i18n.t("batch.error.failed"));
    expect(csv).not.toContain("[object Object]");
  });

  it("neutralizes spreadsheet formulas from host names and output", () => {
    const result = { ...run.results[0], target: { ...targets[0], label: "=HYPERLINK(\"https://example.test\")" }, stdout: " \t+CMD()" };
    const csv = exportBatch({ ...run, results: [result] }, "csv", (key) => key);
    expect(csv).toContain('"\'=HYPERLINK');
    expect(csv).toContain('"\' \t+CMD()"');
  });

  it("keeps output containing Markdown fences inside its code block", () => {
    const result = { ...run.results[0], stdout: "```\n# remote output\n````" };
    const markdown = exportBatch({ ...run, results: [result] }, "md", (key) => key);
    expect(markdown).toContain("`````\n```\n# remote output\n````\n`````");
    expect(markdown).toContain("test@a.example.test:22");
  });
});

describe("batch UI translations and entry", () => {
  it.each(["zh-CN", "en-US"] as const)("renders the complete setup in %s", async (language) => {
    vi.stubGlobal("window", {});
    await i18n.changeLanguage(language);
    const markup = renderToStaticMarkup(<BatchTasks open sessions={[session("a", "Prod")]} connected={[]} onClose={() => {}} />);
    expect(markup).toContain(i18n.t("batch.title").replaceAll("&", "&amp;"));
    expect(markup).toContain(i18n.t("batch.review").replaceAll("&", "&amp;"));
    expect(markup).toContain(i18n.t("batch.templates.system").replaceAll("&", "&amp;"));
    expect(markup).toContain("aria-modal=\"true\"");
    expect(markup).not.toContain("batch.error.");
  });

  it("has matching translation keys for both languages", () => {
    const keys = (value: object, prefix = ""): string[] => Object.entries(value).flatMap(([key, child]) =>
      typeof child === "object" ? keys(child, `${prefix}${key}.`) : [`${prefix}${key}`]);
    expect(keys(batchResources["zh-CN"])).toEqual(keys(batchResources["en-US"]));
  });

  it("ships read-only inspection commands without authentication material", () => {
    expect(INSPECTION_TEMPLATES).toHaveLength(4);
    for (const template of INSPECTION_TEMPLATES) {
      expect(template.command).not.toMatch(/\b(sudo|rm|reboot|shutdown|curl|wget|password)\b|[>]/);
    }
  });
});
