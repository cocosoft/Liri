/**
 * ToolInlineTags — 普通工具调用的行内小标签（P2）
 *
 * 会话日志改造的一部分：ChatArea 中普通工具从「边框卡片」降级为行内小标签，
 * 轻量不抢眼；详细过程（参数/结果/思考）统一到右侧「会话日志」面板查看。
 * 审批等待 / 多媒体展示 / 安全拦截 / question 块仍走各自专用渲染，不经此组件。
 *
 * 增强（2026-08-21）：点击小标签可就地展开该工具的完整详情（复用 ToolExecutionGroup），
 * 避免用户必须切到右侧轨迹面板才能看 args/result。
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { MessageBlock } from "../../types";
import {
  getToolDisplayName,
  getToolHumanSummary,
} from "../../utils/toolHumanSummary";
import ToolExecutionGroup from "./ToolExecutionGroup";
// 2026-11-24（批次 4 / B3/B6）：工具结果态**单一派生**（含"审批已落定/中断"，不再一律 ✓）
import { deriveToolOutcome } from "../../stores/chat/toolOutcome";
import { resolvedApprovalInboxIds } from "../../stores/chat/chat-message-shared";
import { useChatStore } from "../../stores/chat";

interface ToolInlineTagsProps {
  blocks: MessageBlock[];
}

function ToolInlineTags({ blocks }: ToolInlineTagsProps) {
  const { t } = useTranslation();
  const toolCalls = blocks.filter((b) => b.type === "tool_call" && b.toolCall);
  const statusBlocks = blocks.filter((b) => b.type === "status");
  /** 2026-11-24（批次 4 / B3）：已落定审批的 inboxId（全列表只算一次） */
  const messages = useChatStore((s) => s.messages);
  const resolvedApprovalIds = resolvedApprovalInboxIds(messages);
  // 当前展开的工具 block id（同一时间只展开一个，避免气泡被工具卡片撑爆）
  const [expandedBlockId, setExpandedBlockId] = useState<string | null>(null);

  const toggleExpand = (blockId: string): void => {
    setExpandedBlockId((prev) => (prev === blockId ? null : blockId));
  };

  return (
    <div className="flex flex-col gap-1 my-0.5">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {toolCalls.map((b) => {
          const tc = b.toolCall!;
          const displayName = getToolDisplayName(tc.name);
          const summary = getToolHumanSummary(tc);
          const outcome = deriveToolOutcome(tc, {
            isStreaming: b.isStreaming,
            resolvedInboxIds: resolvedApprovalIds,
          });
          const isRunning = outcome === "running";
          const isFailed = outcome === "failed";
          const isNotSuccess = outcome === "not_success";
          const isPendingOrInterrupted =
            outcome === "pending_approval" || outcome === "interrupted";
          const icon = isRunning
            ? "🔄"
            : isFailed
              ? "✗"
              : outcome === "pending_approval"
                ? "⏳"
                : outcome === "interrupted"
                  ? "⏸"
                  : isNotSuccess
                    ? "⚠"
                    : outcome === "unknown"
                      ? "🔧"
                      : "✓";
          const argsText = tc.arguments
            ? JSON.stringify(tc.arguments)
            : undefined;
          const isExpanded = expandedBlockId === b.id;

          return (
            <button
              type="button"
              key={b.id}
              title={
                isExpanded
                  ? t("chat.clickCollapseDetail", "点击收起详情")
                  : // P2（2026-10-29）：摘要被 `truncate` 截断后原先无处可看全文（原 title 只有参数 JSON）
                    // ⇒ 悬停提示里补上完整摘要（有参数时两段一起显示）。
                    [summary, argsText].filter(Boolean).join("\n\n") ||
                    t("chat.clickViewDetail", "点击查看详情")
              }
              onClick={() => toggleExpand(b.id)}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] leading-none border cursor-pointer transition-colors ${
                isFailed
                  ? "bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-500 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950/60"
                  : isPendingOrInterrupted
                    ? // 待审批 / 已中断 = 未落定，用琥珀色区分「不是成功也不是失败」
                      "bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-600 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-950/60"
                    : isExpanded
                      ? "bg-blue-50 dark:bg-blue-950/40 border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400"
                      : "bg-gray-100 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
              }`}
            >
              <span>{icon}</span>
              <span className="font-medium whitespace-nowrap">
                {displayName}
              </span>
              {summary && (
                // 行内是 flex-wrap，放宽后换行而非挤压；更长的内容由 title 悬停给出全文
                <span className="opacity-75 truncate max-w-[280px]">
                  {summary}
                </span>
              )}
              {isRunning && (
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              )}
              <span className="opacity-50 text-[9px]">
                {isExpanded ? "▲" : "▼"}
              </span>
            </button>
          );
        })}
        {statusBlocks.map((b) => (
          <span
            key={b.id}
            className="text-[10px] text-gray-400 dark:text-gray-500"
          >
            {b.content}
          </span>
        ))}
      </div>
      {/* 展开面板：只渲染当前展开的那个工具的完整 ToolExecutionGroup（单 block） */}
      {expandedBlockId &&
        (() => {
          const target = toolCalls.find((b) => b.id === expandedBlockId);
          if (!target) return null;
          return (
            <div className="ml-1 border-l-2 border-blue-200 dark:border-blue-800 pl-2">
              <ToolExecutionGroup blocks={[target]} />
            </div>
          );
        })()}
    </div>
  );
}

export default ToolInlineTags;
