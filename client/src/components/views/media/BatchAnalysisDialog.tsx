/**
 * BatchAnalysisDialog — 批量视觉分析配置（图片 action / 视频 mode / 帧数 / prompt）
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BatchAnalysisOptions,
  BatchImageAction,
  BatchVideoMode,
} from "./useBatchAnalysis";

const IMAGE_ACTIONS: BatchImageAction[] = [
  "vision",
  "ocr",
  "full",
  "objects",
  "metadata",
  "colors",
  "content",
];

interface Props {
  open: boolean;
  onClose: () => void;
  onSubmit: (options: BatchAnalysisOptions) => void;
}

export default function BatchAnalysisDialog({
  open,
  onClose,
  onSubmit,
}: Props) {
  const { t } = useTranslation();
  const [imageAction, setImageAction] = useState<BatchImageAction>("vision");
  const [videoMode, setVideoMode] = useState<BatchVideoMode>("summary");
  const [videoMaxFrames, setVideoMaxFrames] = useState(8);
  const [prompt, setPrompt] = useState("");

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("media.batchAnalysis")}
          </h3>
          <button
            onClick={onClose}
            className="text-xs text-gray-400 hover:text-gray-600 bg-transparent border-0 cursor-pointer"
          >
            ✕
          </button>
        </div>
        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
              {t("image.action")}
            </label>
            <select
              value={imageAction}
              onChange={(e) =>
                setImageAction(e.target.value as BatchImageAction)
              }
              className="w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            >
              {IMAGE_ACTIONS.map((action) => (
                <option key={action} value={action}>
                  {t(`image.actionValues.${action}`, {
                    defaultValue: action,
                  })}
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
                {t("media.videoMode")}
              </label>
              <select
                value={videoMode}
                onChange={(e) => setVideoMode(e.target.value as BatchVideoMode)}
                className="w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
              >
                <option value="summary">{t("media.videoModeSummary")}</option>
                <option value="frames">{t("media.videoModeFrames")}</option>
                <option value="auto">{t("media.videoModeAuto")}</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
                {t("media.videoMaxFrames")}
              </label>
              <input
                type="number"
                min={1}
                max={20}
                value={videoMaxFrames}
                onChange={(e) => setVideoMaxFrames(Number(e.target.value) || 1)}
                className="w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
              {t("image.visionPrompt")}
            </label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder={t("media.visionAnalyzePrompt")}
              className="w-full resize-y rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              onClick={onClose}
              className="rounded px-3 py-1 text-xs bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300"
            >
              {t("common.cancel")}
            </button>
            <button
              onClick={() =>
                onSubmit({
                  imageAction,
                  videoMode,
                  videoMaxFrames: Math.max(
                    1,
                    Math.min(20, Math.floor(videoMaxFrames) || 8),
                  ),
                  ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
                })
              }
              className="rounded bg-blue-500 px-3 py-1 text-xs text-white hover:bg-blue-600"
            >
              {t("media.startAnalysis")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
