import { describe, expect, it } from "vitest";
import { buildBatchAnalysisText } from "../batchAnalysisText";
import type { BatchAnalysisEntry } from "../useBatchAnalysis";

describe("buildBatchAnalysisText", () => {
  it("按条目拼接成功/失败/进行中结果", () => {
    const entries: BatchAnalysisEntry[] = [
      {
        id: "a",
        label: "cat.png",
        type: "image",
        toolName: "image_analysis",
        status: "ok",
        data: { description: "一只猫" },
      },
      {
        id: "b",
        label: "bad.mp4",
        type: "video",
        toolName: "video_analysis",
        status: "error",
        error: "ffmpeg missing",
      },
      {
        id: "c",
        label: "pending.png",
        type: "image",
        toolName: "image_analysis",
        status: "pending",
      },
    ];
    const text = buildBatchAnalysisText(entries);
    expect(text).toContain("1. cat.png (image)\n一只猫");
    expect(text).toContain("2. bad.mp4 (video)\n[error] ffmpeg missing");
    expect(text).toContain("3. pending.png (image)\n[pending]");
  });
});
