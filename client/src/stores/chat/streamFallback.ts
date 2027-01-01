/**
 * #2817：流式结束「无可见结果」兜底的纯函数。
 *
 * 规则：
 * - 存在真实可见结果（text/question/todo/code_run/workflow_run）⇒ 原样保留；
 * - 存在 tool_call/status 等结构化载体 ⇒ 由工具卡/状态卡承载，禁止把 thinking 转正文；
 * - 仅 thinking 且无任何载体 ⇒ 追加 status 占位，禁止把 thinking 当正文（也不落盘为正文）。
 */
import type { MessageBlock } from "@/types";

export interface StreamNoVisibleFallbackResult {
  finalBlocks: MessageBlock[];
  noVisibleResultTriggered: boolean;
  noContentFallbackOnly: boolean;
}

export function resolveStreamNoVisibleResultFallback(
  derivedBlocks: MessageBlock[] | undefined,
  noContentText: string,
  nowStamp: number = Date.now()
): StreamNoVisibleFallbackResult {
  const blocks = derivedBlocks ?? [];
  const hasVisibleResult = blocks.some(
    (b) =>
      b.type === "text" ||
      b.type === "question" ||
      b.type === "todo" ||
      b.type === "code_run" ||
      b.type === "workflow_run"
  );
  if (hasVisibleResult) {
    return {
      finalBlocks: blocks,
      noVisibleResultTriggered: false,
      noContentFallbackOnly: false,
    };
  }
  const hasStructuredCarrier = blocks.some(
    (b) => b.type === "tool_call" || b.type === "status"
  );
  if (hasStructuredCarrier) {
    return {
      finalBlocks: blocks,
      noVisibleResultTriggered: true,
      noContentFallbackOnly: false,
    };
  }
  const fallbackBlock: MessageBlock = {
    id: `blk_fallback_${nowStamp}`,
    type: "status",
    content: noContentText,
    isStreaming: false,
    groupId: `grp_fallback_${nowStamp}`,
  };
  return {
    finalBlocks: [...blocks, fallbackBlock],
    noVisibleResultTriggered: true,
    noContentFallbackOnly: blocks.length === 0,
  };
}
