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
import { normalizeVisionImage } from '@openliri/infra/media/image/visionImageNormalizer';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import { imageSanitizationPolicy } from '@openliri/infra/security';
import { analyzeImageColors } from '@openliri/infra/media/image/imageColorAnalysis';
import type { ImageColorAnalysis } from '@openliri/infra/media/image/imageColorAnalysis';
import { resolveTempDir } from '@openliri/infra/environment';
import { randomUUID } from 'crypto';
import { KnowledgeBaseWriter } from '@openliri/knowledge';
import { resolveReadablePath } from './MediaPathGuard';
// 2026-12-10（S5 期 4）：Python 桥簇随媒体侧车迁入工具运行时包
import { WorkerGuard } from '@openliri/tool-runtime/python/WorkerGuard';
import { imageDownloader } from './ImageDownloader';
import { isMediaSidecarEnabled } from '@openliri/tool-runtime/sidecar/mediaSidecarLifecycle';
import {
  createL2WorkerJobPort,
  createL2WorkerPort,
  isMediaSidecarJobEnabled,
  type L2WorkerJobPort,
  type L2WorkerPort,
} from '@openliri/tool-runtime/sidecar/SidecarMediaAnalyzer';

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
  | 'pdf';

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
 * OCR 结果
 */
export interface OcrResult {
  text: string;
  confidence: number;
  blocks: Array<{
    text: string;
    confidence: number;
    bbox: number[][];
  }>;
  language: string;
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

/** L2 分析 WorkerGuard（懒加载单例） */
let l2WorkerGuard: WorkerGuard | null = null;

/** 媒体侧车 L2 分析端口（`TOOL_SIDECAR_MEDIA` 开时使用；懒加载单例） */
let l2SidecarWorker: L2WorkerPort | null = null;

/** 媒体侧车 L2 **作业模式**端口（`TOOL_SIDECAR_MEDIA && TOOL_JOB_SUSPEND` 双开时使用；懒加载单例） */
let l2SidecarJobWorker: L2WorkerJobPort | null = null;

/**
 * L2 模型调用的**默认超时**（2026-12-13 真机实证）。
 *
 * 30s 对**首次调用**不够：easyocr 首跑要下载并加载检测/识别模型 —— 真机日志里
 * worker 刚打印 `Downloading detection model, please wait…`，请求就被 30s 超时打断，
 * 上层只能判 `env_unavailable`（把「模型还没下载完」误报成「本机不可用」）。
 * knowledge 侧扫描件 OCR 早已用 5min（`PdfOcrExtractor.OCR_REQUEST_TIMEOUT_MS`），这里同源。
 *
 * 正常调用仍是毫秒级返回；这段预算只对「首跑加载 / 大图推理」有意义。
 */
export const L2_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * L2 分析**单一收口**（T1-2② C₂，2026-10-13）：
 *  - `TOOL_SIDECAR_MEDIA && TOOL_JOB_SUSPEND` **双开** ⇒ **作业模式**（提交 → 挂起 → 完成 → 续跑）；
 *  - 否则 ⇒ **既有路径**（`WorkerGuard` / 同步侧车端口），与本改动前**逐字等价**（零行为变更）。
 *
 * @param timeoutMs 同步路径的请求超时（作业模式自带挂起等待，不用超时）；缺省 {@link L2_DEFAULT_TIMEOUT_MS}
 * @returns `null` = L2 不可用（内置 Python worker 熔断）⇒ 调用方按**既有语义**降级 L3；
 *          侧车（同步 / 作业）不可用或未覆盖 ⇒ **抛错**（fail-closed，**不**回落 `WorkerGuard`）。
 */
export async function l2Analyze<T>(
  method: string,
  params: Record<string, unknown>,
  sessionId: string | undefined,
  timeoutMs: number = L2_DEFAULT_TIMEOUT_MS
): Promise<T | null> {
  if (isMediaSidecarJobEnabled()) {
    // 作业模式**必须**能定位会话（否则无法登记作业挂起）⇒ 缺失时 **fail-closed 抛错**
    // （**不**静默退回同步路径：那会造成"同一工具两条隐性轨道"，正是 spec §2 反目标）
    if (!sessionId) {
      throw new Error(
        '媒体侧车作业模式需要 sessionId（当前 ToolUseContext 未提供）⇒ 无法登记作业挂起'
      );
    }
    l2SidecarJobWorker ??= createL2WorkerJobPort();
    return l2SidecarJobWorker.requestJobResult<T>(method, params, {
      sessionId,
    });
  }
  const guard = getL2WorkerGuard();
  if (!guard) return null;
  return guard.requestResult<T>(method, params, timeoutMs);
}

/**
 * Python worker 的**环境层**失败码（2026-11-28，真机 `session_mwz477wj251057474e`）。
 *
 * 现场：`analyze.l2.ocr` 因本机没装 `easyocr` 抛错（worker 侧 `code=MODEL_NOT_INSTALLED`），
 * 降级 L3 也失败后按通用失败返回 ⇒ 计入 `consecutiveInvalidTurns`（模型没错，是本机缺依赖）。
 * 这里只认**结构化 code**（CS02：不解析错误文案），由 `WorkerGuard.PythonWorkerRpcError` 携带。
 */
const ENV_RPC_FAILURE_CODES: ReadonlySet<string> = new Set([
  'MODEL_NOT_INSTALLED',
  // worker 进程不可用 / 未就绪（同属环境事实；本次未观测到，纳入以防同类误判）
  'PYTHON_UNAVAILABLE',
  'WORKER_NOT_READY',
]);

/** 从（鸭子类型的）RPC 错误取 env 失败分型；非环境类 ⇒ `undefined`（导出供同类工具/单测复用） */
export function envFailureKindOf(
  error: unknown
): 'env_unavailable' | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && ENV_RPC_FAILURE_CODES.has(code)
    ? 'env_unavailable'
    : undefined;
}

/**
 * 本机 L2 媒体识别通道是否**可达**（2026-12-13，供 `doc_inspect` 的 `engines.localOcr`）。
 *
 * 语义边界（如实）：返回 `true` 只说明「worker 通道存在」，**不代表** easyocr 已安装 ——
 * 是否真的能识别只有发起请求时才知道，失败会由调用方按 `env_unavailable` 如实归因。
 * 不发起推理、不阻塞（`WorkerGuard` 构造是懒加载，python 进程在首次请求时才拉起）。
 */
export function isLocalOcrAvailable(): boolean {
  if (isMediaSidecarEnabled() || isMediaSidecarJobEnabled()) return true;
  return getL2WorkerGuard() !== null;
}

/**
 * B2（2026-12-06）：视觉分析结果是否**空**（非字符串 / 空白串）。
 * 导出供单测锁定「空描述不得当成功」的判据。
 */
export function isEmptyVisionDescription(description: unknown): boolean {
  return typeof description !== 'string' || description.trim().length === 0;
}

/**
 * 获取 L2 分析端口
 *
 * · `TOOL_SIDECAR_MEDIA` 关（默认）⇒ 既有 `WorkerGuard` 路径（与本改动前**逐字等价**，零行为变更）；
 * · 开 ⇒ 经**受管媒体侧车**（`media.analyze`）；侧车不可用/未覆盖 ⇒ fail-closed 抛错（不回落 WorkerGuard）。
 *
 * Python 进程不可用时返回 null，调用方应降级到 L3（开关关路径维持既有语义）。
 */
function getL2WorkerGuard(): L2WorkerPort | null {
  if (isMediaSidecarEnabled()) {
    l2SidecarWorker ??= createL2WorkerPort();
    return l2SidecarWorker;
  }
  if (l2WorkerGuard?.isCircuitOpen()) {
    return null;
  }
  if (!l2WorkerGuard) {
    l2WorkerGuard = new WorkerGuard({
      maxRestarts: 5,
      restartDelayBaseMs: 1000,
      circuitBreaker: true,
      healthCheckIntervalMs: 30000,
    });
  }
  return l2WorkerGuard;
}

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
      ],
      description: 'Analysis action to perform',
      required: true,
    },
    {
      name: 'inputPath',
      type: 'string',
      description: 'Path to the input image file',
      required: true,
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
  ];

  async execute(input: unknown, context: ToolUseContext): Promise<ToolResult> {
    try {
      const params: ImageAnalysisInput = { ...(input as ImageAnalysisInput) };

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
        if (/^https?:\/\//i.test(params.comparePath)) {
          return {
            failureKind: 'tool_error',
            success: false,
            error: 'comparePath 暂不支持 URL，请先下载到本地再比较',
          };
        }
        const safeCompare = resolveReadablePath(params.comparePath);
        if (!safeCompare.valid) {
          logger.warn('ImageAnalysisTool · comparePath 路径不安全', {
            comparePath: params.comparePath,
            error: safeCompare.error,
          });
          return {
            failureKind: 'tool_error',
            success: false,
            error: safeCompare.error,
          };
        }
        if (
          !fs.existsSync(safeCompare.path!) ||
          !fs.statSync(safeCompare.path!).isFile()
        ) {
          return {
            failureKind: 'not_found',
            success: false,
            error: `Compare file not found: ${params.comparePath}`,
          };
        }
        params.comparePath = safeCompare.path!;
        const compareBuffer = fs.readFileSync(params.comparePath);
        const compareExt = path
          .extname(params.comparePath)
          .slice(1)
          .toLowerCase();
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
            comparePath: params.comparePath,
            warnings: compareSanitize.warnings,
          });
          return {
            failureKind: 'tool_error',
            success: false,
            error: `Compare image failed security check: ${compareSanitize.warnings.join(', ')}`,
          };
        }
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
   * 准备云端视觉输入：SVG 先栅格化为 PNG（写临时目录，返回 cleanup）。
   *
   * 原始 SVG 可能携带脚本/外部实体（安全策略禁止 `image/svg+xml` 外发）⇒ 转换失败时
   * 不得退回把原始 SVG 字节交给云端视觉模型，必须如实失败。
   */
  private async prepareCloudVisionInput(filePath: string): Promise<{
    ok: boolean;
    path: string;
    cleanup?: () => void;
    error?: string;
  }> {
    if (!filePath.toLowerCase().endsWith('.svg')) {
      return { ok: true, path: filePath };
    }
    try {
      const pngPath = path.join(
        resolveTempDir(),
        `vision-svg-${randomUUID()}.png`
      );
      fs.mkdirSync(path.dirname(pngPath), { recursive: true });
      // 2026-11-21（C5）：复用 infra 单例（不再自建 ImageProcessor）
      const convertResult = await imageProcessor.convert(
        filePath,
        pngPath,
        'png'
      );
      if (convertResult.success) {
        logger.info('SVG → PNG 转换成功，使用 PNG 进行视觉分析', {
          svg: filePath,
          png: pngPath,
        });
        return {
          ok: true,
          path: pngPath,
          cleanup: () => {
            try {
              fs.rmSync(pngPath, { force: true });
            } catch {
              /* @ignore-catch — 清理临时转换文件失败不覆盖原始分析结果 */
            }
          },
        };
      }
      logger.warn('SVG → PNG 转换失败，拒绝上传原始 SVG', {
        svg: filePath,
        error: convertResult.error,
      });
      return {
        ok: false,
        path: filePath,
        error:
          'SVG 转 PNG 失败（不直接上传原始 SVG 进行云端视觉分析）：' +
          (convertResult.error || '转换失败'),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn('SVG → PNG 转换异常，拒绝上传原始 SVG', {
        svg: filePath,
        error: reason,
      });
      return {
        ok: false,
        path: filePath,
        error:
          'SVG 转 PNG 失败（不直接上传原始 SVG 进行云端视觉分析）：' + reason,
      };
    }
  }

  /**
   * 云端视觉识别入口（供同包其他工具复用，如 `media_pdf_extract` 的 `mode=vision`）。
   *
   * 复用既有的 UUID 路由链路（任务分工 → 供应商 → `analyzeImage`），**不复制**实现；
   * 与本类 `execute` 的区别：不写知识库、不构造工具结果信封。
   * `purpose='ocr'` 走 OCR 任务路由（未配置 OCR 时链路内已降级到 vision）。
   * 统一处理 SVG 栅格化（失败不上传原始 SVG）与空描述守卫。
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
    const prepared = await this.prepareCloudVisionInput(filePath);
    if (!prepared.ok) {
      return {
        success: false,
        description: '',
        error: prepared.error,
      };
    }
    try {
      const result = await this.doVisionAnalysis(
        prepared.path,
        prompt,
        purpose === 'ocr' ? RouteKey.IMAGE_OCR : RouteKey.IMAGE_ANALYZE
      );
      // B2（跨入口统一）：PDF 抽取/视频分析/OCR 降级等复用入口同样不得把空描述当成功
      if (result.success && isEmptyVisionDescription(result.description)) {
        logger.warn('ImageAnalysisTool · 视觉模型返回空结果', { filePath });
        return {
          success: false,
          description: '',
          error:
            '视觉模型返回了空结果（未产生任何描述）。' +
            '请检查「模型管理→任务分工」中"视觉识别"模型是否支持图片输入并已启用，或稍后重试。',
          durationMs: result.durationMs,
        };
      }
      return result;
    } finally {
      prepared.cleanup?.();
    }
  }

  private async doVisionAnalysis(
    filePath: string,
    prompt: string,
    route:
      | typeof RouteKey.IMAGE_ANALYZE
      | typeof RouteKey.IMAGE_OCR = RouteKey.IMAGE_ANALYZE
  ): Promise<{
    success: boolean;
    description: string;
    error?: string;
    durationMs?: number;
  }> {
    // 任务分工 → 模型唯一标识 → DB查模型记录 → 供应商ID → 供应商实例
    // 全程通过 UUID 查找，避免模型名/供应商名重复歧义
    // route 参数区分 vision 和 ocr 的任务路由
    let modelIdForError = '';
    const taskType = route === RouteKey.IMAGE_OCR ? 'ocr' : 'vision';
    // OCR 降级时 actualTaskType 会变为 'vision'，影响后续路由解析
    let actualTaskType: string = taskType;
    let provider: AIProvider | undefined = undefined;

    try {
      const tasks = getAiModelCatalogPort().getTaskModelMap();

      // OCR 降级策略：OCR 未配置时回退到识图(vision)模型
      let modelUuid: string | undefined;
      if (taskType === 'ocr') {
        modelUuid = tasks['ocr'] || tasks['vision'];
        if (modelUuid && !tasks['ocr']) {
          actualTaskType = 'vision';
          logger.info('ImageAnalysisTool · OCR 任务未配置，降级使用识图模型');
        }
      } else {
        modelUuid = tasks['vision'];
      }

      if (!modelUuid) {
        const taskLabel = taskType === 'ocr' ? 'OCR/识图' : '视觉识别';
        // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
        return {
          success: false,
          description: '',
          error: `任务分工中未配置"${taskLabel}"模型。请在「模型管理→任务分工」中为"${taskLabel}"任务指定一个支持图片分析的模型。`,
        };
      }
      modelIdForError = modelUuid;

      // 通过模型 UUID 从 DB 获取完整记录（含 providerId）；modelId 兜底解析
      // 2026-11-07 真机：`PUT /v1/models/tasks` 的校验**兼容存 modelId**（`deepseek-v4-flash`），
      // 但本工具此前只按 UUID 查 ⇒ 存 modelId 时运行期报「在数据库中不存在」，配置"可保存但不可用"。
      const record = await getAiModelCatalogPort().getModelRecord(modelUuid);
      if (!record) {
        // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
        return {
          success: false,
          description: '',
          error: `任务分工中指定的模型「${modelUuid}」在数据库中不存在。请检查模型是否已被删除，或重新配置「模型管理→任务分工」。`,
        };
      }

      // 通过 providerId（供应商 UUID）从 ProviderRegistry 获取供应商实例
      // DB 中的 providerId 是原始 UUID，Registry 中的 key 是 "db:${uuid}" 格式
      const providerId = record.providerId;
      if (!providerId) {
        // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
        return {
          success: false,
          description: '',
          error: `模型「${modelUuid}」未关联供应商。请在「模型管理」中为该模型设置正确的供应商。`,
        };
      }

      try {
        const registryId =
          getAiModelCatalogPort().resolveProviderRegistryId(providerId) ||
          `db:${providerId}`;
        provider = getAiRuntimePort().providerRegistry.get(registryId);
      } catch (err) {
        // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
        return {
          success: false,
          description: '',
          error: `模型「${modelUuid}」关联的供应商「${providerId}」未注册到运行时。请检查该供应商是否已正确配置 API Key 并启用。`,
        };
      }
    } catch (err) {
      // UUID 链路失败，记录详细错误后直接返回，不绕行其他供应商
      await handleError(err, {
        module: 'tools:imageAnalysis',
        action: 'UUID链路查找失败',
      });
      // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
      return {
        success: false,
        description: '',
        error:
          `任务分工查询失败：${err instanceof Error ? err.message : String(err)}。` +
          '请检查「模型管理→任务分工」中的配置是否正确，并确保对应的供应商已启用。',
      };
    }

    if (!provider?.analyzeImage) {
      // @tool-failure-exempt 中间结果（{success,description,error}）；ToolResult 信封在 handleVision 归因
      return {
        success: false,
        description: '',
        error:
          `任务分工中"视觉识别"指定的模型「${modelIdForError}」对应的供应商不支持图片分析。` +
          '请在「模型管理→任务分工」中将"视觉识别"任务重新配置为支持视觉能力的模型（如 OpenAI GPT-4V 或 Google Gemini），' +
          '并确保该供应商已正确配置 API Key 且已启用。',
      };
    }

    // DB 同步的 provider.id 形如 `db:<uuid>`，不是 providerType（如 'deepseek'）；
    // 直接拿它查映射表必然落空 ⇒ 经注册表反查真实类型，反查不可用时保留旧回退。
    const providerType =
      getAiRuntimePort().providerRegistry.getProviderTypeById?.(provider.id) ??
      (provider.id.startsWith('db:') ? provider.id.slice(3) : provider.id);

    const imageStat = fs.statSync(filePath);
    const imageBuffer = fs.readFileSync(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const formatResult = imageFormatDetector.detectFormat(imageBuffer);
    const mimeType =
      formatResult?.mimeType || (ext ? `image/${ext}` : 'image/png');

    // P1-3（参考 DSH attachment 规范化）：视觉请求前按 provider 视觉 token 网格/统一预算
    // 确定性降采样（DeepSeek 走公开 1024 token 网格；其它供应商走长边/像素上限），
    // 同文件重复调用命中变体缓存（path+mtime+size）。
    const normalized = await normalizeVisionImage(imageBuffer, mimeType, {
      providerType,
      cacheKey: `${filePath}|${imageStat.mtimeMs}|${imageStat.size}|${providerType}`,
    });
    const finalBuffer = normalized.buffer;
    const finalMimeType = normalized.mimeType;

    // 通过 record.providerMappings 获取供应商专用的 API 模型名
    // OCR 降级到 vision 时，使用 vision 路由而非 ocr 路由
    let apiModel = modelIdForError;
    {
      const resolveRoute =
        actualTaskType === 'vision' && route === RouteKey.IMAGE_OCR
          ? ('vision' as const)
          : (taskType as 'vision' | 'ocr');
      try {
        const mapped = getAiModelCatalogPort().resolveMappedModel(
          resolveRoute,
          providerType
        );
        if (mapped) apiModel = mapped;
      } catch (err) {
        // 映射失败，使用 modelIdForError 兜底
      }
    }

    return provider.analyzeImage({
      imageBuffer: finalBuffer,
      mimeType: finalMimeType,
      prompt,
      model: apiModel,
    });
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
        const viewBoxMatch = svgContent.match(/viewBox=["']([^"']+)["']/i);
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
          const wMatch = svgContent.match(
            /width=["'](\d+(?:\.\d+)?)(?:px|em|%)?["']/i
          );
          const hMatch = svgContent.match(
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
      } catch (err) {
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
    const isSquare = w > 0 && h > 0 && Math.abs(w - h) / Math.max(w, h) < 0.05;
    const isLandscape = w > h,
      isPortrait = h > w;
    let sizeCategory: ContentAnalysis['sizeCategory'] = 'medium';
    const maxDim = Math.max(w, h);
    if (maxDim > 0 && maxDim <= 64) sizeCategory = 'icon';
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
    const sameDimensions =
      metaA.width === metaB.width && metaA.height === metaB.height;
    const sameFormat = metaA.format === metaB.format;
    const sizeRatio = metaB.fileSize > 0 ? metaA.fileSize / metaB.fileSize : 0;
    let dimensionDiff = '';
    if (metaA.width && metaB.width && metaA.height && metaB.height) {
      if (!sameDimensions) {
        dimensionDiff = `${metaA.width}x${metaA.height} (${metaA.width * metaA.height} px) vs ${metaB.width}x${metaB.height} (${metaB.width * metaB.height} px)`;
      }
    } else {
      dimensionDiff = 'Dimensions unknown for one or both images';
    }
    const aspectRatioDiff =
      metaA.aspectRatio && metaB.aspectRatio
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
      const response = await l2Analyze<{ masks?: string[]; scores?: number[] }>(
        'sam_segment',
        { image_path: params.inputPath },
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
        output: `SAM 分割完成，生成 ${maskCount} 个 mask`,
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
   * PDF 输入处理（P1-2）
   * 提取 PDF 页面为图片后，对首页执行默认分析
   */
  private async handlePdfInput(
    params: ImageAnalysisInput
  ): Promise<ToolResult> {
    try {
      const { extractPdfPages } =
        await import('@openliri/infra/media/pdf/PdfPageExtractor');
      const pages = await extractPdfPages(params.inputPath, {
        startPage: 1,
        endPage: 1,
      });

      if (pages.length === 0) {
        return { success: false, error: '无法从 PDF 提取页面' };
      }

      // 对首页执行分析
      const pdfParams: ImageAnalysisInput = {
        ...params,
        action: 'full',
        inputPath: pages[0].imagePath,
      };

      return this.handleFull(pdfParams);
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
