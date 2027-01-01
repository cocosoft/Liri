// 运行方式：bun run test（vitest）
/** Issue #2821：历史消息无 usage 时回退 session.metadata.tokenUsage；上下文水位取 lastPromptTokens。 */
import { describe, expect, it } from "vitest";
import {
  aggregateTokenStats,
  resolveContextUsage,
} from "../useContextSummary";

const metadataUsage = {
  inputTokens: 20109,
  outputTokens: 2,
  cacheReadTokens: 2944,
  estimatedCostUsd: 0.017376,
  totalTokens: 20111,
  lastPromptTokens: 20109,
};

describe("useContextSummary 回退 session metadata (#2821)", () => {
  it("无逐消息 usage ⇒ 明细与成本来自 metadata.tokenUsage", () => {
    const stats = aggregateTokenStats([], metadataUsage);
    expect(stats.totalInput).toBe(20109);
    expect(stats.totalOutput).toBe(2);
    expect(stats.cacheRead).toBe(2944);
    expect(stats.estimatedCost).toBeCloseTo(0.017376, 6);
  });

  it("非流式 usedTokens 取 lastPromptTokens（非累计 input+output）", () => {
    const usage = resolveContextUsage({
      messages: [],
      metadataUsage,
      isStreaming: false,
      watermark: null,
      modelContextLength: 200_000,
    });
    expect(usage.usedTokens).toBe(20109);
    expect(usage.totalInput).toBe(20109);
    expect(usage.totalOutput).toBe(2);
    expect(usage.percentage).toBeCloseTo((20109 / 200000) * 100, 4);
  });

  it("实时水位覆盖 usedTokens", () => {
    const usage = resolveContextUsage({
      messages: [],
      metadataUsage,
      isStreaming: true,
      watermark: { currentTokens: 50000, contextLimit: 128000, severity: "normal" },
      modelContextLength: 200_000,
    });
    expect(usage.usedTokens).toBe(50000);
    expect(usage.contextLength).toBe(128000);
  });
});
