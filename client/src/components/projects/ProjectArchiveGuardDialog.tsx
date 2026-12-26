/**
 * Phase 4.2：归档前活跃工作确认对话框。
 * 告警后提供「停止并归档」/取消；停止动作由调用方执行。
 */
import { useTranslation } from "react-i18next";

export function ProjectArchiveGuardDialog({
  open,
  projectName,
  activeSessionCount,
  activeTaskCount = 0,
  activeOtherCount = 0,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  projectName: string;
  activeSessionCount: number;
  activeTaskCount?: number;
  activeOtherCount?: number;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-sm rounded-xl bg-white p-4 shadow-xl dark:bg-gray-900">
        <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">
          {t("projects.archiveGuardTitle")}
        </h3>
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
          {t("projects.archiveGuardDesc")}
        </p>
        <p className="mt-2 flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
          <span className="font-medium">{projectName}</span>
          <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
            {activeSessionCount}
          </span>
        </p>
        {activeTaskCount > 0 && (
          <p className="mt-1 flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
            <span>{t("projects.archiveGuardTasks")}</span>
            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
              {activeTaskCount}
            </span>
          </p>
        )}
        {activeOtherCount > 0 && (
          <p className="mt-1 flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
            <span>{t("projects.archiveGuardOther")}</span>
            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
              {activeOtherCount}
            </span>
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-md border border-gray-200 px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {t("projects.cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {t("projects.stopAndArchive")}
          </button>
        </div>
      </div>
    </div>
  );
}
