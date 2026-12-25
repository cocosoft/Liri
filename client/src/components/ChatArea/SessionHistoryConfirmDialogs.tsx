/**
 * 会话历史侧栏确认对话框组（自 SessionHistorySidebar.tsx 拆出，保持 <2000 行门禁）。
 */
import { useTranslation } from "react-i18next";
import ConfirmDialog from "../common/ConfirmDialog";

export interface SessionHistoryConfirmDialogsProps {
  deleteTarget: string | null;
  deleteTargetTitle: string;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  showClearEmptyConfirm: boolean;
  emptyCount: number;
  onConfirmClearEmpty: () => void;
  onCancelClearEmpty: () => void;
  showClearConfirm: boolean;
  onConfirmClearAll: () => void;
  onCancelClearAll: () => void;
  confirmBatchDelete: boolean;
  selectedCount: number;
  onConfirmBatchDelete: () => void;
  onCancelBatchDelete: () => void;
}

export default function SessionHistoryConfirmDialogs({
  deleteTarget,
  deleteTargetTitle,
  onConfirmDelete,
  onCancelDelete,
  showClearEmptyConfirm,
  emptyCount,
  onConfirmClearEmpty,
  onCancelClearEmpty,
  showClearConfirm,
  onConfirmClearAll,
  onCancelClearAll,
  confirmBatchDelete,
  selectedCount,
  onConfirmBatchDelete,
  onCancelBatchDelete,
}: SessionHistoryConfirmDialogsProps) {
  const { t } = useTranslation();
  return (
    <>
        {/* 删除会话确认对话框 */}
        <ConfirmDialog
          open={deleteTarget !== null}
          title={t("chat.deleteSession")}
          message={t("chat.confirmDeleteSession", {
            title: deleteTargetTitle,
          })}
          confirmText={t("common.delete")}
          variant="danger"
          onConfirm={onConfirmDelete}
          onCancel={onCancelDelete}
        />

        {/* #23：清理空会话确认对话框 */}
        <ConfirmDialog
          open={showClearEmptyConfirm}
          title={t("chat.clearEmptySessionsTitle")}
          message={t("chat.clearEmptySessionsConfirm", {
            count: emptyCount,
          })}
          confirmText={t("chat.clearEmptySessionsAction")}
          variant="danger"
          onConfirm={onConfirmClearEmpty}
          onCancel={onCancelClearEmpty}
        />

        {/* 清除全部确认对话框 */}
        <ConfirmDialog
          open={showClearConfirm}
          title={t("chat.clearAllTitle")}
          message={t("chat.clearAllMessage")}
          confirmText={t("chat.clearAll")}
          variant="danger"
          onConfirm={onConfirmClearAll}
          onCancel={onCancelClearAll}
        />

        {/* 2026-12-07（P2-3）：批量删除确认 */}
        <ConfirmDialog
          open={confirmBatchDelete}
          title={t("chat.batchDeleteConfirmTitle")}
          message={t("chat.batchDeleteConfirm", { count: selectedCount })}
          confirmText={t("common.delete")}
          variant="danger"
          onConfirm={onConfirmBatchDelete}
          onCancel={onCancelBatchDelete}
        />

    </>
  );
}
