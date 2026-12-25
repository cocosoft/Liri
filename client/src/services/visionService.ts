/**
 * VisionService — 前端视觉能力共享服务（2026-12-25）
 *
 * 视觉是 Liri 的基础能力域（R49）：前端统一经本模块调用
 * `image_analysis` / `video_analysis`，供聊天结果卡、图片工作台、媒体工作台复用。
 * 不新增一级“视觉”页面；本模块是代码层共享出口，不是产品入口。
 */

import { toolService } from "./toolService";
import i18n from "../i18n";

export type ImageAnalysisAction =
  | "metadata"
  | "colors"
  | "content"
  | "compare"
  | "full"
  | "vision"
  | "ocr"
  | "objects"
  | "similarity"
  | "segment"
  | "depth"
  | "pdf"
  | "diagnostics";

export interface VisionImageMetadata {
  filePath: string;
  fileSize: number;
  format: string;
  width?: number;
  height?: number;
  aspectRatio?: number;
  bytesPerPixel?: number;
  mimeType?: string;
}

export interface VisionDominantColor {
  hex: string;
  rgb: [number, number, number];
  percentage: number;
}

export interface VisionColorAnalysis {
  dominantColors: VisionDominantColor[];
  palette: string;
  isWarm?: boolean;
  isCool?: boolean;
  brightness: number;
  colorfulness: number;
}

export interface VisionContentAnalysis {
  sizeCategory: string;
  isSquare: boolean;
  isLandscape: boolean;
  isPortrait: boolean;
  contentDensity: string;
  sharpness: number;
}

export interface VisionCompareAnalysis {
  sameDimensions: boolean;
  dimensionDiff?: string;
  sizeRatio?: number;
  aspectRatioDiff?: number;
  sameFormat: boolean;
}

export interface VisionOcrBlock {
  text: string;
  confidence: number;
  bbox: number[][];
}

export interface VisionOcrResult {
  text: string;
  confidence: number;
  blocks: VisionOcrBlock[];
  language: string;
}

export interface VisionDetectedObject {
  label: string;
  confidence: number;
  bbox: { x: number; y: number; width: number; height: number };
}

export interface VisionObjectDetectionResult {
  objects: VisionDetectedObject[];
  count: number;
  model?: string;
}

export interface VisionSimilarityResult {
  similarity: number;
  label?: string;
  mode: string;
  allScores?: Record<string, number>;
  text?: string;
}

export interface VisionPdfPageResult {
  page: number;
  metadata?: VisionImageMetadata;
  colors?: VisionColorAnalysis;
  content?: VisionContentAnalysis;
  description?: string;
}

export interface VisionPdfFailedPage {
  page: number;
  error: string;
}

export interface VisionDiagnostics {
  engines: {
    sharp: boolean;
    ffmpeg: boolean;
    ffprobe: boolean;
  };
  worker: {
    reachable: boolean;
    pythonVersion?: string;
    models?: Record<string, { installed: boolean; installHint?: string }>;
    ffmpeg?: boolean;
    ffprobe?: boolean;
    samCheckpoint?: string | null;
    error?: string;
  };
  cloudVision: {
    configured: boolean;
    visionModel?: string;
    ocrModel?: string;
    error?: string;
  };
}

export interface ImageAnalysisResult {
  action?: string;
  metadata?: VisionImageMetadata;
  colors?: VisionColorAnalysis;
  content?: VisionContentAnalysis;
  comparison?: VisionCompareAnalysis;
  description?: string;
  durationMs?: number;
  // L2 results
  text?: string;
  confidence?: number;
  blocks?: VisionOcrBlock[];
  language?: string;
  objects?: VisionDetectedObject[];
  count?: number;
  model?: string;
  similarity?: number;
  label?: string;
  mode?: string;
  allScores?: Record<string, number>;
  // segment / depth / diagnostics
  masks?: string[];
  scores?: number[];
  depth_image?: string;
  min_depth?: number;
  max_depth?: number;
  pdfPages?: VisionPdfPageResult[];
  pdfFailedPages?: VisionPdfFailedPage[];
  diagnostics?: VisionDiagnostics;
  l2Unavailable?: boolean;
  imageA?: VisionImageMetadata;
  imageB?: VisionImageMetadata;
}

export interface VideoAnalysisFrame {
  index: number;
  timestamp: number;
  analysis: string;
}

export interface VideoAnalysisResult {
  summary: string;
  frameCount: number;
  frames: VideoAnalysisFrame[];
  durationMs: number;
}

interface ToolEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: string | null;
}

/** 调用 image_analysis（diagnostics 不需要 inputPath；其余 action 缺少路径交给后端明确报错） */
export async function analyzeImage(
  action: ImageAnalysisAction | string,
  inputPath?: string,
  options?: Record<string, unknown>,
): Promise<ImageAnalysisResult> {
  const args: Record<string, unknown> = { ...options, action };
  if (action === "diagnostics") {
    delete args.inputPath;
  } else if (inputPath) {
    args.inputPath = inputPath;
  }
  const raw = (await toolService.execute(
    "image_analysis",
    args,
  )) as ToolEnvelope<ImageAnalysisResult>;
  if (!raw?.success || !raw?.data) {
    throw new Error(raw?.error || i18n.t("image.analyzeFailed"));
  }
  return raw.data;
}

/** 调用 video_analysis（逐帧视觉分析；摘要/逐帧模式由后端决定） */
export async function analyzeVideo(
  videoPath: string,
  options?: {
    mode?: "summary" | "frames" | "auto";
    maxFrames?: number;
    prompt?: string;
  },
): Promise<VideoAnalysisResult> {
  const raw = (await toolService.execute("video_analysis", {
    videoPath,
    ...options,
  })) as ToolEnvelope<VideoAnalysisResult>;
  if (!raw?.success || !raw?.data) {
    throw new Error(raw?.error || i18n.t("image.videoAnalysisFailed"));
  }
  return raw.data;
}

/** 视觉能力诊断（本地引擎 / Python worker 模型 / 云端视觉配置） */
export async function getVisionDiagnostics(): Promise<VisionDiagnostics> {
  const raw = (await toolService.execute("image_analysis", {
    action: "diagnostics",
  })) as ToolEnvelope<{ diagnostics?: VisionDiagnostics }>;
  if (!raw?.success || !raw?.data?.diagnostics) {
    throw new Error(raw?.error || i18n.t("image.analyzeFailed"));
  }
  return raw.data.diagnostics;
}
