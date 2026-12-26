/**
 * VisionResultCard — 前端视觉结果统一入口（R49 前端共享视觉模块）
 *
 * 聊天结果卡、图片工作台、媒体工作台共用；按 toolName / 数据形状分发：
 * - video_analysis（summary + frames）→ VideoAnalysisResult
 * - browser_vision → BrowserVisionResult
 * - computer_use → ComputerScreenshotResult
 * - 其余 image_analysis 分支 → AnalysisResultCard
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import AnalysisResultCard from "./analysis/AnalysisResultCard";
import VideoAnalysisResult from "./analysis/VideoAnalysisResult";
import BrowserVisionResult from "./analysis/BrowserVisionResult";
import ComputerScreenshotResult from "./analysis/ComputerScreenshotResult";
import { downloadVisionText, visionResultToText } from "./visionResultText";

interface Props {
  data: Record<string, unknown>;
  toolName?: string;
  onSeekTimestamp?: (seconds: number) => void;
  videoUrl?: string;
}

export default function VisionResultCard({
  data,
  toolName,
  onSeekTimestamp,
  videoUrl,
}: Props) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      const text = visionResultToText(data);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // @ignore-catch — 剪贴板不可用时不阻塞结果展示
    }
  };

  let content;
  if (toolName === "browser_vision") {
    content = <BrowserVisionResult data={data} />;
  } else if (toolName === "computer_use") {
    content = <ComputerScreenshotResult data={data} />;
  } else if (
    toolName === "video_analysis" ||
    (data.summary !== undefined && data.frames !== undefined)
  ) {
    content = (
      <VideoAnalysisResult
        data={data}
        onSeekTimestamp={onSeekTimestamp}
        videoUrl={videoUrl}
      />
    );
  } else {
    content = <AnalysisResultCard data={data} />;
  }

  return (
    <div className="space-y-1">
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() =>
            downloadVisionText("vision-result.txt", visionResultToText(data))
          }
          className="text-[10px] text-gray-400 hover:text-gray-200 bg-transparent border-0 cursor-pointer underline-offset-2 hover:underline"
        >
          {t("image.downloadResult")}
        </button>
        <button
          type="button"
          onClick={handleCopy}
          className="text-[10px] text-gray-400 hover:text-gray-200 bg-transparent border-0 cursor-pointer underline-offset-2 hover:underline"
        >
          {copied ? t("image.copied") : t("image.copyResult")}
        </button>
      </div>
      {content}
    </div>
  );
}
