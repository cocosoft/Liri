/**
 * InspectorStatusStrip — 面板常驻状态条（2026-12-07 Inspector IA）
 *
 * 切换 Tab 后上下文用量/费用不再消失：模型名 + 用量百分比 + 迷你进度条 + 费用。
 * 点击回到「概览」Tab；与概览共用 `useContextSummary`，不重复计算。
 */
import React from "react";
import { useTranslation } from "react-i18next";
import { useModelSwitchStore } from "../../stores/modelSwitchStore";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";
import { useContextSummary } from "./useContextSummary";

function InspectorStatusStripImpl() {
  const { t } = useTranslation();
  const setActiveTab = useChatInspectorStore((s) => s.setActiveTab);
  const modelName = useModelSwitchStore((s) => s.currentModelName);
  const summary = useContextSummary();

  const barColor =
    summary.severity === "compact" || summary.percentage > 80
      ? "bg-red-500"
      : summary.percentage > 50
        ? "bg-yellow-500"
        : "bg-blue-500";
  const costText =
    summary.estimatedCost >= 0.01
      ? `$${summary.estimatedCost.toFixed(2)}`
      : `$${summary.estimatedCost.toFixed(4)}`;

  return (
    <button
      type="button"
      onClick={() => setActiveTab("context")}
      title={t("chatInspector.statusStripHint")}
      data-testid="inspector-status-strip"
      className="w-full flex-shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-gray-200 dark:border-gray-700 text-[10px] text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors"
    >
      <span className="truncate max-w-[45%] font-medium text-gray-600 dark:text-gray-300">
        {modelName || "—"}
      </span>
      <span className="ml-auto h-1.5 w-10 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden flex-shrink-0">
        <span
          className={`block h-full transition-all duration-500 ${barColor}`}
          style={{ width: `${summary.percentage}%` }}
        />
      </span>
      <span
        className={`flex-shrink-0 ${
          summary.percentage > 80 ? "text-red-500" : ""
        }`}
      >
        {summary.percentage.toFixed(0)}%
      </span>
      {summary.estimatedCost > 0 && (
        <span className="flex-shrink-0">{costText}</span>
      )}
    </button>
  );
}

const InspectorStatusStrip = React.memo(InspectorStatusStripImpl);
export default InspectorStatusStrip;
