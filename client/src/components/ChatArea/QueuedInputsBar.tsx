import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { sessionService } from "../../services/sessionService";
import { handleClientError } from "../../utils/handleError";

interface QueuedInput {
  inputId: string;
  text: string;
  source: string;
  status: string;
  createdAt: number;
}

interface QueuedInputsBarProps {
  sessionId?: string;
}

/**
 * 2026-12-25：展示并取消当前会话持久化排队输入（GET input-queue / DELETE steer/{id}）。
 * 仅在存在 queued 输入时渲染，不改变正常输入链路。
 */
export default function QueuedInputsBar({ sessionId }: QueuedInputsBarProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<QueuedInput[]>([]);
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!sessionId) {
      setItems([]);
      return;
    }
    try {
      const result = await sessionService.getInputQueue(sessionId);
      setItems(result.items ?? []);
    } catch (err) {
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "refresh" },
        "warn",
      );
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    if (!sessionId) return;
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [sessionId, refresh]);

  const handleCancel = async (inputId: string) => {
    if (!sessionId) return;
    setCancelingId(inputId);
    try {
      await sessionService.cancelQueuedInput(sessionId, inputId);
      setItems((prev) => prev.filter((item) => item.inputId !== inputId));
    } catch (err) {
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "cancel" },
        "warn",
      );
    } finally {
      setCancelingId(null);
    }
  };

  if (!sessionId || items.length === 0) return null;

  return (
    <div
      data-testid="queued-inputs-bar"
      className="mx-4 mb-2 px-3 py-2 rounded-lg border border-blue-100 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-900/20 text-xs"
    >
      <div className="flex items-center justify-between mb-1 text-blue-700 dark:text-blue-300">
        <span>
          {t("chat.queuedInputsTitle", "待处理输入（{{count}}）", {
            count: items.length,
          })}
        </span>
      </div>
      <div className="space-y-1">
        {items.map((item) => (
          <div key={item.inputId} className="flex items-center gap-2">
            <span className="flex-1 min-w-0 truncate text-gray-700 dark:text-gray-200">
              {item.text}
            </span>
            <button
              type="button"
              disabled={cancelingId === item.inputId}
              onClick={() => void handleCancel(item.inputId)}
              className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700 text-red-600 dark:text-red-300 disabled:opacity-40"
            >
              {t("common.cancel", "取消")}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
