/**
 * batchAnalysisText — 批量视觉分析结果的文本化（复制/导出共用）
 */
import { visionResultToText } from "../../vision/visionResultText";
import type { BatchAnalysisEntry } from "./useBatchAnalysis";

export function buildBatchAnalysisText(entries: BatchAnalysisEntry[]): string {
  return entries
    .map((entry, idx) => {
      const header = `${idx + 1}. ${entry.label} (${entry.type})`;
      if (entry.status === "ok" && entry.data) {
        return `${header}\n${visionResultToText(entry.data)}`;
      }
      if (entry.status === "error") {
        return `${header}\n[error] ${entry.error ?? ""}`;
      }
      return `${header}\n[${entry.status}]`;
    })
    .join("\n\n");
}
