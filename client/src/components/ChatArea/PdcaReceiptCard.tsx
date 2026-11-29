import { useTranslation } from "react-i18next";
import type { Message } from "../../types";

/**
 * PDCA 终态回执卡片（2026-11-29，demand B3 的「前端独立渲染」）。
 *
 * 数据来源：后端把终态回执作为 **assistant 消息**落库，并带
 * `metadata.pdcaReceipt === true`（`chat/manager/facadeWiring.ts` 的 `setPdcaReceiptSink`），
 * 同一条消息在导出/历史里仍是纯文本，前端按标记**独立展示**。
 *
 * 纪律（与方案 B3 一致）：**存在即展示，缺失不造占位** ——
 * 没有该标记的消息永远走普通 `ChatMessage` 渲染，不在此处推断/补文案。
 * 判定函数在 `utils/pdcaReceipt.ts`（组件文件只导出组件，满足 react-refresh 规则）。
 */
interface PdcaReceiptCardProps {
  message: Message;
}

export default function PdcaReceiptCard({ message }: PdcaReceiptCardProps) {
  const { t } = useTranslation();
  const taskId =
    typeof message.metadata?.taskId === "string"
      ? message.metadata.taskId
      : undefined;

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-indigo-200 bg-indigo-50/60 dark:border-indigo-800 dark:bg-indigo-900/20">
      <div className="flex items-center gap-2 border-b border-indigo-100 px-3 py-2 dark:border-indigo-800">
        <span className="text-sm font-semibold text-indigo-900 dark:text-indigo-100">
          {t("chat.pdcaReceiptTitle")}
        </span>
        {taskId && (
          <code className="ml-auto truncate text-[10px] text-indigo-700/70 dark:text-indigo-300/70">
            {taskId}
          </code>
        )}
      </div>
      <div className="whitespace-pre-wrap px-3 py-2 text-sm text-gray-800 dark:text-gray-100">
        {message.content}
      </div>
    </div>
  );
}
