/**
 * ProcessGroupGate —— 「过程」组的默认隐藏门（2026-12-02，用户裁定方案 1）
 *
 * 背景：小白用户只关心结果，不关心 LLM 调了哪些工具。聊天里的过程组
 * （思考 / 状态 / 工具调用）默认**完全不渲染**，只保留一个轻量的「查看过程」入口；
 * 需要排障时再点开。
 *
 * 状态透明：隐藏的是过程本身，不是异常信号 ——
 * 执行中 / 等待审批 / 失败 / 未成功 会在入口上直接标出，避免“看起来卡住/答完了”。
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MessageBlock } from "../../types";
import ToolInlineTags from "./ToolInlineTags";
import ToolExecutionGroup from "./ToolExecutionGroup";
import { useChatStore } from "../../stores/chat";
import {
  deriveGroupOutcome,
  processGateHint,
  type ProcessGateHint,
} from "../../stores/chat/toolOutcome";
import { resolvedApprovalInboxIds } from "../../stores/chat/chat-message-shared";
import { classifyChatBlockTier, isTierVisibleByDefault } from "./chatHierarchy";

interface ProcessGroupGateProps {
  blocks: MessageBlock[];
  /** 所属消息仍在流式生成（与 ToolExecutionGroup 同口径） */
  isStreaming?: boolean;
  /**
   * 展开后的渲染形态：
   * - `full`：高风险 / 待审批 / 含思考 ⇒ 完整多级树（ToolExecutionGroup）
   * - `inline`：普通工具组 ⇒ 行内小标签（ToolInlineTags）
   */
  variant: "full" | "inline";
}

/** 入口文案兜底（i18n 缺失时仍可读） */
const STATUS_FALLBACK: Record<
  NonNullable<ProcessGateHint["statusKey"]>,
  string
> = {
  executing: "执行中",
  pendingApproval: "等待审批",
  failed: "失败",
  notSuccess: "未成功",
  interrupted: "已中断",
};

export default function ProcessGroupGate({
  blocks,
  isStreaming,
  variant,
}: ProcessGroupGateProps) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(() =>
    blocks.some((block) =>
      isTierVisibleByDefault(
        // 旁白 text 在过程组内按过程内容处理（由消息折叠层显式归入），不因主信息类型默认展开
        classifyChatBlockTier(block.type === "text" ? "thinking" : block.type),
      ),
    ),
  );
  const messages = useChatStore((s) => s.messages);
  const resolvedApprovalIds = useMemo(
    () => resolvedApprovalInboxIds(messages),
    [messages],
  );

  const outcome = useMemo(
    () =>
      deriveGroupOutcome(
        blocks.map((b) => ({
          ...b,
          isStreaming: b.isStreaming ?? isStreaming,
        })),
        { resolvedInboxIds: resolvedApprovalIds },
      ),
    [blocks, isStreaming, resolvedApprovalIds],
  );

  const hint = useMemo(() => processGateHint(outcome), [outcome]);

  if (revealed) {
    return variant === "full" ? (
      <ToolExecutionGroup
        blocks={blocks}
        isStreaming={isStreaming}
        defaultExpanded
      />
    ) : (
      // 普通工具组展开后仍以行内标签为主；需要完整参数/结果时由标签自身再展开
      <ToolInlineTags blocks={blocks} />
    );
  }

  const tone = hint.tone;
  const running = hint.running;
  const toneClass =
    tone === "danger"
      ? "text-red-500 dark:text-red-400 hover:text-red-600"
      : tone === "warn"
        ? "text-amber-600 dark:text-amber-400 hover:text-amber-700"
        : "text-gray-400 dark:text-[var(--color-text-muted)] hover:text-gray-600 dark:hover:text-[var(--color-text-secondary)]";

  const statusText = hint.statusKey
    ? t(`chat.${hint.statusKey}`, STATUS_FALLBACK[hint.statusKey])
    : "";

  return (
    <button
      type="button"
      onClick={() => setRevealed(true)}
      aria-expanded={false}
      className={`mb-1 inline-flex items-center gap-1 text-[11px] leading-none ${toneClass} hover:underline`}
    >
      {running ? (
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--color-warning)] animate-pulse" />
      ) : null}
      {statusText ? <span>{statusText}</span> : null}
      <span>{t("chat.viewProcess", "查看过程")}</span>
    </button>
  );
}
