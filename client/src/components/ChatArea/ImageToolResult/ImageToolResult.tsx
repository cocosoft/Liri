/**
 * ImageToolResult
 * 图片工具结果状态路由 — 四态分发（loading / failed / empty / success）
 */
import { useTranslation } from "react-i18next";
import type { ToolCall } from "../../../types";
import { parseToolResultObject } from "../../../stores/chat/chat-message.slice";
import ImageGenerateResult from "./ImageGenerateResult";
import SvgPreviewResult from "./SvgPreviewResult";
import CanvasResultView from "./CanvasResult";
import ImageEditResultView from "./ImageEditResult";
import ImageDisplayResult from "./ImageDisplayResult";
import VideoDisplayResult from "./VideoDisplayResult";
import AudioPlayResult from "./AudioPlayResult";
import AnalysisResultCard from "../../vision/analysis/AnalysisResultCard";
import VideoAnalysisResult from "../../vision/analysis/VideoAnalysisResult";
import BrowserVisionResult from "../../vision/analysis/BrowserVisionResult";
import ComputerScreenshotResult from "../../vision/analysis/ComputerScreenshotResult";

interface Props {
  toolCall: ToolCall;
}

/** 检查数据是否为空 */
function isEmpty(data: unknown): boolean {
  if (!data) return true;
  if (typeof data === "object") {
    const obj = data as Record<string, unknown>;
    // images 数组为空
    if (Array.isArray(obj.images) && obj.images.length === 0) return true;
    // 空画布
    if (obj.canvasId && obj.elementCount === 0 && !obj.outputPath) return true;
  }
  return false;
}

function LoadingSkeleton() {
  return (
    <div className="animate-pulse space-y-2 p-2">
      <div className="h-4 bg-gray-200 dark:bg-gray-700/30 rounded w-3/4" />
      <div className="h-20 bg-gray-100 dark:bg-gray-700/20 rounded" />
    </div>
  );
}

function ErrorBanner({ error }: { error: string }) {
  return (
    // P1-12（2026-09-27 审计）：原为暗色专用调色板（light 模式下不可读）⇒ 补 light 基础色 + dark: 变体
    <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/40 rounded px-3 py-2 text-red-700 dark:text-red-300 text-xs">
      {typeof error === "string" ? error : JSON.stringify(error)}
    </div>
  );
}

function EmptyResult({ message }: { message: string }) {
  return (
    <div className="text-gray-500 text-xs italic px-2 py-1">{message}</div>
  );
}

/** 原始结果降级展示（非 JSON 文本 / 未登记工具的同一样式，避免重复字面量） */
function RawResult({ data }: { data: unknown }) {
  return (
    <pre className="m-0 whitespace-pre-wrap break-words text-[10px] leading-relaxed text-gray-800 dark:text-[#a9b1d6] font-mono bg-gray-100 dark:bg-black/15 p-1 rounded max-h-[200px] overflow-y-auto">
      {typeof data === "string" ? data : JSON.stringify(data, null, 2)}
    </pre>
  );
}

export default function ImageToolResult({ toolCall }: Props) {
  const { t } = useTranslation();

  // 1. waiting
  if (!toolCall.result) {
    return <LoadingSkeleton />;
  }

  const resultObj = parseToolResultObject(toolCall.result, toolCall.id);
  // 非 JSON 的旧结果：如实展示原文，不能误报"没有可显示的图片"
  if (!resultObj) return <RawResult data={toolCall.result} />;

  // 2. failed — check for explicit error field
  if (resultObj.error && typeof resultObj.error === "string") {
    return <ErrorBanner error={resultObj.error} />;
  }

  // Handle both direct ({ images, usage }) and wrapped ({ success, data }) structures
  const data = (resultObj.data as Record<string, unknown>) ?? resultObj;

  // 3. empty
  if (!data || isEmpty(data)) {
    return <EmptyResult message={t("image.noImagesGenerated")} />;
  }

  // 4. success → 按工具名分发
  switch (toolCall.name) {
    case "image_generate":
      return <ImageGenerateResult data={data as Record<string, unknown>} />;
    case "image_svg_generate":
      return <SvgPreviewResult data={data as Record<string, unknown>} />;
    case "image_display":
      return <ImageDisplayResult data={data as Record<string, unknown>} />;
    case "video_display":
      return <VideoDisplayResult data={data as Record<string, unknown>} />;
    case "audio_play":
      return <AudioPlayResult data={data as Record<string, unknown>} />;
    case "image_analysis":
      return <AnalysisResultCard data={data as Record<string, unknown>} />;
    case "video_analysis":
      return <VideoAnalysisResult data={data as Record<string, unknown>} />;
    case "browser_vision":
      return <BrowserVisionResult data={data as Record<string, unknown>} />;
    case "computer_use":
      return (
        <ComputerScreenshotResult data={data as Record<string, unknown>} />
      );
    case "canvas":
      return <CanvasResultView data={data as Record<string, unknown>} />;
    case "image":
      return <ImageEditResultView data={data as Record<string, unknown>} />;
    default:
      return <RawResult data={data} />;
  }
}
