/**
 * VisionResultCard — 前端视觉结果统一入口（R49 前端共享视觉模块）
 *
 * 聊天结果卡、图片工作台、媒体工作台共用；按 toolName / 数据形状分发：
 * - video_analysis（summary + frames）→ VideoAnalysisResult
 * - 其余 image_analysis 分支 → AnalysisResultCard
 */
import AnalysisResultCard from "./analysis/AnalysisResultCard";
import VideoAnalysisResult from "./analysis/VideoAnalysisResult";
import BrowserVisionResult from "./analysis/BrowserVisionResult";
import ComputerScreenshotResult from "./analysis/ComputerScreenshotResult";

interface Props {
  data: Record<string, unknown>;
  toolName?: string;
}

export default function VisionResultCard({ data, toolName }: Props) {
  if (toolName === "browser_vision") {
    return <BrowserVisionResult data={data} />;
  }
  if (toolName === "computer_use") {
    return <ComputerScreenshotResult data={data} />;
  }
  if (
    toolName === "video_analysis" ||
    (data.summary !== undefined && data.frames !== undefined)
  ) {
    return <VideoAnalysisResult data={data} />;
  }
  return <AnalysisResultCard data={data} />;
}
