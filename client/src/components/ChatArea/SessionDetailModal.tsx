/**
 * 会话详情弹窗（自 SessionHistorySidebar.tsx 拆出，保持 <2000 行门禁）。
 */
import { useTranslation } from "react-i18next";
import SessionTitle from "./SessionTitle";
import SessionOrganizationPanel from "./SessionOrganizationPanel";
import { sourceLabelOf } from "./sessionHistorySidebarModel";

export interface SessionDetailModalProps {
  session: {
    id: string;
    title?: string;
    messageCount: number;
    roundCount: number;
    tokenUsage?: { totalInput: number; totalOutput: number };
    createdAt: string | number;
    updatedAt: string | number;
    modelId?: string;
    source?: string;
  };
  onClose: () => void;
}

export default function SessionDetailModal({
  session,
  onClose,
}: SessionDetailModalProps) {
  const { t } = useTranslation();
  return (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
          onClick={onClose}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-4 w-[480px] max-w-[92vw] max-h-[85vh] overflow-y-auto"
            data-testid="session-detail-panel"
            onClick={(e) => e.stopPropagation()}
          >
            {/* 方案 C #5：详情弹窗新增可换行完整标题行 */}
            {session.title && (
              <SessionTitle
                text={session.title}
                fallback=""
                as="div"
                truncate={false}
                className="mb-3 text-sm font-medium text-gray-800 dark:text-gray-200"
              />
            )}
            <h3 className="text-sm font-medium text-gray-800 dark:text-gray-200 mb-3">
              {t("chat.sessionDetail")}
            </h3>
            <div className="space-y-2 text-xs text-gray-600 dark:text-gray-400">
              <div className="flex justify-between">
                <span>{t("chat.sessionId")}</span>
                <span
                  className="font-mono text-gray-800 dark:text-gray-200 max-w-[180px] truncate"
                  title={session.id}
                >
                  {session.id.slice(0, 8)}...
                </span>
              </div>
              <div className="flex justify-between">
                <span>{t("chat.messageCount")}</span>
                <span className="text-gray-800 dark:text-gray-200">
                  {session.messageCount}
                </span>
              </div>
              <div className="flex justify-between">
                <span>{t("chat.roundCount")}</span>
                <span className="text-gray-800 dark:text-gray-200">
                  {session.roundCount}
                </span>
              </div>
              {session.tokenUsage && (
                <div className="flex justify-between">
                  <span>{t("chat.tokenUsage")}</span>
                  <span className="text-gray-800 dark:text-gray-200">
                    {session.tokenUsage.totalInput +
                      session.tokenUsage.totalOutput}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{t("chat.createdAt")}</span>
                <span className="text-gray-800 dark:text-gray-200">
                  {new Date(session.createdAt).toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between">
                <span>{t("chat.updatedAt")}</span>
                <span className="text-gray-800 dark:text-gray-200">
                  {new Date(session.updatedAt).toLocaleString()}
                </span>
              </div>
              {session.modelId && (
                <div className="flex justify-between">
                  <span>{t("chat.modelId")}</span>
                  <span className="text-gray-800 dark:text-gray-200">
                    {session.modelId}
                  </span>
                </div>
              )}
              {session.source && (
                <div className="flex justify-between">
                  <span>{t("chat.source")}</span>
                  <span className="text-gray-800 dark:text-gray-200">
                    {sourceLabelOf(session.source, t)}
                  </span>
                </div>
              )}
            </div>
            <SessionOrganizationPanel sessionId={session.id} />
            <button
              onClick={onClose}
              className="mt-3 w-full px-3 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded transition-colors"
            >
              {t("common.close")}
            </button>
          </div>
        </div>
  );
}
