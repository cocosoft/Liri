// 运行方式：bun run test（vitest）
/**
 * Issue #2817：think-only 兜底不得把模型内部思考转成用户可见正文或落盘。
 */
import { describe, expect, it } from "vitest";
import type { MessageBlock } from "@/types";
import { resolveStreamNoVisibleResultFallback } from "../streamFallback";

const thinking = (content = "内部推理原文") =>
  ({ id: "th1", type: "thinking", content, isStreaming: false }) as MessageBlock;
const toolCall = () =>
  ({
    id: "tc1",
    type: "tool_call",
    toolCallId: "call_1",
    toolCall: { id: "call_1", name: "bash", arguments: {} },
  }) as MessageBlock;
const status = () =>
  ({ id: "st1", type: "status", content: "等待审批", isStreaming: false }) as MessageBlock;

function textBlocks(blocks: MessageBlock[]) {
  return blocks.filter((b) => b.type === "text");
}

describe("resolveStreamNoVisibleResultFallback（#2817）", () => {
  it("仅有 thinking + tool_call ⇒ 不转 text、不新增 text（审批/工具卡承载）", () => {
    const blocks = [thinking(), toolCall()];
    const result = resolveStreamNoVisibleResultFallback(blocks, "无内容", 1000);
    expect(textBlocks(result.finalBlocks)).toHaveLength(0);
    expect(result.finalBlocks.some((b) => b.type === "tool_call")).toBe(true);
    expect(result.noContentFallbackOnly).toBe(false);
  });

  it("仅有 thinking + status ⇒ 不转 text", () => {
    const blocks = [thinking(), status()];
    const result = resolveStreamNoVisibleResultFallback(blocks, "无内容", 1000);
    expect(textBlocks(result.finalBlocks)).toHaveLength(0);
    expect(result.finalBlocks.some((b) => b.type === "status")).toBe(true);
  });

  it("仅有 thinking（无工具/状态）⇒ 不把 thinking 当正文，走 status 占位", () => {
    const blocks = [thinking()];
    const result = resolveStreamNoVisibleResultFallback(blocks, "无内容", 1000);
    expect(textBlocks(result.finalBlocks)).toHaveLength(0);
    expect(result.finalBlocks.some((b) => b.type === "status")).toBe(true);
    expect(JSON.stringify(textBlocks(result.finalBlocks))).not.toContain(
      "内部推理原文",
    );
  });

  it("正常 text + thinking ⇒ 原样保留", () => {
    const blocks = [thinking(), { id: "tx", type: "text", content: "答复" } as MessageBlock];
    const result = resolveStreamNoVisibleResultFallback(blocks, "无内容", 1000);
    expect(result.finalBlocks).toEqual(blocks);
    expect(result.noVisibleResultTriggered).toBe(false);
  });
});
