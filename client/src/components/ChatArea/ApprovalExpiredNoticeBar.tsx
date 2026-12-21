/**
 * ApprovalExpiredNoticeBar — 「上一次审批已过期（未执行）」定位提示条（2026-12-21）
 *
 * 数据来自会话持久化标记 `metadata.approvalExpiredAt`（服务端展平为 `session.approvalExpiredAt`；
 * 用户重新发言后由后端清除）。用户点「定位到该消息」时复用 `chatInspectorStore.highlightedRoundId`
 * 的滚动+高亮机制（ChatMessageList 内同一实现，兼容虚拟列表离屏消息）。
 */
import { useTranslation } from "react-i18next";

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
