/**
 * 会话详情弹窗（自 SessionHistorySidebar.tsx 拆出，保持 <2000 行门禁）。
 */
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useModelStore } from "../../stores/modelStore";
import SessionTitle from "./SessionTitle";
import SessionOrganizationPanel from "./SessionOrganizationPanel";
import { sourceLabelOf } from "./sessionHistorySidebarModel";
import { LogDialog } from "../common/LogDialog";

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
  const models = useModelStore((s) => s.models);
  // #2718：会话 modelId 持久化的是 model_registry.id（UUID），展示时解析为可读 modelId/名称
  const resolvedModelLabel = useMemo(() => {
    if (!session.modelId) return "";
    const hit = models.find(
      (m) => m.id === session.modelId || m.modelId === session.modelId
    );
    return hit?.modelId || hit?.name || session.modelId;
  }, [models, session.modelId]);

  return (
    <LogDialog
      open
      onClose={onClose}
      title={t("chat.sessionDetail")}
      titleText={t("chat.sessionDetail")}
      maxWidthClass="max-w-md"
      footer={
        <button
          onClick={onClose}
          className="w-full px-3 py-1.5 text-xs font-medium text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded transition-colors"
        >
          {t("common.close")}
        </button>
      }
    >
      <div className="p-4">
        {session.title && (
          <SessionTitle
            text={session.title}
            fallback=""
            as="div"
            truncate={false}
            className="mb-3 text-sm font-medium text-gray-800 dark:text-gray-200"
          />
        )}
        <div className="space-y-2 text-xs text-gray-600 dark:text-gray-400">
          <div className="flex justify-between">
            <span>{t("chat.sessionId")}</span>
            <span
              className="font-mono text-gray-800 dark:text-gray-200 max-w-[180px] truncate"
              title={session.id}
            >
              {session.id}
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
                {session.tokenUsage.totalInput + session.tokenUsage.totalOutput}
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
              <span
                className="text-gray-800 dark:text-gray-200 max-w-[180px] truncate"
                title={resolvedModelLabel}
              >
                {resolvedModelLabel}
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
      </div>
    </LogDialog>
  );
}
