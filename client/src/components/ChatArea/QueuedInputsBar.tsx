import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { sessionService } from "../../services/sessionService";
import { sseService } from "../../services/sseService";
import { handleClientError } from "../../utils/handleError";
import { toastError } from "../../stores/toastStore";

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
 * 2026-12-26（Phase 9 前后端连通性）：展示/编辑/重排/提前开始/取消持久化排队输入。
 * 对接 GET input-queue、PATCH input-queue/{id}、POST input-queue/reorder、
 * POST input-queue/{id}/start、DELETE steer/{id}。
 */
export default function QueuedInputsBar({ sessionId }: QueuedInputsBarProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<QueuedInput[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [reordering, setReordering] = useState(false);
  const refreshSeqRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  /** 轮询失败已提示/已上报：同一故障周期内不重复 toast，恢复成功后重置 */
  const refreshErrorReportedRef = useRef(false);
  const isObsoleteError = (err: unknown): boolean => {
    if (!(err instanceof Error)) return false;
    if (err.name === "AbortError") return true;
    const status = (err as { status?: number }).status;
    if (status === 404 || status === 410) return true;
    return /abort|aborted|not found|不存在|已删除/i.test(err.message);
  };

  const refresh = useCallback(async () => {
    const targetSessionId = sessionId;
    const seq = ++refreshSeqRef.current;
    if (!targetSessionId) {
      setItems([]);
      refreshErrorReportedRef.current = false;
      return;
    }
    try {
      const result = await sessionService.getInputQueue(targetSessionId);
      if (
        seq !== refreshSeqRef.current ||
        sessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      setItems(result.items ?? []);
      refreshErrorReportedRef.current = false;
    } catch (err) {
      // #2746：会话切换/删除后的旧 refresh 结果直接丢弃，不 toast/不上报。
      if (
        seq !== refreshSeqRef.current ||
        sessionIdRef.current !== targetSessionId ||
        isObsoleteError(err)
      ) {
        return;
      }
      if (refreshErrorReportedRef.current) return;
      refreshErrorReportedRef.current = true;
      toastError(err instanceof Error ? err : new Error(String(err)));
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "refresh" },
        "warn",
      );
    }
  }, [sessionId]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    refreshSeqRef.current += 1;
    refreshErrorReportedRef.current = false;
    return () => {
      refreshSeqRef.current += 1;
    };
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    if (!sessionId) return;
    // issue #1983：队列写入广播 SSE 后立即刷新，5s 轮询仅作兜底
    const onQueueUpdated = (data: unknown): void => {
      const sid = (data as { sessionId?: string } | undefined)?.sessionId;
      if (!sid || sid === sessionId) void refresh();
    };
    sseService.on("session:input_queue_updated", onQueueUpdated);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refresh();
    }, 5000);
    return () => {
      sseService.off("session:input_queue_updated", onQueueUpdated);
      window.clearInterval(timer);
    };
  }, [sessionId, refresh]);

  const handleCancel = async (inputId: string) => {
    if (!sessionId) return;
    setBusyId(inputId);
    try {
      await sessionService.cancelQueuedInput(sessionId, inputId);
      setItems((prev) => prev.filter((item) => item.inputId !== inputId));
    } catch (err) {
      toastError(err instanceof Error ? err : new Error(String(err)));
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "cancel" },
        "warn",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleStart = async (inputId: string) => {
    if (!sessionId) return;
    setBusyId(inputId);
    try {
      await sessionService.startInputQueueItem(sessionId, inputId);
      await refresh();
    } catch (err) {
      toastError(err instanceof Error ? err : new Error(String(err)));
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "start" },
        "warn",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleBeginEdit = (item: QueuedInput) => {
    setEditingId(item.inputId);
    setEditText(item.text);
  };

  const handleSaveEdit = async (inputId: string) => {
    if (!sessionId) return;
    const nextText = editText.trim();
    if (!nextText) return;
    setBusyId(inputId);
    try {
      await sessionService.updateInputQueueItem(sessionId, inputId, nextText);
      setItems((prev) =>
        prev.map((item) =>
          item.inputId === inputId ? { ...item, text: nextText } : item,
        ),
      );
      setEditingId(null);
      setEditText("");
    } catch (err) {
      toastError(err instanceof Error ? err : new Error(String(err)));
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "update" },
        "warn",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!sessionId || reordering) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    const next = [...items];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    setItems(next);
    setReordering(true);
    try {
      await sessionService.reorderInputQueue(
        sessionId,
        next.map((item) => item.inputId),
      );
    } catch (err) {
      toastError(err instanceof Error ? err : new Error(String(err)));
      handleClientError(
        err,
        { module: "ui:queued-inputs", action: "reorder" },
        "warn",
      );
      await refresh();
    } finally {
      setReordering(false);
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
        {items.map((item, index) => {
          const busy = busyId === item.inputId;
          const editing = editingId === item.inputId;
          return (
            <div
              key={item.inputId}
              className="flex items-center gap-2"
              data-testid={`queued-input-${item.inputId}`}
            >
              {editing ? (
                <>
                  <input
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    aria-label={t("chat.queuedInputEdit", "编辑排队输入")}
                    className="flex-1 min-w-0 px-2 py-0.5 rounded border border-blue-200 dark:border-blue-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleSaveEdit(item.inputId);
                      if (e.key === "Escape") {
                        setEditingId(null);
                        setEditText("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    disabled={busy || !editText.trim()}
                    onClick={() => void handleSaveEdit(item.inputId)}
                    className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700 text-blue-600 dark:text-blue-300 disabled:opacity-40"
                  >
                    {t("common.save", "保存")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setEditingId(null);
                      setEditText("");
                    }}
                    className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700"
                  >
                    {t("common.cancel", "取消")}
                  </button>
                </>
              ) : (
                <>
                  <span className="flex-1 min-w-0 truncate text-gray-700 dark:text-gray-200">
                    {item.text}
                  </span>
                  <button
                    type="button"
                    disabled={index === 0 || reordering}
                    onClick={() => void handleMove(index, -1)}
                    aria-label={t("chat.queuedInputMoveUp", "上移")}
                    className="flex-shrink-0 px-1.5 py-0.5 rounded bg-white/70 dark:bg-gray-700 disabled:opacity-30"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    disabled={index === items.length - 1 || reordering}
                    onClick={() => void handleMove(index, 1)}
                    aria-label={t("chat.queuedInputMoveDown", "下移")}
                    className="flex-shrink-0 px-1.5 py-0.5 rounded bg-white/70 dark:bg-gray-700 disabled:opacity-30"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleBeginEdit(item)}
                    className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700 disabled:opacity-40"
                  >
                    {t("common.edit", "编辑")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStart(item.inputId)}
                    className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700 text-blue-600 dark:text-blue-300 disabled:opacity-40"
                  >
                    {t("chat.queuedInputStartNow", "提前开始")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCancel(item.inputId)}
                    className="flex-shrink-0 px-2 py-0.5 rounded bg-white/70 dark:bg-gray-700 text-red-600 dark:text-red-300 disabled:opacity-40"
                  >
                    {t("common.cancel", "取消")}
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
