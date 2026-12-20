/**
 * #30（2026-10-30 遗留收口）：ChatArea 顶部异常会话状态条。
 *
 * 展示：错误/中断（已暂停）状态 + 原因摘要 + 时间 + 重试/继续入口。
 * 判据与文案由 `resolveAbnormalSessionStatusBar`（#23/A6 单一映射）给出，
 * 不暴露内部错误细节（原始 stderr 仍走底部错误面板的折叠详情）。
 */
import { useTranslation } from "react-i18next";
import type { AbnormalSessionStatusBar } from "../../utils/sessionStatus";
import { formatRelativeTime } from "../../utils/format";

interface SessionStatusBarProps {
  info: AbnormalSessionStatusBar;
  updatedAt?: string;
  onRetry: () => void;
  onContinue: () => void;
}

export default function SessionStatusBar({
  info,
  updatedAt,
  onRetry,
  onContinue,
}: SessionStatusBarProps) {
  const { t } = useTranslation();
  const danger = info.tone === "danger";
  const containerClass = danger
    ? "bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800"
    : "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800";
  const titleClass = danger
    ? "text-red-700 dark:text-red-300"
    : "text-amber-700 dark:text-amber-300";
  const summaryClass = danger
    ? "text-red-600 dark:text-red-400"
    : "text-amber-600 dark:text-amber-400";
  const buttonClass = danger
    ? "bg-red-100 dark:bg-red-800/50 text-red-600 dark:text-red-300 hover:bg-red-200 dark:hover:bg-red-700/50"
    : "bg-amber-100 dark:bg-amber-800/50 text-amber-700 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-700/50";

  return (
    <div
      role="status"
      data-testid="session-status-bar"
      className={`mx-4 mt-3 p-3 rounded-xl border flex items-start gap-2 ${containerClass}`}
    >
      <span className="flex-shrink-0" aria-hidden="true">
        {danger ? "⚠️" : "⏸"}
      </span>
      <div className="flex-1 min-w-0">
        <div className={`text-sm font-medium ${titleClass}`}>
          {t(info.titleKey)}
          {updatedAt && (
            <span className="ml-2 text-xs font-normal opacity-70">
              {formatRelativeTime(updatedAt)}
            </span>
          )}
        </div>
        <p className={`text-xs mt-1 ${summaryClass}`}>{t(info.summaryKey)}</p>
        <div className="flex items-center gap-2 mt-2">
          <button
            type="button"
            onClick={onRetry}
            className={`text-xs px-2.5 py-1 rounded transition-colors ${buttonClass}`}
          >
            🔄 {t("common.retry")}
          </button>
          <button
            type="button"
            onClick={onContinue}
            className={`text-xs px-2.5 py-1 rounded transition-colors ${buttonClass}`}
          >
            ▶ {t("chat.continueGenerate")}
          </button>
        </div>
      </div>
    </div>
  );
}
