import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * ImageAnalysisTool
 * 图片分析工具 — 三级分析策略
 *
 * L1 — 本地快速分析：尺寸/格式/哈希/EXIF/色彩（纯 JS，毫秒级）
 * L2 — 本地模型分析：OCR/目标检测/图片相似度（StdIO → Python，按需加载模型）
 * L3 — 云端 AI 分析：LLM Vision（Google/OpenAI Provider）
 *
 * L2 在 Python 进程不可用时自动降级到 L1+L3
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error/handleError';
import * as fs from 'fs';
import * as path from 'path';

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
// 2026-11-21（C5 媒体实现统一）：与 `media_image_*` 共用 infra 单例（不再自建实例）
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { imageSanitizationPolicy } from '@openliri/infra/security';
import { analyzeImageColors } from '@openliri/infra/media/image/imageColorAnalysis';
import type { ImageColorAnalysis } from '@openliri/infra/media/image/imageColorAnalysis';
import { analyzeImageFileWithCloudVision } from '@openliri/infra/media/vision/cloudVisionService';
import { KnowledgeBaseWriter } from '@openliri/knowledge';
import { resolveReadablePath } from './MediaPathGuard';
import { imageDownloader } from './ImageDownloader';
import { describeBlockedRemoteImageUrl } from './remoteImageUrl';
import { envFailureKindOf, l2Analyze, type OcrResult } from './mediaL2';
import { getVisionCapabilities } from './visionDiagnostics';

// 兼容既有导入路径（工具/测试仍可从 ImageAnalysisTool 取这些共享符号）
export {
  envFailureKindOf,
  isLocalOcrAvailable,
  l2Analyze,
  L2_DEFAULT_TIMEOUT_MS,
} from './mediaL2';
export type { OcrResult } from './mediaL2';
export { isEmptyVisionDescription } from '@openliri/infra/media/vision/cloudVisionService';

/**
 * 分析操作类型
 */
export type AnalysisAction =
  | 'metadata'
  | 'colors'
  | 'content'
  | 'compare'
  | 'full'
  | 'vision'
  | 'ocr'
  | 'objects'
  | 'similarity'
  | 'segment'
  | 'depth'
  | 'pdf'
  | 'diagnostics';

/**
 * 图片分析输入
 */
export interface ImageAnalysisInput {
  /** 分析操作 */
  action: AnalysisAction;
  /** 目标图片路径 */
  inputPath: string;
  /** 对比图片路径（compare / similarity 操作需要） */
  comparePath?: string;
  /** 色彩采样精度（1-10） */
  samplePrecision?: number;
  /** AI 视觉分析提示词 */
  prompt?: string;
  /** OCR 语言列表（默认 ['ch_sim', 'en']） */
  languages?: string[];
  /** 相似度匹配标签列表 */
  labels?: string[];
  /** PDF 页码（从 1 开始，默认 1；仅 action=pdf 使用） */
  page?: number;
  /** PDF 多页（从 1 开始；最多 10 页；仅 action=pdf 使用，优先于 page） */
  pages?: Array<number | string>;
  /** SAM 前景点提示（像素坐标 [[x,y], ...]；最多 20 个；仅 action=segment 使用） */
  points?: Array<number[] | string>;
  /** SAM 点标签（1 前景 / 0 背景；默认全部前景） */
  pointLabels?: number[];
}

export const MAX_SEGMENT_POINTS = 20;

/**
 * 归一化 SAM 点提示：支持 [[x,y], ...] 或 ["x,y", ...]，过滤非法/负值，
 * 最多 20 个；标签缺省为 1（前景），长度与点对齐。
 */
export function normalizeSegmentPoints(
  rawPoints: unknown,
  rawLabels?: unknown
): { points: number[][]; labels: number[] } {
  if (!Array.isArray(rawPoints)) return { points: [], labels: [] };
  const normalizedLabels = Array.isArray(rawLabels) ? rawLabels : [];
  const points: number[][] = [];
  const labels: number[] = [];
  for (let rawIndex = 0; rawIndex < rawPoints.length; rawIndex += 1) {
    if (points.length >= MAX_SEGMENT_POINTS) break;
    const raw = rawPoints[rawIndex];
    let x = Number.NaN;
    let y = Number.NaN;
    if (
      Array.isArray(raw) &&
      raw.length >= 2 &&
      typeof raw[0] === 'number' &&
      typeof raw[1] === 'number'
    ) {
      x = raw[0];
      y = raw[1];
    } else if (typeof raw === 'string') {
      const match = raw.match(
        /^\s*\[?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\]?\s*$/
      );
      if (match) {
        x = Number(match[1]);
        y = Number(match[2]);
      }
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      continue;
    }
    points.push([x, y]);
    // Issue #1362：按原始 rawPoints 下标取 label，非法点被过滤时其 label 一并丢弃
    labels.push(normalizedLabels[rawIndex] === 0 ? 0 : 1);
  }
  return { points, labels };
}

/** 单次 PDF 分析最多页数 */
export const MAX_PDF_PAGES = 10;

/**
 * 归一化 PDF 分析页码：支持 page / pages、去重排序、最多 10 页；
 * 无有效页码时回退 [1]（保持旧版默认首页行为）。
 */
export function normalizePdfPages(
  params: Pick<ImageAnalysisInput, 'page' | 'pages'>
): number[] {
  const raw = params.pages ?? (params.page !== undefined ? [params.page] : [1]);
  const list = Array.isArray(raw) ? raw : [raw];
  const pages: number[] = [];
  for (const item of list) {
    if (typeof item === 'number') {
      if (Number.isFinite(item) && item >= 1) pages.push(Math.floor(item));
      continue;
    }
    if (typeof item !== 'string') continue;
    for (const part of item.replace(/，/g, ',').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const range = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (start < 1 || end < start) continue;
        // 单次展开上限 100，随后统一去重排序并截断到 MAX_PDF_PAGES
        const limit = Math.min(end, start + 99);
        for (let page = start; page <= limit; page += 1) pages.push(page);
        continue;
      }
      const value = Number(trimmed);
      if (Number.isFinite(value) && value >= 1) pages.push(Math.floor(value));
    }
  }
  const unique = Array.from(new Set(pages))
    .sort((a, b) => a - b)
    .slice(0, MAX_PDF_PAGES);
  return unique.length > 0 ? unique : [1];
}

/**
 * 图片元数据
 */
export interface ImageMetadata {
  filePath: string;
  fileSize: number;
  format: string;
  width?: number;
  height?: number;
  aspectRatio?: number;
  bytesPerPixel?: number;
  mimeType?: string;
}

/**
 * 色彩分析结果（与 infra 单点定义共用，避免重复建模）
 */
export type ColorAnalysis = ImageColorAnalysis;

/**
 * 内容分析结果
 */
export interface ContentAnalysis {
  sizeCategory: 'icon' | 'small' | 'medium' | 'large' | 'wallpaper';
  isSquare: boolean;
  isLandscape: boolean;
  isPortrait: boolean;
  contentDensity: 'sparse' | 'moderate' | 'dense';
  sharpness: number;
}

/**
 * 对比分析结果
 */
export interface CompareAnalysis {
  sameDimensions: boolean;
  dimensionDiff: string;
  sizeRatio: number;
  aspectRatioDiff: number;
  sameFormat: boolean;
}

/**
 * 完整分析结果
 */
export interface FullAnalysis {
  metadata: ImageMetadata;
  colors: ColorAnalysis;
  content: ContentAnalysis;
  /** 带 prompt 时视觉分析结果（失败/未传时不出现） */
  description?: string;
}

/**
 * 目标检测结果
 */
export interface ObjectDetectionResult {
  objects: Array<{
    label: string;
    confidence: number;
    bbox: { x: number; y: number; width: number; height: number };
  }>;
  count: number;
  model: string;
}

/**
 * 相似度分析结果
 */
export interface SimilarityResult {
  similarity: number;
  label?: string;
  text?: string;
  mode: 'image_vs_text' | 'image_vs_image';
  allScores?: Record<string, number>;
}

/**
 * 归一化 L2 相似度载荷（2026-12-25）。
 *
 * - worker 旧版 labels 分支返回 snake_case `all_scores`，而 TS 契约/输出 schema 是 `allScores`
 *   ⇒ 统一映射，避免候选标签得分在工具结果里永久丢失；
 * - worker 旧版 labels 分支漏 `mode` ⇒ 按入参补齐 `image_vs_text` / `image_vs_image`。
 */
export function normalizeSimilarityResult(
  raw: SimilarityResult & { all_scores?: Record<string, number> },
  params: Pick<ImageAnalysisInput, 'labels' | 'comparePath' | 'prompt'>
): SimilarityResult {
  const allScores = raw.allScores ?? raw.all_scores;
  const rawMode = (raw as { mode?: SimilarityResult['mode'] }).mode;
  const mode: SimilarityResult['mode'] =
    rawMode ??
    (params.comparePath && !params.labels && !params.prompt
      ? 'image_vs_image'
      : 'image_vs_text');
  return {
    similarity: raw.similarity,
    mode,
    ...(raw.label !== undefined ? { label: raw.label } : {}),
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(allScores ? { allScores } : {}),
  };
}

const logger = getLogger('tools:imageAnalysis');

/**
 * U-03（2026-10-19）：`image_analysis` 的**模型可见出参结构**（JSON Schema）。
 *
 * `data` 随 `action` 并入不同子结构（metadata / colors / content / compare / vision /
 * ocr / objects / similarity / segment / depth），另含 `l2Unavailable` 降级标记
 * ⇒ 所有字段可选、不设根级 required。
 */
const IMAGE_ANALYSIS_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    metadata: {
      type: 'object',
      description: '图片元数据（metadata/colors/content/full/compare 分支）',
      properties: {
        filePath: { type: 'string', description: '文件路径' },
        fileSize: { type: 'number', description: '文件大小（字节）' },
        format: { type: 'string', description: '图片格式' },
        width: { type: 'number', description: '宽度（像素）' },
        height: { type: 'number', description: '高度（像素）' },
        aspectRatio: { type: 'number', description: '宽高比' },
        bytesPerPixel: { type: 'number', description: '每像素字节数' },
        mimeType: { type: 'string', description: 'MIME 类型' },
      },
      required: ['filePath', 'fileSize', 'format'],
    },
    colors: {
      type: 'object',
      description: '色彩分析（colors/full 分支）',
      properties: {
        dominantColors: {
          type: 'array',
          description: '主色列表（最多 6 个）',
          items: {
            type: 'object',
            properties: {
              hex: { type: 'string', description: '十六进制色值' },
              rgb: {
                type: 'array',
                items: { type: 'number' },
                description: 'RGB 三元组',
              },
              percentage: { type: 'number', description: '占比（0-1）' },
            },
            required: ['hex', 'rgb', 'percentage'],
          },
        },
        palette: { type: 'string', description: '色系命名' },
        isWarm: { type: 'boolean', description: '是否偏暖' },
        isCool: { type: 'boolean', description: '是否偏冷' },
        brightness: { type: 'number', description: '亮度（0-1）' },
        colorfulness: { type: 'number', description: '色彩丰富度（0-1）' },
      },
      required: [
        'dominantColors',
        'palette',
        'isWarm',
        'isCool',
        'brightness',
        'colorfulness',
      ],
    },
    content: {
      type: 'object',
      description: '构图分析（content/full 分支）',
      properties: {
        sizeCategory: {
          type: 'string',
          enum: ['icon', 'small', 'medium', 'large', 'wallpaper'],
          description: '尺寸分类',
        },
        isSquare: { type: 'boolean', description: '是否正方形' },
        isLandscape: { type: 'boolean', description: '是否横向' },
        isPortrait: { type: 'boolean', description: '是否纵向' },
        contentDensity: {
          type: 'string',
          enum: ['sparse', 'moderate', 'dense'],
          description: '内容密度',
        },
        sharpness: { type: 'number', description: '清晰度估计（0-1）' },
      },
      required: ['sizeCategory', 'contentDensity', 'sharpness'],
    },
    imageA: {
      type: 'object',
      description: '对比图 A 的元数据（compare 分支）',
    },
    imageB: {
      type: 'object',
      description: '对比图 B 的元数据（compare 分支）',
    },
    comparison: {
      type: 'object',
      description: '两图差异（compare 分支）',
      properties: {
        sameDimensions: { type: 'boolean', description: '尺寸是否相同' },
        dimensionDiff: { type: 'string', description: '尺寸差异描述' },
        sizeRatio: { type: 'number', description: '体积比（A/B）' },
        aspectRatioDiff: {
          type: 'number',
          description: '宽高比差异（比例值）',
        },
        sameFormat: { type: 'boolean', description: '格式是否相同' },
      },
      required: ['sameDimensions', 'dimensionDiff', 'sizeRatio', 'sameFormat'],
    },
    description: {
      type: 'string',
      description: '视觉模型描述（vision 分支）',
    },
    diagnostics: {
      type: 'object',
      description:
        '视觉能力诊断（diagnostics 分支：本地引擎 / Python worker 模型 / 云端视觉配置）',
    },
    durationMs: { type: 'number', description: '视觉分析耗时（毫秒）' },
    text: { type: 'string', description: 'OCR 识别文本（ocr 分支）' },
    confidence: { type: 'number', description: 'OCR 置信度（ocr 分支）' },
    blocks: {
      type: 'array',
      description: 'OCR 文本块（ocr 分支）',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '文本内容' },
          confidence: { type: 'number', description: '置信度' },
          bbox: {
            type: 'array',
            description: '四点多边形坐标',
            items: { type: 'array', items: { type: 'number' } },
          },
        },
        required: ['text', 'confidence', 'bbox'],
      },
    },
    language: { type: 'string', description: 'OCR 识别语言（ocr 分支）' },
    objects: {
      type: 'array',
      description: '检测到的目标（objects 分支）',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string', description: '类别标签' },
          confidence: { type: 'number', description: '置信度（0-1）' },
          bbox: {
            type: 'object',
            description: '边界框',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
            },
            required: ['x', 'y', 'width', 'height'],
          },
        },
        required: ['label', 'confidence', 'bbox'],
      },
    },
    count: { type: 'number', description: '目标数量（objects 分支）' },
    model: { type: 'string', description: '检测模型名（objects 分支）' },
    similarity: {
      type: 'number',
      description: '相似度（0-1，similarity 分支）',
    },
    label: { type: 'string', description: '最佳匹配标签（similarity 分支）' },
    mode: {
      type: 'string',
      enum: ['image_vs_text', 'image_vs_image'],
      description: '相似度比较模式（similarity 分支）',
    },
    allScores: {
      type: 'object',
      description: '各候选标签得分（similarity 分支）',
      additionalProperties: { type: 'number' },
    },
    masks: {
      type: 'array',
      items: { type: 'string' },
      description: '分割掩码（segment 分支）',
    },
    scores: {
      type: 'array',
      items: { type: 'number' },
      description: '分割得分（segment 分支）',
    },
    depth_image: {
      type: 'string',
      description: '深度图地址/base64（depth 分支）',
    },
    min_depth: { type: 'number', description: '最小深度（depth 分支）' },
    max_depth: { type: 'number', description: '最大深度（depth 分支）' },
    l2Unavailable: {
      type: 'boolean',
      description: 'L2 分析不可用（OCR/目标检测/相似度降级时置 true）',
    },
    pdfPages: {
      type: 'array',
      description: 'PDF 多页分析结果（pdf 分支；每项含 page 与页面分析字段）',
      items: {
        type: 'object',
        properties: {
          page: { type: 'number', description: 'PDF 页码（从 1 开始）' },
          metadata: { type: 'object', description: '页面渲染图元数据' },
          colors: { type: 'object', description: '页面渲染图色彩分析' },
          content: { type: 'object', description: '页面渲染图构图分析' },
          description: {
            type: 'string',
            description: '页面视觉描述/文字提取（带 prompt 时）',
          },
        },
        required: ['page'],
      },
    },
    pdfFailedPages: {
      type: 'array',
      description: 'PDF 分析失败页（pdf 分支）',
      items: {
        type: 'object',
        properties: {
          page: { type: 'number', description: '失败页码' },
          error: { type: 'string', description: '失败原因' },
        },
        required: ['page', 'error'],
      },
    },
  },
};

export class ImageAnalysisTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.image_analysis;

  description =
    'Analyze image content including metadata, colors, OCR text recognition, ' +
    'object detection, visual description (vision), and image similarity. ' +
    'Use when the user asks what is in an image, requests analysis, or needs ' +
    'to compare images. inputPath can be obtained from attachedImages or previous tool results.';

  /** U-03（2026-10-19）：模型可见出参结构（按 action 并入 metadata/colors/ocr/objects…） */
  override outputJsonSchema = IMAGE_ANALYSIS_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: [
        'metadata',
        'colors',
        'content',
        'compare',
        'full',
        'vision',
        'ocr',
        'objects',
        'similarity',
        'segment',
        'depth',
        'pdf',
        'diagnostics',
      ],
      description: 'Analysis action to perform',
      required: true,
    },
    {
      name: 'inputPath',
      type: 'string',
      description:
        'Path to the input image file (local path; a public http(s) URL is downloaded, local/private URLs are rejected — pass a local path instead)',
      // diagnostics 不需要输入文件；其余 action 由 execute 强制校验
      required: false,
    },
    {
      name: 'comparePath',
      type: 'string',
      description: 'Path to the second image for comparison',
      required: false,
    },
    {
      name: 'samplePrecision',
      type: 'number',
      description:
        'Color sampling precision (1-10, higher is more accurate but slower, default 3)',
      required: false,
      default: 3,
    },
    {
      name: 'prompt',
      type: 'string',
      description: 'AI vision analysis prompt (used for vision / full action)',
      required: false,
    },
    {
      name: 'languages',
      type: 'array',
      description: 'OCR languages (default [ch_sim, en])',
      required: false,
    },
    {
      name: 'labels',
      type: 'array',
      description:
        'Labels for similarity matching (e.g. ["cat", "dog", "car"])',
      required: false,
    },
    {
      name: 'page',
      type: 'number',
      description:
        'PDF page number to analyze (1-based, default 1; used for pdf action)',
      required: false,
      default: 1,
    },
    {
      name: 'pages',
      type: 'array',
      description:
        'PDF page numbers to analyze (1-based, up to 10; used for pdf action, takes precedence over page)',
      required: false,
    },
    {
      name: 'points',
      type: 'array',
      description:
        'SAM prompt points in pixel coordinates [[x,y], ...] (segment action, up to 20)',
      required: false,
    },
    {
      name: 'pointLabels',
      type: 'array',
      description:
        'SAM point labels (1 foreground / 0 background, default all foreground; segment action)',
      required: false,
    },
  ];

  async execute(input: unknown, context: ToolUseContext): Promise<ToolResult> {
    try {
      const params: ImageAnalysisInput = { ...(input as ImageAnalysisInput) };

      // 能力诊断无需输入文件（也不写知识库），直接返回本地引擎/worker/云端配置探测结果
      if (params.action === 'diagnostics') {
        return this.handleDiagnostics();
      }

      if (!params.inputPath) {
        logger.warn('ImageAnalysisTool · 缺少 inputPath');
        return {
          success: false,
          failureKind: 'tool_error',
          error: 'inputPath is required',
        };
      }

      // URL 下载：如果 inputPath 是 URL，先下载到本地缓存
      if (/^https?:\/\//i.test(params.inputPath)) {
        // #2371（2026-12-30 产品决策）推广：本机/内网地址在**发起任何下载之前**拒绝，
        // 并给出可照抄的替代写法（本地图片改传本地路径）
        const blockedReason = await describeBlockedRemoteImageUrl(
          params.inputPath,
          'inputPath'
        );
        if (blockedReason) {
          logger.warn('ImageAnalysisTool · 拒绝本机/内网 URL 输入', {
            url: params.inputPath.slice(0, 120),
            reason: blockedReason,
          });
          return {
            failureKind: 'tool_error',
            success: false,
            error: `${blockedReason}；本地图片请改用 inputPath 传入本地文件路径`,
          };
        }
        logger.info('ImageAnalysisTool · 检测到 URL 输入，开始下载', {
          url: params.inputPath,
        });
        try {
          const downloadResult = await imageDownloader.download(
            params.inputPath
          );
          params.inputPath = downloadResult.localPath;
          logger.info('ImageAnalysisTool · URL 下载完成', {
            url: params.inputPath,
            localPath: downloadResult.localPath,
            mimeType: downloadResult.mimeType,
            fromCache: downloadResult.fromCache,
          });
        } catch (downloadError) {
          const errMsg =
            downloadError instanceof Error
              ? downloadError.message
              : String(downloadError);
          logger.warn('ImageAnalysisTool · URL 下载失败', {
            url: params.inputPath,
            error: errMsg,
          });
          return {
            failureKind: 'tool_error',
            success: false,
            error: `图片下载失败：${errMsg}`,
          };
        }
      }

      // 路径安全校验（与 media_* / doc_inspect 同口径：只读路径守卫，不限受管媒体目录）
      const safeInput = resolveReadablePath(params.inputPath);
      if (!safeInput.valid) {
        logger.warn('ImageAnalysisTool · 输入路径不安全', {
          inputPath: params.inputPath,
          error: safeInput.error,
        });
        return {
          failureKind: 'tool_error',
          success: false,
          error: safeInput.error,
        };
      }
      params.inputPath = safeInput.path!;

      if (!fs.existsSync(params.inputPath)) {
        logger.warn('ImageAnalysisTool · 输入文件不存在', {
          inputPath: params.inputPath,
        });
        return {
          failureKind: 'not_found',
          success: false,
          error: `Input file not found: ${params.inputPath}`,
        };
      }

      const stat = fs.statSync(params.inputPath);
      if (!stat.isFile()) {
        logger.warn('ImageAnalysisTool · 输入不是文件', {
          inputPath: params.inputPath,
        });
        return {
          success: false,
          failureKind: 'not_found',
          error: `Not a file: ${params.inputPath}`,
        };
      }

      // comparePath 与主图同口径：路径守卫 + 存在性 + 图片安全检查（此前完全绕过）
      if (params.comparePath) {
        const checkedCompare = this.validateComparePath(params.comparePath);
        if (!checkedCompare.ok) return checkedCompare.result;
        params.comparePath = checkedCompare.path;
      }

      // 安全检查
      const checkBuffer = fs.readFileSync(params.inputPath);
      const ext = path.extname(params.inputPath).slice(1).toLowerCase();
      const formatResult = imageFormatDetector.detectFormat(checkBuffer);
      const checkMime = formatResult?.mimeType || `image/${ext}`;
      const sanitizeResult = imageSanitizationPolicy.sanitize(
        checkBuffer,
        checkMime
      );

      if (!sanitizeResult.sanitized) {
        logger.warn('ImageAnalysisTool · 安全检查未通过', {
          inputPath: params.inputPath,
          warnings: sanitizeResult.warnings,
        });
        return {
          failureKind: 'tool_error',
          success: false,
          error: `Image failed security check: ${sanitizeResult.warnings.join(', ')}`,
        };
      }

      if (sanitizeResult.warnings.length > 0) {
        logger.warn('ImageAnalysisTool · 安全检查告警', {
          warnings: sanitizeResult.warnings,
        });
      }

      logger.info('ImageAnalysisTool · 执行', {
        action: params.action,
        inputPath: params.inputPath,
      });

      // OTel 追踪
      const otel = getOTelTracing();
      const span = otel.startSpanSafe('image.analyze', {
        'analysis.action': params.action,
        'analysis.file_size': stat.size,
      });

      let result: ToolResult;
      try {
        switch (params.action) {
          case 'metadata':
            result = this.handleMetadata(params);
            break;
          case 'colors':
            result = await this.handleColors(params);
            break;
          case 'content':
            result = this.handleContent(params);
            break;
          case 'compare':
            result = this.handleCompare(params);
            break;
          case 'full':
            result = await this.handleFull(params);
            break;
          case 'vision':
            result = await this.handleVision(params);
            break;
          case 'ocr':
            result = await this.handleOcr(params, context.sessionId);
            break;
          case 'objects':
            result = await this.handleObjectDetection(
              params,
              context.sessionId
            );
            break;
          case 'similarity':
            result = await this.handleSimilarity(params, context.sessionId);
            break;
          case 'segment':
            result = await this.handleSegment(params, context.sessionId);
            break;
          case 'depth':
            result = await this.handleDepth(params, context.sessionId);
            break;
          case 'pdf':
            result = await this.handlePdfInput(params);
            break;
          default:
            logger.warn('ImageAnalysisTool · 未知操作', {
              action: params.action,
            });
            result = {
              failureKind: 'tool_error',
              success: false,
              error: `Unknown action: ${params.action}`,
            };
        }

        otel.endSpanSafe(
          span,
          result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR
        );

        // 分析成功后将结果写入知识库
        if (result.success) {
          this.recordAnalysisToKnowledgeBase(params, result).catch(
            (err: unknown) => {
              logger.warn('ImageAnalysisTool · 知识库写入失败', {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          );
        }

        return result;
      } catch (spanError) {
        otel.endSpanSafe(span, SpanStatusCode.ERROR, String(spanError));
        throw spanError;
      }
    } catch (error) {
      await handleError(error, {
        module: 'tools:imageAnalysis',
        action: (input as ImageAnalysisInput)?.action ?? 'unknown',
      });
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        failureKind: 'tool_error',
        error: `Image analysis failed: ${errorMsg}`,
      };
    }
  }

  // ---- L2 本地模型分析 ----

  /**
   * OCR 文字识别（L2 → Python EasyOCR）
   * 降级：Python 不可用时返回错误提示
   */
  private async handleOcr(
    params: ImageAnalysisInput,
    sessionId: string | undefined
  ): Promise<ToolResult> {
    try {
      // requestResult：guard.request 返回完整信封 {id,success,result}，
      // L2 载荷（text/blocks）在 result 内——直读 .text/.blocks 恒 undefined 曾致 L2 OCR 静默降级 L3
      const response = await l2Analyze<OcrResult>(
        'ocr',
        {
          image_path: params.inputPath,
          // 空数组也回默认语言（模型可能传 languages: []；EasyOCR 空语言列表会异常）
          languages:
            params.languages && params.languages.length > 0
              ? params.languages
              : ['ch_sim', 'en'],
        },
        sessionId
      );

      if (!response) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          error:
            '本机 OCR 通道不可用（Python worker 熔断）；可改用 ' +
            `image_analysis(inputPath=${JSON.stringify(params.inputPath)}, action="vision") 走视觉分析，` +
            '或先用 document_render 渲染后再看图。',
          data: { l2Unavailable: true },
        };
      }

      logger.info('ImageAnalysisTool · OCR 完成', {
        textLength: response.text.length,
        blocks: response.blocks.length,
      });

      return {
        success: true,
        data: response,
        output: response.text,
      };
    } catch (error) {
      // 2026-11-28：本机缺可选模型属**环境层**事实 ⇒ warn 留痕 + 失败带 env_unavailable
      //（不计 invalid turn）；其余异常仍按 error 上报。
      const envKind = envFailureKindOf(error);
      if (envKind) {
        logger.warn(
          'ImageAnalysisTool · L2 OCR 缺少本机模型（环境层），降级到 L3',
          {
            code: (error as { code?: string }).code,
          }
        );
      } else {
        await handleError(error, {
          module: 'tools:imageAnalysis',
          action: 'analyze.l2.ocr',
        });
      }

      // 降级到 L3 云端分析（使用 OCR 独立任务路由；复用统一入口以获得 SVG 栅格化与空描述守卫）
      logger.warn('ImageAnalysisTool · L2 OCR 失败，降级到 L3');
      const visionResult = await this.analyzeWithCloudVision(
        params.inputPath,
        '请识别并提取这张图片中的所有文字。',
        'ocr'
      );
      if (!visionResult.success) {
        return {
          success: false,
          error: visionResult.error,
          ...(envKind ? { failureKind: envKind } : {}),
        };
      }
      return {
        success: true,
        data: {
          description: visionResult.description,
          // OCR 降级走视觉模型时同时给 `text`（与 OCR 分支契约/输出 schema 对齐）
          text: visionResult.description,
          durationMs: visionResult.durationMs,
        },
        output: visionResult.description,
      };
    }
  }

  /**
   * 目标检测（L2 → Python YOLOv8n）
   * 降级：Python 不可用时返回错误提示
   */
  private async handleObjectDetection(
    params: ImageAnalysisInput,
    sessionId: string | undefined
  ): Promise<ToolResult> {
    try {
      // requestResult：信封解包（同 OCR/YOLO/similarity 修正）
      const response = await l2Analyze<ObjectDetectionResult>(
        'object_detection',
        {
          image_path: params.inputPath,
          model: 'yolov8n',
        },
        sessionId
      );

      if (!response) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          error:
            'L2 object detection is unavailable. Python worker circuit is open.',
          data: { l2Unavailable: true },
        };
      }

      const lines = [
        `Object Detection Results (${response.count} objects):`,
        ...response.objects.map(
          (o) =>
            `  ${o.label}: ${(o.confidence * 100).toFixed(1)}% at (${o.bbox.x}, ${o.bbox.y}, ${o.bbox.width}x${o.bbox.height})`
        ),
      ];

      return {
        success: true,
        data: response,
        output: lines.join('\n'),
      };
    } catch (error) {
      const envKind = envFailureKindOf(error);
      if (envKind) {
        logger.warn(
          'ImageAnalysisTool · L2 目标检测缺少本机模型（环境层），降级到 L3',
          {
            code: (error as { code?: string }).code,
          }
        );
      } else {
        await handleError(error, {
          module: 'tools:imageAnalysis',
          action: 'analyze.l2.yolo',
        });
      }

      logger.warn('ImageAnalysisTool · L2 目标检测失败，降级到 L3');
      const visionResult = await this.handleVision({
        ...params,
        prompt: '请列出这张图片中包含的所有物体。',
      });
      return envKind && !visionResult.success
        ? { ...visionResult, failureKind: envKind }
        : visionResult;
    }
  }

  /**
   * 图片相似度分析（L2 → Python CLIP）
   * 降级：Python 不可用时返回错误提示
   */
  private async handleSimilarity(
    params: ImageAnalysisInput,
    sessionId: string | undefined
  ): Promise<ToolResult> {
    try {
      const requestParams: Record<string, unknown> = {
        image_path: params.inputPath,
      };

      if (params.labels && params.labels.length > 0) {
        requestParams.labels = params.labels;
      } else if (params.comparePath) {
        requestParams.compare_path = params.comparePath;
      } else if (params.prompt) {
        requestParams.text = params.prompt;
      } else {
        return {
          failureKind: 'tool_error',
          success: false,
          error:
            'Requires labels, comparePath, or prompt for similarity analysis',
        };
      }

      const response = await l2Analyze<SimilarityResult>(
        'image_similarity',
        requestParams,
        sessionId
      );

      if (!response) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          error:
            'L2 similarity analysis is unavailable. Python worker circuit is open.',
          data: { l2Unavailable: true },
        };
      }

      const normalized = normalizeSimilarityResult(response, params);
      const scoreText = `Similarity: ${(normalized.similarity * 100).toFixed(1)}%`;
      let output = scoreText;
      if (normalized.label) output += `\nBest match: ${normalized.label}`;
      if (normalized.allScores) {
        output +=
          '\n' +
          Object.entries(normalized.allScores)
            .map(([k, v]) => `  ${k}: ${(v * 100).toFixed(1)}%`)
            .join('\n');
      }

      return { success: true, data: normalized, output };
    } catch (error) {
      const envKind = envFailureKindOf(error);
      if (envKind) {
        logger.warn('ImageAnalysisTool · L2 相似度缺少本机模型（环境层）', {
          code: (error as { code?: string }).code,
        });
      } else {
        await handleError(error, {
          module: 'tools:imageAnalysis',
          action: 'analyze.l2.clip',
        });
      }
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Similarity analysis failed: ${errorMsg}`,
        ...(envKind ? { failureKind: envKind } : {}),
      };
    }
  }

  // ---- 知识库记录 ----

  /**
   * 将分析结果异步写入知识库（fire-and-forget）
   */
  private async recordAnalysisToKnowledgeBase(
    params: ImageAnalysisInput,
    result: ToolResult
  ): Promise<void> {
    const writer = new KnowledgeBaseWriter();
    const output = result.output || '';
    const action = params.action;

    const title = `图片分析: ${path.basename(params.inputPath)} — ${action}`;
    const content = [
      `## 图片分析结果`,
      ``,
      `**文件**: ${params.inputPath}`,
      `**分析类型**: ${action}`,
      `**时间**: ${new Date().toISOString()}`,
      ``,
      `### 分析输出`,
      ``,
      output,
    ].join('\n');

    await writer.writeEntry({
      title,
      content,
      category: 'image-analysis',
      tags: ['image', 'analysis', action],
      source: 'ImageAnalysisTool',
    });
  }

  // ---- L1 分析 ----

  private handleMetadata(params: ImageAnalysisInput): ToolResult {
    const metadata = this.extractMetadata(params.inputPath);
    const lines = [
      `File: ${metadata.filePath}`,
      `Size: ${(metadata.fileSize / 1024).toFixed(1)} KB (${metadata.fileSize} bytes)`,
      `Format: ${metadata.format}`,
    ];
    if (metadata.width && metadata.height) {
      lines.push(`Dimensions: ${metadata.width} x ${metadata.height}`);
      lines.push(`Aspect Ratio: ${metadata.aspectRatio?.toFixed(3)}`);
    }
    if (metadata.bytesPerPixel !== undefined) {
      lines.push(`Bytes Per Pixel: ${metadata.bytesPerPixel.toFixed(2)}`);
    }
    if (metadata.mimeType) {
      lines.push(`MIME Type: ${metadata.mimeType}`);
    }
    return { success: true, data: { metadata }, output: lines.join('\n') };
  }

  private async handleColors(params: ImageAnalysisInput): Promise<ToolResult> {
    const precision = Math.max(1, Math.min(10, params.samplePrecision ?? 3));
    const metadata = this.extractMetadata(params.inputPath);
    let colors: ColorAnalysis;
    try {
      colors = await analyzeImageColors(params.inputPath, precision);
    } catch (err) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Color analysis failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const lines = [
      `Color Analysis for: ${params.inputPath}`,
      `Dominant Colors:`,
      ...colors.dominantColors.map(
        (c) =>
          `  ${c.hex} (${c.rgb.join(',')}) - ${(c.percentage * 100).toFixed(1)}%`
      ),
      `Palette: ${colors.palette}`,
      `Tone: ${colors.isWarm ? 'Warm' : ''}${colors.isWarm && colors.isCool ? ' / ' : ''}${colors.isCool ? 'Cool' : ''}`,
      `Brightness: ${(colors.brightness * 100).toFixed(0)}%`,
      `Colorfulness: ${(colors.colorfulness * 100).toFixed(0)}%`,
    ];
    return {
      success: true,
      data: { colors, metadata },
      output: lines.join('\n'),
    };
  }

  private handleContent(params: ImageAnalysisInput): ToolResult {
    const metadata = this.extractMetadata(params.inputPath);
    const content = this.analyzeContent(metadata);
    if (!metadata.width || !metadata.height) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Cannot analyze content: unable to determine image dimensions',
      };
    }
    const lines = [
      `Content Analysis for: ${params.inputPath}`,
      `Dimensions: ${metadata.width} x ${metadata.height}`,
      `Orientation: ${content.isSquare ? 'Square' : content.isLandscape ? 'Landscape' : 'Portrait'}`,
      `Size Category: ${content.sizeCategory}`,
      `Content Density: ${content.contentDensity}`,
      `Sharpness Estimate: ${(content.sharpness * 100).toFixed(0)}%`,
    ];
    return {
      success: true,
      data: { content, metadata },
      output: lines.join('\n'),
    };
  }

  private handleCompare(params: ImageAnalysisInput): ToolResult {
    if (!params.comparePath) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'comparePath is required for compare action',
      };
    }
    if (!fs.existsSync(params.comparePath)) {
      return {
        failureKind: 'not_found',
        success: false,
        error: `Compare file not found: ${params.comparePath}`,
      };
    }
    const metaA = this.extractMetadata(params.inputPath);
    const metaB = this.extractMetadata(params.comparePath);
    const comparison = this.compareImages(metaA, metaB);
    const lines = [
      'Image Comparison:',
      '',
      '--- Image A ---',
      `  ${params.inputPath}`,
      `  ${metaA.width || '?'} x ${metaA.height || '?'}, ${metaA.format}, ${(metaA.fileSize / 1024).toFixed(1)} KB`,
      '',
      '--- Image B ---',
      `  ${params.comparePath}`,
      `  ${metaB.width || '?'} x ${metaB.height || '?'}, ${metaB.format}, ${(metaB.fileSize / 1024).toFixed(1)} KB`,
      '',
      '--- Differences ---',
      comparison.sameDimensions
        ? '  Dimensions: Identical'
        : `  Dimensions: ${comparison.dimensionDiff}`,
      comparison.sameFormat
        ? '  Format: Identical'
        : `  Format: ${metaA.format} vs ${metaB.format}`,
      `  Size Ratio: ${comparison.sizeRatio.toFixed(2)}x`,
      metaA.aspectRatio && metaB.aspectRatio
        ? `  Aspect Ratio Diff: ${(comparison.aspectRatioDiff * 100).toFixed(2)}%`
        : '',
    ].filter(Boolean);
    return {
      success: true,
      data: { imageA: metaA, imageB: metaB, comparison },
      output: lines.join('\n'),
    };
  }

  // ---- L3 云端分析 ----

  private async handleFull(params: ImageAnalysisInput): Promise<ToolResult> {
    const precision = Math.max(1, Math.min(10, params.samplePrecision ?? 3));
    const metadata = this.extractMetadata(params.inputPath);
    // #2400：尺寸无法探测时不得编造 Portrait/small 等内容分析结论
    if (!metadata.width || !metadata.height) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Cannot analyze content: unable to determine image dimensions',
      };
    }
    const colors = await analyzeImageColors(params.inputPath, precision);
    const content = this.analyzeContent(metadata);
    const lines = [
      '=== Full Image Analysis ===',
      '',
      '--- Metadata ---',
      `File: ${metadata.filePath}`,
      `Size: ${(metadata.fileSize / 1024).toFixed(1)} KB`,
      `Format: ${metadata.format}`,
      metadata.width
        ? `Dimensions: ${metadata.width} x ${metadata.height}`
        : '',
      metadata.aspectRatio
        ? `Aspect Ratio: ${metadata.aspectRatio?.toFixed(3)}`
        : '',
      '',
      '--- Color Analysis ---',
      ...colors.dominantColors.map(
        (c) => `  ${c.hex} - ${(c.percentage * 100).toFixed(1)}%`
      ),
      `Brightness: ${(colors.brightness * 100).toFixed(0)}%`,
      `Colorfulness: ${(colors.colorfulness * 100).toFixed(0)}%`,
      '',
      '--- Content Analysis ---',
      `Orientation: ${content.isSquare ? 'Square' : content.isLandscape ? 'Landscape' : 'Portrait'}`,
      `Size Category: ${content.sizeCategory}`,
      `Content Density: ${content.contentDensity}`,
    ].filter(Boolean);

    let visionDescription: string | undefined;
    if (params.prompt) {
      const visionResult = await this.analyzeWithCloudVision(
        params.inputPath,
        params.prompt,
        'vision'
      );
      if (visionResult.success) {
        visionDescription = visionResult.description;
        lines.push('', '--- AI Vision Analysis ---', visionResult.description);
      } else {
        // 视觉子步骤失败必须如实写入输出（此前静默省略，调用方会以为 full 已含视觉分析）
        lines.push(
          '',
          '--- AI Vision Analysis (failed) ---',
          visionResult.error || '视觉分析失败'
        );
      }
    }
    return {
      success: true,
      data: {
        metadata,
        colors,
        content,
        ...(visionDescription !== undefined
          ? { description: visionDescription }
          : {}),
      } satisfies FullAnalysis,
      output: lines.join('\n'),
    };
  }

  /** comparePath 与主图同口径校验（路径守卫 + 存在性 + 图片安全检查） */
  private validateComparePath(
    comparePath: string
  ): { ok: true; path: string } | { ok: false; result: ToolResult } {
    if (/^https?:\/\//i.test(comparePath)) {
      return {
        ok: false,
        result: {
          failureKind: 'tool_error',
          success: false,
          error: 'comparePath 暂不支持 URL，请先下载到本地再比较',
        },
      };
    }
    const safeCompare = resolveReadablePath(comparePath);
    if (!safeCompare.valid) {
      logger.warn('ImageAnalysisTool · comparePath 路径不安全', {
        comparePath,
        error: safeCompare.error,
      });
      return {
        ok: false,
        result: {
          failureKind: 'tool_error',
          success: false,
          error: safeCompare.error,
        },
      };
    }
    if (
      !fs.existsSync(safeCompare.path!) ||
      !fs.statSync(safeCompare.path!).isFile()
    ) {
      return {
        ok: false,
        result: {
          failureKind: 'not_found',
          success: false,
          error: `Compare file not found: ${comparePath}`,
        },
      };
    }
    const compareBuffer = fs.readFileSync(safeCompare.path!);
    const compareExt = path.extname(safeCompare.path!).slice(1).toLowerCase();
    const compareFormat = imageFormatDetector.detectFormat(compareBuffer);
    const compareMime =
      compareFormat?.mimeType ||
      (compareExt ? `image/${compareExt}` : 'application/octet-stream');
    const compareSanitize = imageSanitizationPolicy.sanitize(
      compareBuffer,
      compareMime
    );
    if (!compareSanitize.sanitized) {
      logger.warn('ImageAnalysisTool · comparePath 安全检查未通过', {
        comparePath,
        warnings: compareSanitize.warnings,
      });
      return {
        ok: false,
        result: {
          failureKind: 'tool_error',
          success: false,
          error: `Compare image failed security check: ${compareSanitize.warnings.join(', ')}`,
        },
      };
    }
    return { ok: true, path: safeCompare.path! };
  }

  /** 视觉能力诊断（action=diagnostics；无需输入文件） */
  private async handleDiagnostics(): Promise<ToolResult> {
    const caps = await getVisionCapabilities();
    const lines = [
      '=== Vision Capabilities ===',
      `Engines: sharp=${caps.engines.sharp}, ffmpeg=${caps.engines.ffmpeg}, ffprobe=${caps.engines.ffprobe}`,
      caps.worker.reachable
        ? `Worker: reachable, python=${caps.worker.pythonVersion?.split(' ')[0] ?? '?'}, ffmpeg=${Boolean(caps.worker.ffmpeg)}, ffprobe=${Boolean(caps.worker.ffprobe)}, samCheckpoint=${caps.worker.samCheckpoint ?? 'none'}`
        : `Worker: unreachable（${caps.worker.error ?? 'unknown'}）`,
      ...(caps.worker.reachable
        ? [
            'Models:',
            ...Object.entries(caps.worker.models ?? {}).map(
              ([name, model]) =>
                `  ${name}: ${
                  model.installed
                    ? 'installed'
                    : `missing (${model.installHint ?? 'install'})`
                }`
            ),
          ]
        : []),
      `Cloud vision: configured=${caps.cloudVision.configured}` +
        (caps.cloudVision.visionModel
          ? `, vision=${caps.cloudVision.visionModel}`
          : '') +
        (caps.cloudVision.ocrModel
          ? `, ocr=${caps.cloudVision.ocrModel}`
          : '') +
        (caps.cloudVision.error ? ` (${caps.cloudVision.error})` : ''),
    ];
    return {
      success: true,
      data: { diagnostics: caps },
      output: lines.join('\n'),
    };
  }

  private async handleVision(params: ImageAnalysisInput): Promise<ToolResult> {
    const result = await this.analyzeWithCloudVision(
      params.inputPath,
      params.prompt || '请详细描述这张图片的内容。',
      'vision'
    );
    if (!result.success) {
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || '视觉分析失败',
      };
    }
    return {
      success: true,
      data: { description: result.description, durationMs: result.durationMs },
      output: result.description,
    };
  }

  /**
   * 云端视觉识别入口（供同包其他工具复用，如 `media_pdf_extract` 的 `mode=vision`）。
   *
   * 实现已下沉到 `@openliri/infra/media/vision/cloudVisionService`（视觉域唯一模型路由/
   * provider 映射/SVG 栅格化/规范化/空描述守卫实现点，R49）。本方法仅保留既有公共 API。
   * `purpose='ocr'` 走 OCR 任务路由（未配置 OCR 时链路内已降级到 vision）。
   */
  async analyzeWithCloudVision(
    filePath: string,
    prompt: string,
    purpose: 'ocr' | 'vision' = 'ocr'
  ): Promise<{
    success: boolean;
    description: string;
    error?: string;
    durationMs?: number;
  }> {
    return analyzeImageFileWithCloudVision({ filePath, prompt, purpose });
  }
  // ---- 底层分析器 ----

  private extractMetadata(filePath: string): ImageMetadata {
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase();
    let dims = imageProcessor.getDimensions(filePath);
    const formatMap: Record<string, string> = {
      png: 'png',
      jpg: 'jpeg',
      jpeg: 'jpeg',
      webp: 'webp',
      gif: 'gif',
      bmp: 'bmp',
      svg: 'svg',
      tiff: 'tiff',
      tif: 'tiff',
      ico: 'ico',
      avif: 'avif',
    };
    // 2026-12-25：以魔数检测优先（扩展名仅兜底），避免 .jpg 改名的 PNG / 无扩展名文件
    // 在 metadata/compare/content 中报告错误格式与 MIME。
    const detected = imageFormatDetector.detectFormatFromFile(filePath);
    const format = detected?.format || formatMap[ext] || ext;
    const mimeType =
      detected?.mimeType ||
      (format === 'svg'
        ? 'image/svg+xml'
        : format
          ? `image/${format === 'jpeg' ? 'jpeg' : format}`
          : 'application/octet-stream');

    // SVG 文件：由 Sharp 无法读取尺寸，需要从 XML 中提取 viewBox/width/height
    if (!dims && ext === 'svg') {
      try {
        const svgContent = fs
          .readFileSync(filePath, 'utf-8')
          .substring(0, 4096);
        // Issue #1402：只在根 <svg ...> 起始标签内解析尺寸，忽略子元素/嵌套标签属性
        const rootTagMatch = svgContent.match(/<svg\b[^>]*>/i);
        const rootTag = rootTagMatch?.[0] ?? '';
        const viewBoxMatch = rootTag.match(/viewBox=["']([^"']+)["']/i);
        if (viewBoxMatch) {
          const parts = viewBoxMatch[1].split(/[\s,]+/);
          if (parts.length >= 4) {
            const vbW = parseFloat(parts[2]);
            const vbH = parseFloat(parts[3]);
            if (vbW > 0 && vbH > 0) {
              dims = { width: vbW, height: vbH, aspectRatio: vbW / vbH };
            }
          }
        }
        if (!dims) {
          const wMatch = rootTag.match(
            /width=["'](\d+(?:\.\d+)?)(?:px|em|%)?["']/i
          );
          const hMatch = rootTag.match(
            /height=["'](\d+(?:\.\d+)?)(?:px|em|%)?["']/i
          );
          if (wMatch && hMatch) {
            const w = parseFloat(wMatch[1]);
            const h = parseFloat(hMatch[1]);
            if (w > 0 && h > 0) {
              dims = { width: w, height: h, aspectRatio: w / h };
            }
          }
        }
      } catch {
        // 解析失败，使用 undefined dims
      }
    }

    const bytesPerPixel =
      dims?.width && dims?.height && dims.width > 0 && dims.height > 0
        ? stat.size / (dims.width * dims.height)
        : undefined;
    return {
      filePath,
      fileSize: stat.size,
      format,
      width: dims?.width,
      height: dims?.height,
      aspectRatio: dims?.aspectRatio,
      bytesPerPixel,
      mimeType,
    };
  }

  private analyzeContent(metadata: ImageMetadata): ContentAnalysis {
    const { width, height, fileSize } = metadata;
    const w = width || 0,
      h = height || 0;
    const hasDimensions = w > 0 && h > 0;
    const isSquare =
      hasDimensions && Math.abs(w - h) / Math.max(w, h) < 0.05;
    const isLandscape = hasDimensions && w > h,
      isPortrait = hasDimensions && h > w;
    let sizeCategory: ContentAnalysis['sizeCategory'] = 'medium';
    const maxDim = Math.max(w, h);
    if (!hasDimensions) sizeCategory = 'medium';
    else if (maxDim <= 64) sizeCategory = 'icon';
    else if (maxDim <= 320) sizeCategory = 'small';
    else if (maxDim <= 1920) sizeCategory = 'medium';
    else if (maxDim <= 3840) sizeCategory = 'large';
    else sizeCategory = 'wallpaper';
    let contentDensity: ContentAnalysis['contentDensity'] = 'moderate';
    if (w > 0 && h > 0) {
      const bytesPerArea = fileSize / (w * h);
      if (bytesPerArea < 0.5) contentDensity = 'sparse';
      else if (bytesPerArea > 3) contentDensity = 'dense';
    }
    const sharpness =
      w > 0 && h > 0 && fileSize > 0
        ? Math.min(1, Math.log2(fileSize / (w * h) + 1) / 5)
        : 0.5;
    return {
      sizeCategory,
      isSquare,
      isLandscape,
      isPortrait,
      contentDensity,
      sharpness: Math.round(sharpness * 100) / 100,
    };
  }

  private compareImages(
    metaA: ImageMetadata,
    metaB: ImageMetadata
  ): CompareAnalysis {
    // Issue #1389：尺寸缺失时 undefined === undefined 不能误判为尺寸相同
    const widthA = metaA.width;
    const heightA = metaA.height;
    const widthB = metaB.width;
    const heightB = metaB.height;
    const hasDimensions =
      typeof widthA === 'number' &&
      typeof heightA === 'number' &&
      typeof widthB === 'number' &&
      typeof heightB === 'number' &&
      Number.isFinite(widthA) &&
      Number.isFinite(heightA) &&
      Number.isFinite(widthB) &&
      Number.isFinite(heightB) &&
      widthA > 0 &&
      heightA > 0 &&
      widthB > 0 &&
      heightB > 0;
    const sameDimensions =
      hasDimensions && widthA === widthB && heightA === heightB;
    const sameFormat = metaA.format === metaB.format;
    const sizeRatio = metaB.fileSize > 0 ? metaA.fileSize / metaB.fileSize : 0;
    let dimensionDiff = '';
    if (hasDimensions) {
      if (!sameDimensions) {
        dimensionDiff = `${widthA}x${heightA} (${widthA * heightA} px) vs ${widthB}x${heightB} (${widthB * heightB} px)`;
      }
    } else {
      dimensionDiff = 'Dimensions unknown for one or both images';
    }
    const aspectRatioDiff =
      hasDimensions && metaA.aspectRatio && metaB.aspectRatio
        ? Math.abs(metaA.aspectRatio - metaB.aspectRatio) /
          Math.max(metaA.aspectRatio, metaB.aspectRatio)
        : 0;
    return {
      sameDimensions,
      dimensionDiff,
      sizeRatio: Math.round(sizeRatio * 100) / 100,
      aspectRatioDiff: Math.round(aspectRatioDiff * 100) / 100,
      sameFormat,
    };
  }

  // ---- P1+新操作: SAM 分割 / Depth 估计 / PDF 输入 / L3 缩放 ----

  /**
   * SAM 图像分割（P1-7）
   * 委托 Python vision_worker.py 执行 sam_segment 命令
   */
  private async handleSegment(
    params: ImageAnalysisInput,
    sessionId: string | undefined
  ): Promise<ToolResult> {
    try {
      const { points, labels } = normalizeSegmentPoints(
        params.points,
        params.pointLabels
      );
      const requestParams: Record<string, unknown> = {
        image_path: params.inputPath,
      };
      if (points.length > 0) {
        requestParams.points = points;
        requestParams.labels = labels;
      }
      const response = await l2Analyze<{ masks?: string[]; scores?: number[] }>(
        'sam_segment',
        requestParams,
        sessionId
      );

      if (!response) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          error:
            '本机分割模型通道不可用（Python worker 熔断或 SAM 模型未安装）。',
          data: { l2Unavailable: true },
        };
      }

      const maskCount = response.masks?.length || 0;
      return {
        success: true,
        data: response,
        output: `SAM 分割完成，生成 ${maskCount} 个 mask${
          points.length > 0 ? `（使用 ${points.length} 个点提示）` : ''
        }`,
      };
    } catch (error) {
      const envKind = envFailureKindOf(error);
      if (envKind) {
        logger.warn('ImageAnalysisTool · L2 分割缺少本机模型（环境层）', {
          code: (error as { code?: string }).code,
        });
      } else {
        await handleError(error, {
          module: 'tools:imageAnalysis',
          action: 'analyze.l2.sam',
        });
      }
      return {
        success: false,
        error: `SAM segmentation failed: ${error instanceof Error ? error.message : String(error)}`,
        failureKind: envKind ?? 'tool_error',
      };
    }
  }

  /**
   * MiDaS 深度估计（P1-7）
   * 委托 Python vision_worker.py 执行 depth_estimate 命令
   */
  private async handleDepth(
    params: ImageAnalysisInput,
    sessionId: string | undefined
  ): Promise<ToolResult> {
    try {
      const response = await l2Analyze<{
        depth_image?: string;
        min_depth?: number;
        max_depth?: number;
      }>('depth_estimate', { image_path: params.inputPath }, sessionId);

      if (!response) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          error:
            '本机深度估计模型通道不可用（Python worker 熔断或 MiDaS 模型未安装）。',
          data: { l2Unavailable: true },
        };
      }

      return {
        success: true,
        data: response,
        output: `深度估计完成: 范围 ${response.min_depth?.toFixed(2) || '?'} ~ ${response.max_depth?.toFixed(2) || '?'}`,
      };
    } catch (error) {
      const envKind = envFailureKindOf(error);
      if (envKind) {
        logger.warn('ImageAnalysisTool · L2 深度估计缺少本机模型（环境层）', {
          code: (error as { code?: string }).code,
        });
      } else {
        await handleError(error, {
          module: 'tools:imageAnalysis',
          action: 'analyze.l2.midas',
        });
      }
      return {
        success: false,
        error: `Depth estimation failed: ${error instanceof Error ? error.message : String(error)}`,
        failureKind: envKind ?? 'tool_error',
      };
    }
  }

  /**
   * PDF 输入处理（P1-2 / 2026-12-26 多页）
   * 提取指定页（默认第 1 页，最多 10 页）为图片后执行默认分析；
   * 单页保持旧返回形状；多页返回 pdfPages / pdfFailedPages。
   */
  private async handlePdfInput(
    params: ImageAnalysisInput
  ): Promise<ToolResult> {
    try {
      const requestedPages = normalizePdfPages(params);
      const { extractPdfPages } =
        await import('@openliri/infra/media/pdf/PdfPageExtractor');
      const pageResults: Array<Record<string, unknown>> = [];
      const failedPages: Array<{ page: number; error: string }> = [];
      const outputs: string[] = [];

      for (const requestedPage of requestedPages) {
        try {
          const pages = await extractPdfPages(params.inputPath, {
            startPage: requestedPage,
            endPage: requestedPage,
          });
          if (pages.length === 0) {
            failedPages.push({
              page: requestedPage,
              error: `无法从 PDF 第 ${requestedPage} 页提取页面`,
            });
            continue;
          }
          const pdfParams: ImageAnalysisInput = {
            ...params,
            action: 'full',
            inputPath: pages[0].imagePath,
          };
          const pageResult = await this.handleFull(pdfParams);
          if (
            pageResult.success &&
            pageResult.data &&
            typeof pageResult.data === 'object'
          ) {
            pageResults.push({
              page: requestedPage,
              ...(pageResult.data as Record<string, unknown>),
            });
            if (pageResult.output) {
              outputs.push(
                `--- PDF Page ${requestedPage} ---`,
                pageResult.output
              );
            }
          } else {
            failedPages.push({
              page: requestedPage,
              error: pageResult.error || '页面分析失败',
            });
          }
        } catch (error) {
          failedPages.push({
            page: requestedPage,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (pageResults.length === 0) {
        return {
          success: false,
          failureKind: 'tool_error',
          error: failedPages
            .map((f) => `第 ${f.page} 页：${f.error}`)
            .join('；'),
        };
      }

      if (
        requestedPages.length === 1 &&
        pageResults.length === 1 &&
        failedPages.length === 0
      ) {
        const { page: _page, ...singleData } = pageResults[0];
        void _page;
        return {
          success: true,
          data: singleData,
          output: outputs.join('\n'),
        };
      }

      const failedOutput = failedPages.length
        ? [
            '',
            '--- Failed Pages ---',
            ...failedPages.map((f) => `Page ${f.page}: ${f.error}`),
          ]
        : [];
      return {
        success: true,
        data: {
          pdfPages: pageResults,
          ...(failedPages.length > 0 ? { pdfFailedPages: failedPages } : {}),
        },
        output: [...outputs, ...failedOutput].join('\n'),
      };
    } catch (error) {
      return {
        success: false,
        error: `PDF input processing failed: ${(error as Error).message}`,
      };
    }
  }
}

export function createImageAnalysisTool(): ImageAnalysisTool {
  return new ImageAnalysisTool();
}
