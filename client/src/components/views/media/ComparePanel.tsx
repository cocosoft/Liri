/**
 * ComparePanel — 媒体工作台图片对比模式面板（含 AI 对比/相似度入口）
 */
import { useTranslation } from "react-i18next";
import type { GalleryItem } from "../../../stores/mediaStore";
import CompareImage from "./CompareImage";
import VisionResultCard from "../../vision/VisionResultCard";

interface Props {
  compareIds: [string, string] | null;
  galleryItems: GalleryItem[];
  isDark: boolean;
  analyzing: "compare" | "similarity" | null;
  analysis: Record<string, unknown> | null;
  onAnalyze: (action: "compare" | "similarity") => void;
  onClose: () => void;
  onClearAnalysis: () => void;
}

export default function ComparePanel({
  compareIds,
  galleryItems,
  isDark,
  analyzing,
  analysis,
  onAnalyze,
  onClose,
  onClearAnalysis,
}: Props) {
  const { t } = useTranslation();
  if (!compareIds || !compareIds[0]) return null;

  return (
    <div className="p-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-300">
          {t("media.compareTitle")}
          {compareIds[1] && t("media.compareSideBySide")}
          {!compareIds[1] && t("media.compareSelectSecond")}
        </h3>
        <div className="flex items-center gap-2">
          {compareIds[1] && (
            <>
              <button
                onClick={() => onAnalyze("compare")}
                disabled={analyzing !== null}
                className="rounded px-2 py-1 text-xs text-blue-500 hover:bg-blue-50 disabled:opacity-40 dark:hover:bg-blue-900/20"
              >
                {analyzing === "compare"
                  ? t("media.compareAnalyzing")
                  : t("media.aiCompare")}
              </button>
              <button
                onClick={() => onAnalyze("similarity")}
                disabled={analyzing !== null}
                className="rounded px-2 py-1 text-xs text-blue-500 hover:bg-blue-50 disabled:opacity-40 dark:hover:bg-blue-900/20"
              >
                {analyzing === "similarity"
                  ? t("media.compareAnalyzing")
                  : t("media.aiSimilarity")}
              </button>
            </>
          )}
          <button
            onClick={onClose}
            className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          >
            {t("media.compareExit")}
          </button>
        </div>
      </div>
      {compareIds[1] ? (
        <div className="grid grid-cols-2 gap-2">
          <CompareImage
            item={galleryItems.find((i) => i.id === compareIds[0])}
            isDark={isDark}
          />
          <CompareImage
            item={galleryItems.find((i) => i.id === compareIds[1])}
            isDark={isDark}
          />
        </div>
      ) : (
        <div className="flex items-center justify-center py-6 text-xs text-gray-400">
          {t("media.comparePickHint")}
        </div>
      )}
      {analysis && (
        <div className="mt-3 rounded-lg border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-300">
              {t("media.compareAnalysis")}
            </h3>
            <button
              onClick={onClearAnalysis}
              className="text-xs text-gray-500 hover:text-gray-300 bg-transparent border-0 cursor-pointer"
            >
              ✕
            </button>
          </div>
          <VisionResultCard data={analysis} toolName="image_analysis" />
        </div>
      )}
    </div>
  );
}
