import { useState } from "react";
import { useTranslation } from "react-i18next";
/**
 * Token/成本信息折叠组件
 * 默认隐藏，点击 📊 图标展开；Cache 信息仅 VITE_SHOW_DEBUG 时显示
 */
export function TokenInfoSection({
  sessionUsage,
  isUser,
  formatCost,
}: {
  sessionUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  isUser: boolean;
  formatCost: (costUsd?: number) => string | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const showDebug = import.meta.env.VITE_SHOW_DEBUG === "true";

  return (
    <div className="mt-1">
      <button
        onClick={() => setExpanded(!expanded)}
        className={`text-xs ${isUser ? "text-blue-200" : "text-gray-400"} hover:opacity-80`}
        aria-expanded={expanded}
        aria-label={t("chat.tokenInfo")}
      >
        📊{" "}
        {expanded ? "" : sessionUsage.totalTokens.toLocaleString() + " tokens"}
      </button>
      {expanded && (
        <div
          className={`mt-1 text-xs space-y-0.5 ${isUser ? "text-blue-200" : "text-gray-400 dark:text-gray-500"}`}
        >
          <div>💬 {sessionUsage.totalTokens.toLocaleString()} tokens</div>
          <div>
            📥 {t("chat.usageInput")}:{" "}
            {sessionUsage.inputTokens.toLocaleString()}
          </div>
          <div>
            📤 {t("chat.usageOutput")}:{" "}
            {sessionUsage.outputTokens.toLocaleString()}
          </div>
          {sessionUsage.estimatedCostUsd != null &&
            sessionUsage.estimatedCostUsd > 0 && (
              <div>💰 {formatCost(sessionUsage.estimatedCostUsd)}</div>
            )}
          {showDebug &&
            sessionUsage.cacheReadTokens != null &&
            sessionUsage.cacheReadTokens > 0 && (
              <div>📖 CR: {sessionUsage.cacheReadTokens.toLocaleString()}</div>
            )}
          {showDebug &&
            sessionUsage.cacheCreationTokens != null &&
            sessionUsage.cacheCreationTokens > 0 && (
              <div>
                ✏️ CW: {sessionUsage.cacheCreationTokens.toLocaleString()}
              </div>
            )}
        </div>
      )}
    </div>
  );
}
