/**
 * messageBoundaryTags — 协议边界消息的展示分类（2026-12-07 拆分）
 *
 * 从 `ChatMessage.tsx` 外移（该文件已达 lint:size 的 2000 行上限）。
 * 仅做**展示分类 / 协议标签剥离**，不影响消息语义与模型输入。
 */

import type { Message } from "../../types";

/**
 * 压缩摘要消息识别。
 *
 * 判据：结构化 `metadata.compactionSummary === true`（新数据）；存量数据无标记，
 * 按派生/投影 id 前缀 `compaction-summary-` / `compacted_` 识别。
 */
export function isCompactionSummaryMessage(message: Message): boolean {
  const meta = message.metadata as Record<string, unknown> | undefined;
  if (meta?.compactionSummary === true) return true;
  return (
    message.id.startsWith("compaction-summary-") ||
    message.id.startsWith("compacted_")
  );
}

/** 摘要是模型输入，`<system-info>` 是协议包装 —— 展示前剥掉 */
export function stripSystemInfoTags(text: string): string {
  return text.replace(/<\/?system-info>/gi, "").trim();
}

/**
 * Tier2 中间轮次裁剪（`<snip-boundary>`）识别。
 *
 * 后端把该提示作为 `role=user` 注入模型上下文；写入会话后，旧前端会把它当作用户
 * 发言原样渲染（真机 `session_mxa7h10r0a91d1ba17`：用户看到自己"说"了一段
 * `<snip-boundary>` 协议文本）。这里只做**展示分类**，不影响消息语义与模型输入。
 */
export function isSnipBoundaryMessage(message: Message): boolean {
  return (
    message.role === "user" &&
    typeof message.content === "string" &&
    message.content.includes("<snip-boundary>")
  );
}

export function stripSnipBoundaryTags(text: string): string {
  return text.replace(/<\/?snip-boundary>/gi, "").trim();
}
