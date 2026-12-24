import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { handleClientError } from "../../utils/handleError";
import { useChatStore } from "../../stores/chat";
import { sessionService } from "../../services/sessionService";
import type { Message } from "../../types";

/**
 * 首屏传输层只带尾部过程块；点击后按 offset 向前回补并由 store 持久化，
 * 不修改事件事实源，也不因虚拟列表回收/组件卸载丢失已加载块。
 */
export default function EarlierBlocksControl({
  message,
  isStreaming,
}: {
  message: Message;
  isStreaming?: boolean;
}) {
  const { t } = useTranslation();
  const remainingBlocks = message.blocksOffset ?? 0;
  const [loadingEarlierBlocks, setLoadingEarlierBlocks] = useState(false);
  useEffect(() => {
    setLoadingEarlierBlocks(false);
  }, [message.id, remainingBlocks]);
  const loadEarlierBlocks = async (): Promise<void> => {
    if (remainingBlocks <= 0 || loadingEarlierBlocks) return;
    setLoadingEarlierBlocks(true);
    try {
      const limit = 32;
      const offset = Math.max(0, remainingBlocks - limit);
      const page = await sessionService.loadMessageBlocks(
        message.session_id,
        message.id,
        offset,
        remainingBlocks - offset,
      );
      if (page) {
        useChatStore
          .getState()
          .mergeEarlierMessageBlocks(message.id, page.blocks, page.offset);
      }
    } catch (e) {
      handleClientError(e, {
        module: "components:ChatMessage",
        action: "loadEarlierBlocks",
      });
    } finally {
      setLoadingEarlierBlocks(false);
    }
  };
  if (remainingBlocks <= 0) return null;
  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={() => void loadEarlierBlocks()}
        disabled={loadingEarlierBlocks || isStreaming}
        className="rounded border border-gray-300/70 px-2 py-0.5 text-[11px] text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
      >
        {loadingEarlierBlocks
          ? t("chat.loadingEarlierBlocks", "正在加载更早过程…")
          : t("chat.loadEarlierBlocks", {
              remaining: remainingBlocks,
              defaultValue: `加载更早过程（剩余 ${remainingBlocks} 块）`,
            })}
      </button>
    </div>
  );
}
