/**
 * 项目页「启动编排」描述弹窗（P0-2）。
 *
 * 描述必填；失败时保留内容与错误，便于重试（方案 §5.4 / §5.6）。
 */
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface Props {
  open: boolean;
  value: string;
  onChange: (value: string) => void;
  submitting: boolean;
  error: string | null;
  /** 独立编排会话模式（新建专用会话，不影响当前对话） */
  dedicated: boolean;
  onDedicatedChange: (value: boolean) => void;
  /** 当前会话正在生成时禁止切换（避免打断） */
  dedicatedDisabled: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function ProjectPdcaStartDialog({
  open,
  value,
  onChange,
  submitting,
  error,
  dedicated,
  onDedicatedChange,
  dedicatedDisabled,
  onClose,
  onConfirm,
}: Props) {
  const { t } = useTranslation();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("projects.pdcaStartTitle")}</DialogTitle>
          <DialogDescription>
            {t("projects.pdcaStartDescription")}
          </DialogDescription>
        </DialogHeader>

        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={5}
          autoFocus
          placeholder={t("projects.pdcaStartPlaceholder")}
          className="w-full resize-none rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
        />

        <label className="flex items-start gap-2 rounded-md border border-gray-200 px-3 py-2 text-xs dark:border-gray-700">
          <input
            type="checkbox"
            checked={dedicated}
            onChange={(e) => onDedicatedChange(e.target.checked)}
            disabled={submitting || dedicatedDisabled}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-blue-600 disabled:cursor-not-allowed"
          />
          <span className="min-w-0">
            <span className="block font-medium text-gray-700 dark:text-gray-200">
              {t("projects.pdcaDedicated")}
            </span>
            <span className="mt-0.5 block text-gray-500 dark:text-gray-400">
              {t("projects.pdcaDedicatedHint")}
            </span>
          </span>
        </label>

        {error && (
          <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {t("projects.pdcaStartCancel")}
          </Button>
          <Button
            onClick={onConfirm}
            disabled={submitting || value.trim().length === 0}
          >
            {submitting
              ? t("projects.pdcaStarting")
              : t("projects.pdcaStartConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
