/**
 * ImageAnalysisDialog — 媒体工作台图片分析配置（action / 可选 prompt）
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";

export type MediaImageAnalysisAction =
  | "vision"
  | "ocr"
  | "full"
  | "objects"
  | "metadata"
  | "colors"
  | "content"
  | "segment"
  | "depth";

export interface ImageAnalysisOptions {
  action: MediaImageAnalysisAction;
  prompt?: string;
}

const ACTIONS: MediaImageAnalysisAction[] = [
  "vision",
  "ocr",
  "full",
  "objects",
  "metadata",
  "colors",
  "content",
  "segment",
  "depth",
];

interface Props {
  open: boolean;
  onClose: () => void;
  onSubmit: (options: ImageAnalysisOptions) => void;
}

export default function ImageAnalysisDialog({
  open,
  onClose,
  onSubmit,
}: Props) {
  const { t } = useTranslation();
  const [action, setAction] = useState<MediaImageAnalysisAction>("vision");
  const [prompt, setPrompt] = useState("");

  if (!open) return null;
  const supportsPrompt = action === "vision" || action === "full";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("image.imageAnalysis")}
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
              value={action}
              onChange={(e) =>
                setAction(e.target.value as MediaImageAnalysisAction)
              }
              className="w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            >
              {ACTIONS.map((item) => (
                <option key={item} value={item}>
                  {t(`image.actionValues.${item}`, { defaultValue: item })}
                </option>
              ))}
            </select>
          </div>
          {supportsPrompt && (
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
          )}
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
                  action,
                  ...(supportsPrompt && prompt.trim()
                    ? { prompt: prompt.trim() }
                    : {}),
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
