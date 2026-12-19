import { invoke } from "@tauri-apps/api/core";
import { backend, isTauriRuntime } from "./backend";
import type { BatchRequest, BatchRun, BatchTarget, BatchTemplate } from "../utils/batch";

export const batchBackend = {
  describe(targets: BatchTarget[]): Promise<BatchTarget[]> {
    return invoke("batch_describe", { targets });
  },
  start(request: BatchRequest): Promise<BatchRun> {
    return invoke("batch_start", { request });
  },
  status(id: string): Promise<BatchRun> {
    return invoke("batch_status", { id });
  },
  cancel(id: string): Promise<void> {
    return invoke("batch_cancel", { id });
  },
  templates(): Promise<BatchTemplate[]> {
    if (!isTauriRuntime()) return Promise.resolve([]);
    return invoke("batch_templates");
  },
  saveTemplates(templates: BatchTemplate[]): Promise<void> {
    return invoke("batch_save_templates", { templates });
  },
  async export(text: string, format: "csv" | "md", title: string): Promise<boolean> {
    const path = await backend.pickSavePath(title, `nexterm-batch.${format}`, [{ name: format.toUpperCase(), extensions: [format] }]);
    if (!path) return false;
    await invoke("batch_export", { path, text });
    return true;
  },
};
