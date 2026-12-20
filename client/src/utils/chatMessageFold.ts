/**
 * chatMessageFold —— 「过程旁白」折叠判据（2026-12-08 从 ChatMessage.tsx 外移；
 * 2026-12-09 迁入 utils，供渲染层与 Store 层共用同一组保护条件）。
 *
 * 2026-12-06（真机 `session_mxa7h10r0a91d1ba17`）：一轮回复里有 16 段
 * "我先把…/让我再…"的短旁白 text 块，与最终答案同屏铺开，观感是"回复碎裂"。
 *
 * 判据只读结构（CS02）：**其后仍有 tool_call、且后面还有正文**的**短** text 块
 * 属于过程旁白。`pinned` 块（中断/失败提示、权威 content 兜底）永不折叠。
 *
 * 2026-12-08 修复「正文被折叠」：原判据只看"其后是否还有 tool_call"，会把整篇
 * 正文折进「查看过程」——
 * - `session_mxea0490cddd2065b9`：6032 字报告之后继续调工具 ⇒ 报告被折叠；
 * - `session_mx433mdt40288b9d5b`：2277 字完整答复后紧跟 ask_user_question ⇒ 答复被折叠；
 * - `session_mx7p4id5869b8e72f2`：901 字答复后紧跟 ask_user_question ⇒ 答复被折叠。
 * 旁白折叠的目标只是短插话（真机旁白均 ≤115 字），因此增加长度上限 +
 * "后面还有正文"两个条件：长正文与最后一段正文始终直接可见。
 *
 * ⚠️ `MAX_NARRATION_CHARS` / `computeNarrationFold` 是**单一事实源**：
 * `stores/chat/chat-toolcall.slice.ts` 的 `reorderExplorationBlocks`（有落盘副作用）
 * 也复用它们，禁止在别处再写一份阈值或下标计算（2026-12-09 Q2）。
 */
import type { MessageBlock } from "../types";

/** 过程旁白的字符上限：超过视为正文，即使后面继续调工具也保持可见 */
export const MAX_NARRATION_CHARS = 200;

export interface NarrationFoldIndexes {
  /** 最后一个 tool_call 块的下标（无则 -1） */
  lastToolCallIndex: number;
  /** 最后一段非空正文块的下标（无则 -1） */
  lastTextIndex: number;
}

/** 预计算折叠判据所需的结构索引（单次 O(n)，避免逐块重复扫描） */
export function computeNarrationFold(
  blocks: MessageBlock[],
): NarrationFoldIndexes {
  let lastToolCallIndex = -1;
  let lastTextIndex = -1;
  blocks.forEach((b, idx) => {
    if (b.type === "tool_call") lastToolCallIndex = idx;
    if (b.type === "text" && (b.content || "").trim()) lastTextIndex = idx;
  });
  return { lastToolCallIndex, lastTextIndex };
}

/** 是否为可折叠的过程旁白（判据见文件头注释） */
export function isNarrationText(
  block: MessageBlock,
  idx: number,
  fold: NarrationFoldIndexes,
): boolean {
  return (
    block.type === "text" &&
    block.pinned !== true &&
    idx < fold.lastToolCallIndex &&
    idx < fold.lastTextIndex &&
    (block.content || "").trim().length <= MAX_NARRATION_CHARS
  );
}

/**
 * #29（2026-10-30 遗留收口）：把同一条消息内的多个 thinking 块聚合为**一个**。
 *
 * 真机一轮回复里每个工具段后各挂一个「💭 思考过程」折叠条（122 处）；
 * 渲染层只保留 1 个可展开项，内容按出现顺序拼接，流式态取任一进行中。
 * 只有 0/1 个非空 thinking 时原样返回，避免改变既有单块渲染行为。
 */
export function mergeMessageThinkingBlocks(
  blocks: MessageBlock[],
): MessageBlock[] {
  const thinkingBlocks = blocks.filter(
    (b) => b.type === "thinking" && (b.content || "").trim().length > 0,
  );
  if (thinkingBlocks.length <= 1) return blocks;

  const mergedContent = thinkingBlocks
    .map((b) => (b.content || "").trim())
    .join("\n\n");
  const firstThinking = blocks.find((b) => b.type === "thinking")!;
  const merged: MessageBlock = {
    ...firstThinking,
    content: mergedContent,
    isStreaming: thinkingBlocks.some((b) => b.isStreaming === true),
  };

  const result: MessageBlock[] = [];
  let inserted = false;
  for (const block of blocks) {
    if (block.type === "thinking") {
      if (!inserted) {
        result.push(merged);
        inserted = true;
      }
      continue;
    }
    result.push(block);
  }
  return result;
}
