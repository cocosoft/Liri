/**
 * 媒体生成 / 视觉分析契约（infra 层，2026-12-10，S3 期 1）
 *
 * 从 `app/src/ai/providers/AIProvider.ts` **下沉**：这些是 provider 能力的**纯数据契约**
 * （无运行时依赖，仅用 Buffer 全局），`packages/tool-media` 等消费方不必再 import app/src
 * （R00-001 / package-independence）。app 侧原文件原样再导出 ⇒ 既有导入面不变。
 */

// === 图像生成 ===

/** 图像生成参数 */
export interface ImageGenerationParams {
  prompt: string;
  negativePrompt?: string;
  /** 生图模型名（不指定时由 Provider 决定） */
  model?: string;
  size?: string;
  /** 纵横比，如 "1:1" | "16:9" | "9:16"（优先级高于 size） */
  aspectRatio?: string;
  quality?: 'standard' | 'hd';
  style?: 'vivid' | 'natural';
  n?: number;
  format?: 'png' | 'jpeg' | 'webp';
}

/** 单张图片数据 */
export interface ImageData {
  url: string;
  alt?: string;
  b64_json?: string;
}

/** 图像生成结果 */
export interface ImageGenerationResult {
  success: boolean;
  data: ImageData[];
  model?: string;
  error?: string;
  durationMs: number;
}

// === 视频生成 ===

/** 视频生成参数 */
export interface VideoGenerationParams {
  /** 模型 ID */
  model: string;

  /** 文本提示词 */
  prompt: string;

  /** 图生视频：输入图片 URL */
  imageUrl?: string;

  /** 图生视频：本地图片路径 */
  imagePath?: string;

  /** 反向提示词 */
  negativePrompt?: string;

  /** 视频时长（秒） */
  duration?: number;

  /** 宽高比，如 "16:9"、"9:16"、"1:1" */
  aspectRatio?: string;

  /** 分辨率，如 "720p"、"1080p" */
  resolution?: string;

  /** 随机种子 */
  seed?: number;

  /** 生成数量 */
  n?: number;

  /** 风格 */
  style?: string;
}

/** 视频生成结果 */
export interface VideoGenerationResult {
  success: boolean;

  data: Array<{
    url: string;
    width?: number;
    height?: number;
    duration?: number;
    format?: string;
  }>;

  /** 视频内容 Buffer（Provider 层下载后传入，避免 FileRegistry 单独 fetch 时缺鉴权） */
  videoBuffer?: Buffer;

  error?: string;

  durationMs: number;

  model?: string;

  /** 异步任务 ID */
  taskId?: string;
}

// === 视觉分析 ===

/** 视觉分析参数 */
export interface VisionAnalysisParams {
  imageBuffer: Buffer;
  mimeType: string;
  /** 模型 ID（必传！由 modelRouter 根据任务分工解析，严禁硬编码） */
  model: string;
  prompt?: string;
  maxTokens?: number;
  detail?: 'auto' | 'low' | 'high';
}

/** 视觉分析结果 */
export interface VisionAnalysisResult {
  success: boolean;
  description: string;
  model?: string;
  error?: string;
  durationMs: number;
}

/** Provider 能力声明 */
export interface ProviderCapabilities {
  imageGeneration?: boolean;
  visionAnalysis?: boolean;
  videoGeneration?: boolean;
}
