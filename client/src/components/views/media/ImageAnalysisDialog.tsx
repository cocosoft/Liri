/**
 * ImageAnalysisDialog — 媒体工作台图片分析配置（action / 可选 prompt）
 */
import { useEffect, useState } from "react";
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
  /** SAM 前景点（像素坐标；segment action） */
  points?: Array<[number, number]>;
  pointLabels?: number[];
}

const MAX_SEGMENT_POINTS = 20;

interface SegmentPoint {
  x: number;
  y: number;
  /** 1 前景 / 0 背景 */
  label: number;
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
  /** 当前选中图片 URL（segment 交互选点预览） */
  imageUrl?: string;
}

export default function ImageAnalysisDialog({
  open,
  onClose,
  onSubmit,
  imageUrl,
}: Props) {
  const { t } = useTranslation();
  const [action, setAction] = useState<MediaImageAnalysisAction>("vision");
  const [prompt, setPrompt] = useState("");
  const [points, setPoints] = useState<SegmentPoint[]>([]);
  const [pointMode, setPointMode] = useState<1 | 0>(1);
  const [naturalSize, setNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setPoints([]);
      setPointMode(1);
      setNaturalSize(null);
    }
  }, [open]);

  useEffect(() => {
    setPoints([]);
    setNaturalSize(null);
  }, [imageUrl]);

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
          {action === "segment" && (
            <div>
              <label className="mb-1 block text-[11px] text-gray-500 dark:text-gray-400">
                {t("image.segmentPoints")}
              </label>
              {imageUrl ? (
                <div className="relative w-full">
                  <img
                    src={imageUrl}
                    alt=""
                    onLoad={(e) =>
                      setNaturalSize({
                        width: e.currentTarget.naturalWidth,
                        height: e.currentTarget.naturalHeight,
                      })
                    }
                    onClick={(e) => {
                      if (!naturalSize) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      const x = Math.round(
                        (e.clientX - rect.left) *
                          (naturalSize.width / rect.width),
                      );
                      const y = Math.round(
                        (e.clientY - rect.top) *
                          (naturalSize.height / rect.height),
                      );
                      if (
                        x < 0 ||
                        y < 0 ||
                        x > naturalSize.width ||
                        y > naturalSize.height
                      ) {
                        return;
                      }
                      setPoints((prev) =>
                        prev.length >= MAX_SEGMENT_POINTS
                          ? prev
                          : [...prev, { x, y, label: pointMode }],
                      );
                    }}
                    className="max-h-48 w-full cursor-crosshair rounded border border-gray-300 object-contain dark:border-gray-600"
                  />
                  {naturalSize &&
                    points.map((point, idx) => (
                      <span
                        key={`${idx}-${point.x}-${point.y}`}
                        className={`pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white ${
                          point.label === 1 ? "bg-blue-500" : "bg-red-500"
                        }`}
                        style={{
                          left: `${(point.x / naturalSize.width) * 100}%`,
                          top: `${(point.y / naturalSize.height) * 100}%`,
                        }}
                      />
                    ))}
                </div>
              ) : (
                <div className="text-[11px] text-gray-400">
                  {t("media.segmentNoImage")}
                </div>
              )}
              <div className="mt-2 flex items-center gap-2 text-[10px]">
                <button
                  type="button"
                  onClick={() => setPointMode(1)}
                  className={`rounded px-2 py-0.5 border cursor-pointer ${
                    pointMode === 1
                      ? "border-blue-500 bg-blue-500/15 text-blue-500"
                      : "border-gray-300 text-gray-500 dark:border-gray-600"
                  }`}
                >
                  {t("media.segmentForeground")}
                </button>
                <button
                  type="button"
                  onClick={() => setPointMode(0)}
                  className={`rounded px-2 py-0.5 border cursor-pointer ${
                    pointMode === 0
                      ? "border-red-500 bg-red-500/15 text-red-500"
                      : "border-gray-300 text-gray-500 dark:border-gray-600"
                  }`}
                >
                  {t("media.segmentBackground")}
                </button>
              </div>
              <div className="mt-1 flex items-center justify-between text-[10px] text-gray-400">
                <span>
                  {t("media.segmentPointHint", {
                    count: points.length,
                    max: MAX_SEGMENT_POINTS,
                  })}
                </span>
                {points.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPoints([])}
                    className="text-blue-500 underline bg-transparent border-0 cursor-pointer"
                  >
                    {t("media.segmentClearPoints")}
                  </button>
                )}
              </div>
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
                  ...(action === "segment" && points.length > 0
                    ? {
                        points: points.map(
                          (point) => [point.x, point.y] as [number, number],
                        ),
                        pointLabels: points.map((point) => point.label),
                      }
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
