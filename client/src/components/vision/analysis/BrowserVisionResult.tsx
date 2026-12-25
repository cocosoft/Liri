/**
 * BrowserVisionResult — browser_vision 截图分析结果（analysis + 可选截图路径/耗时）
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
}

export default function BrowserVisionResult({ data }: Props) {
  const { t } = useTranslation();
  const analysis = typeof data.analysis === "string" ? data.analysis : "";
  const prompt = typeof data.prompt === "string" ? data.prompt : "";
  const screenshotPath =
    typeof data.screenshotPath === "string" ? data.screenshotPath : "";
  const durationMs =
    typeof data.durationMs === "number" ? data.durationMs : undefined;

  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.browserVisionAnalysis")}
      </div>
      <div className="text-[11px] text-gray-300 leading-relaxed whitespace-pre-wrap break-words max-h-[200px] overflow-y-auto">
        {analysis}
      </div>
      {prompt && (
        <div className="text-[10px] text-gray-500">
          {t("image.visionPrompt")}: {prompt}
        </div>
      )}
      {screenshotPath && (
        <div className="text-[10px] text-gray-500 break-all">
          {t("image.screenshotPath")}: {screenshotPath}
        </div>
      )}
      {durationMs !== undefined && (
        <div className="text-[10px] text-gray-500">
          {t("image.duration")}: {(durationMs / 1000).toFixed(1)}s
        </div>
      )}
    </div>
  );
}
