/**
 * ComputerScreenshotResult — computer_use(screenshot, analyze=true) 桌面截图分析结果
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
}

export default function ComputerScreenshotResult({ data }: Props) {
  const { t } = useTranslation();
  const analysis = typeof data.analysis === "string" ? data.analysis : "";
  const analyzed =
    typeof data.analyzed === "boolean" ? data.analyzed : undefined;
  const path = typeof data.path === "string" ? data.path : "";
  const format = typeof data.format === "string" ? data.format : "";
  const width = typeof data.width === "number" ? data.width : undefined;
  const height = typeof data.height === "number" ? data.height : undefined;
  const size = typeof data.size === "number" ? data.size : undefined;

  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.desktopScreenshotAnalysis")}
      </div>
      {analyzed === false && (
        <div className="text-[10px] text-amber-500">
          {t("image.desktopAnalysisFailed")}
        </div>
      )}
      {analysis && (
        <div className="text-[11px] text-gray-300 leading-relaxed whitespace-pre-wrap break-words max-h-[200px] overflow-y-auto">
          {analysis}
        </div>
      )}
      {(width !== undefined || height !== undefined) && (
        <div className="text-[10px] text-gray-500">
          {t("image.dimensions")}: {width ?? "?"} × {height ?? "?"}
          {format ? ` · ${format.toUpperCase()}` : ""}
          {size !== undefined ? ` · ${(size / 1024).toFixed(1)}KB` : ""}
        </div>
      )}
      {path && (
        <div className="text-[10px] text-gray-500 break-all">
          {t("image.screenshotPath")}: {path}
        </div>
      )}
    </div>
  );
}
