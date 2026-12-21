/**
 * ApprovalExpiredNoticeBar — 「上一次审批已过期（未执行）」定位提示条（2026-12-21）
 *
 * 数据来自会话持久化标记 `metadata.approvalExpiredAt`（服务端展平为 `session.approvalExpiredAt`；
 * 用户重新发言后由后端清除）。用户点「定位到该消息」时复用 `chatInspectorStore.highlightedRoundId`
 * 的滚动+高亮机制（ChatMessageList 内同一实现，兼容虚拟列表离屏消息）。
 */
import { useTranslation } from "react-i18next";
import { INBOX_STATUS_EXPIRED } from "@shared/types/inbox";
import type { Message } from "../../types";

/**
 * 从当前已加载消息中找出最后一条含「过期审批块」的消息 id（供定位入口使用）。
 * 无持久化过期标记 / 消息中无对应块 ⇒ `null`（只展示提示，不提供无法生效的按钮）。
 */
export function findExpiredApprovalMessageId(
  messages: readonly Message[],
  approvalExpiredAt?: number,
): string | null {
  if (!approvalExpiredAt) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].blocks ?? [];
    const hit = blocks.some(
      (b) =>
        (b.type === "tool_call" &&
          b.toolCall?.approvalStatus === INBOX_STATUS_EXPIRED) ||
        (b.type === "inbox" &&
          b.inboxData?.status === INBOX_STATUS_EXPIRED),
    );
    if (hit) return messages[i].id;
  }
  return null;
}

interface ApprovalExpiredNoticeBarProps {
  fluid?: boolean;
  /** 会话上次审批过期时间戳（缺省/0 ⇒ 不渲染） */
  expiredAt?: number;
  /** 过期审批所在消息 id（未在当前消息页时为空 ⇒ 只展示提示不提供定位） */
  messageId?: string | null;
  onLocate?: () => void;
}

function ApprovalExpiredNoticeBar({
  fluid,
  expiredAt,
  messageId,
  onLocate,
}: ApprovalExpiredNoticeBarProps) {
  const { t } = useTranslation();
  if (!expiredAt) return null;

  return (
    <div className="w-full px-3 pb-1">
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div className="flex items-center gap-2 px-4 py-2 rounded-xl border text-xs bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400">
          <span className="text-sm shrink-0 leading-5">⏱</span>
          <span className="flex-1 min-w-0 leading-5">
            {t("chat.approvalExpiredBanner")}
          </span>
          {messageId && onLocate ? (
            <button
              type="button"
              onClick={onLocate}
              className="shrink-0 underline hover:no-underline"
              data-testid="approval-expired-locate"
            >
              {t("chat.approvalExpiredLocate")}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default ApprovalExpiredNoticeBar;
