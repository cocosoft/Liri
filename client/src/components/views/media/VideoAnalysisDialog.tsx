/**
 * VideoAnalysisDialog — 视频分析参数配置（模式 / 最大帧数 / 自定义提示词）
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { loadStoredJson, saveStoredJson } from "./mediaOptionStorage";

const VIDEO_OPTIONS_KEY = "liri.vision.videoAnalysis.options.v1";

interface StoredVideoOptions {
  mode?: VideoAnalysisOptions["mode"];
  maxFrames?: number;
  prompt?: string;
}

export interface VideoAnalysisOptions {
  mode: "auto" | "summary" | "frames";
  maxFrames: number;
  prompt?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSubmit: (options: VideoAnalysisOptions) => void;
}

export default function VideoAnalysisDialog({
  open,
  onClose,
  onSubmit,
}: Props) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<VideoAnalysisOptions["mode"]>(() => {
    const stored = loadStoredJson<StoredVideoOptions>(VIDEO_OPTIONS_KEY);
    return stored?.mode === "summary" ||
      stored?.mode === "frames" ||
      stored?.mode === "auto"
      ? stored.mode
      : "summary";
  });
  const [maxFrames, setMaxFrames] = useState(() => {
    const stored = loadStoredJson<StoredVideoOptions>(VIDEO_OPTIONS_KEY);
    return typeof stored?.maxFrames === "number" &&
      Number.isFinite(stored.maxFrames)
      ? Math.max(1, Math.min(20, Math.floor(stored.maxFrames)))
      : 8;
  });
  const [prompt, setPrompt] = useState(() => {
    const stored = loadStoredJson<StoredVideoOptions>(VIDEO_OPTIONS_KEY);
    return typeof stored?.prompt === "string" ? stored.prompt : "";
  });

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("media.videoAnalysisConfig")}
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
              {t("media.videoMode")}
            </label>
            <select
              value={mode}
              onChange={(e) =>
                setMode(e.target.value as VideoAnalysisOptions["mode"])
              }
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
              value={maxFrames}
              onChange={(e) => setMaxFrames(Number(e.target.value) || 1)}
              className="w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
              {t("media.videoPrompt")}
            </label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder={t("media.videoPromptPlaceholder")}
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
              onClick={() => {
                const options: VideoAnalysisOptions = {
                  mode,
                  maxFrames: Math.max(1, Math.min(20, maxFrames)),
                  ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
                };
                saveStoredJson(VIDEO_OPTIONS_KEY, options);
                onSubmit(options);
              }}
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
