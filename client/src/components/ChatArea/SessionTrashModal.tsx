import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { sessionService } from "../../services/sessionService";
import { useSessionStore } from "../../stores/sessionStore";
import { handleClientError } from "../../utils/handleError";

interface SessionTrashModalProps {
  open: boolean;
  onClose: () => void;
}

interface TrashItem {
  trashId: string;
  sessionId: string;
  deletedAt: number;
  title?: string;
  messageCount?: number;
}

export default function SessionTrashModal({
  open,
  onClose,
}: SessionTrashModalProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<TrashItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await sessionService.listTrashSessions();
      setItems(res.items ?? []);
    } catch (err) {
      const detail =
        err instanceof Error && err.message ? `: ${err.message}` : "";
      setError(`${t("chat.sessionTrashListFailed")}${detail}`);
      handleClientError(
        err,
        { module: "ui:session-trash", action: "list" },
        "warn",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  // #2730：支持 Esc 关闭（捕获阶段阻止背景快捷键误触发）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const handleRestore = async (item: TrashItem) => {
    setBusyId(item.sessionId);
    setError(null);
    try {
      await sessionService.restoreTrashSession(item.sessionId, item.trashId);
      await useSessionStore.getState().loadSessions();
      await load();
    } catch (err) {
      const detail =
        err instanceof Error && err.message ? `: ${err.message}` : "";
      setError(`${t("chat.sessionTrashRestoreFailed")}${detail}`);
      handleClientError(
        err,
        { module: "ui:session-trash", action: "restore" },
        "warn",
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.sessionTrashTitle")}
    >
      <div
        className="w-[480px] max-w-[92vw] max-h-[80vh] overflow-hidden rounded-xl bg-white dark:bg-gray-800 shadow-xl flex flex-col"
        data-testid="session-trash-modal"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-gray-700">
          <div className="text-sm font-medium text-gray-700 dark:text-gray-200">
            {t("chat.sessionTrashTitle")}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            aria-label={t("chat.sessionTrashClose")}
          >
            ×
          </button>
        </div>
        <div className="p-4 overflow-y-auto flex-1">
          {loading && (
            <div className="text-xs text-gray-400">
              {t("chat.sessionTrashLoading")}
            </div>
          )}
          {error && <div className="mb-2 text-xs text-red-500">{error}</div>}
          {!loading && items.length === 0 && !error && (
            <div className="text-xs text-gray-400">
              {t("chat.sessionTrashEmpty")}
            </div>
          )}
          {items.map((item) => (
            <div
              key={item.trashId}
              className="flex items-center justify-between gap-2 py-2 border-b border-gray-100 dark:border-gray-700 last:border-b-0"
            >
              <div className="min-w-0">
                <div className="text-xs text-gray-700 dark:text-gray-200 truncate">
                  {item.title || item.sessionId}
                </div>
                <div className="text-[10px] text-gray-400">
                  {item.sessionId} · {new Date(item.deletedAt).toLocaleString()}
                  {item.messageCount !== undefined
                    ? ` · ${t("chat.sessionTrashMessages", {
                        count: item.messageCount,
                      })}`
                    : ""}
                </div>
              </div>
              <button
                type="button"
                disabled={busyId === item.sessionId}
                onClick={() => void handleRestore(item)}
                className="px-2 py-1 text-[11px] rounded bg-blue-500 text-white disabled:opacity-40"
                data-testid={`session-trash-restore-${item.sessionId}`}
              >
                {t("chat.sessionTrashRestore")}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
