import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  IMAGE_GENERATION_COUNT_MAX,
  IMAGE_GENERATION_COUNT_MIN,
} from '@shared/constants/imageGeneration';
/**
 * ImageGenerateTool
 * AI 图片生成工具 — 多后端 Provider + fallback 链架构
 *
 * 支持 Provider:
 *   - OpenAI DALL-E 3 (默认)
 *   - Stability AI Ultra
 *   - SD WebUI (本地)
 *   - Replicate Flux
 *
 * Fallback 链：按启用顺序依次尝试，全部失败返回聚合错误
 * 缓存：prompt 精确匹配 + 归一化，TTL 默认 1 小时
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error/handleError';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import { imageSanitizationPolicy } from '@openliri/infra/security';
import { resolveOutputDir } from '@openliri/infra/environment';
import { registerGeneratedMedia } from '@openliri/service/services/file/registerMediaFile';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';
import { ImageGenerationRouter } from './ImageGenerationRouter';
import { classifyImageGenerationFailure } from './failureKind';
import type { CostRecord } from './types';
import { RegistryImageProvider } from './providers/RegistryImageProvider';
import { ImageUrlHelper } from '../ImageUrlHelper';
import { getImageSafetyFilter } from './ImageSafetyFilter';

const logger = getLogger('tools:imageGenerate');

export interface ImageGenerateParams {
  prompt: string;
  /** 生图模型名（由模型管理驱动，不填则从 modelRouter 解析） */
  model?: string;
  negativePrompt?: string;
  /** 图片尺寸，如 "1024x1024"。Provider 决定支持的尺寸 */
  size?: string;
  /**
   * 纵横比，如 "1:1" | "16:9" | "9:16"（优先级高于 size）。
   *
   * B2（2026-12-06）：此前 schema 声明了该参数但**接口/转发都缺失** ⇒ 静默丢弃。
   */
  aspectRatio?: string;
  /** DALL-E 专用：图片质量 */
  quality?: 'standard' | 'hd';
  /** DALL-E 专用：图片风格 */
  style?: 'vivid' | 'natural';
  n?: number;
  format?: 'png' | 'jpeg' | 'webp';
  /** 指定 Provider 类型（跳过 fallback 链），兼容旧调用方式 */
  provider?: 'openai' | 'stability' | 'sdwebui' | 'replicate';
}

export interface GeneratedImage {
  url: string;
  alt: string;
  size: string;
  format: string;
  provider: string;
  seed?: number;
  /** FileRegistry 注册后的本地文件 ID */
  fileId?: string;
  /** 本地持久化虚拟 URL（/v1/images/static/...），供前端显示 */
  localUrl?: string;
  /** 完整文件系统路径，供后续工具（如 image_analysis）直接读取 */
  filePath?: string;
}

/**
 * B2（2026-12-06，INV-EC-O2）：空产出的**如实归因**（导出供单测）。
 *
 * 此前无论"Provider 没返回图"还是"URL 全空"，都报
 * `All generated images failed security checks` —— 把"通道/返回无效"误报成"安全检查拦截"。
 */
export function describeEmptyImageOutcome(params: {
  returnedCount: number;
  invalidUrlCount: number;
  provider: string;
}): string {
  if (params.invalidUrlCount > 0) {
    return (
      `Provider「${params.provider}」返回了 ${params.returnedCount} 张图片，但 URL 均为空或无效` +
      '（未进入内容安全检查）。请稍后重试或更换生图模型。'
    );
  }
  return (
    `Provider「${params.provider}」未返回任何图片。` +
    '请检查该生图模型/供应商是否可用，或更换模型后重试。'
  );
}

/**
 * U-03（2026-10-19）：`image_generate` 的**模型可见出参结构**（JSON Schema）。
 *
 * 成功分支：images / params / model / durationMs / usedProvider / costBreakdown /
 * totalCostUsd / costEstimates；全部 Provider 失败分支只有
 * costBreakdown / totalCostUsd / providerErrors ⇒ 仅这两项为必填。
 */
const IMAGE_GENERATE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    images: {
      type: 'array',
      description: '生成的图片列表（成功分支）',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Provider 返回的原始图片地址' },
          alt: { type: 'string', description: '图片描述（prompt 截断）' },
          size: { type: 'string', description: '图片尺寸，如 1024x1024' },
          format: { type: 'string', description: '图片格式（png/jpeg/webp）' },
          provider: { type: 'string', description: '实际生成该图的 Provider' },
          seed: {
            type: 'number',
            description: '随机种子（Provider 支持时返回）',
          },
          fileId: {
            type: 'string',
            description: '本地媒体库文件 ID（注册成功时返回）',
          },
          localUrl: {
            type: 'string',
            description: '本地持久化地址，供前端展示',
          },
          filePath: {
            type: 'string',
            description: '本地完整路径，供后续工具（如 image_analysis）读取',
          },
        },
        required: ['url', 'alt', 'size', 'format', 'provider'],
      },
    },
    params: {
      type: 'object',
      description: '入参回显（实际生效的生成参数）',
      properties: {
        prompt: { type: 'string', description: '生成提示词' },
        model: { type: 'string', description: '生图模型名' },
        negativePrompt: { type: 'string', description: '反向提示词' },
        size: { type: 'string', description: '图片尺寸' },
        quality: {
          type: 'string',
          enum: ['standard', 'hd'],
          description: '图片质量（DALL-E 专用）',
        },
        style: {
          type: 'string',
          enum: ['vivid', 'natural'],
          description: '图片风格（DALL-E 专用）',
        },
        n: { type: 'number', description: '生成张数' },
        format: {
          type: 'string',
          enum: ['png', 'jpeg', 'webp'],
          description: '输出格式',
        },
        provider: {
          type: 'string',
          description: '指定的 Provider（跳过 fallback 链时回显）',
        },
      },
      required: ['prompt'],
    },
    model: { type: 'string', description: '实际使用的模型名' },
    durationMs: { type: 'number', description: '生成耗时（毫秒）' },
    usedProvider: { type: 'string', description: '最终成功的 Provider' },
    costBreakdown: {
      type: 'array',
      description: '各 Provider 的尝试成本记录',
      items: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Provider 名称' },
          status: {
            type: 'string',
            enum: ['success', 'failed'],
            description: '该次尝试结果',
          },
          estimatedCostUsd: {
            type: 'number',
            description: '估算成本（美元）',
          },
          latencyMs: { type: 'number', description: '该次尝试耗时（毫秒）' },
        },
        required: ['provider', 'status', 'estimatedCostUsd', 'latencyMs'],
      },
    },
    totalCostUsd: { type: 'number', description: '本次总成本（美元）' },
    costEstimates: {
      type: 'array',
      description: '生成前的费用估算（按 Provider）',
      items: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Provider 名称' },
          estimatedUsd: { type: 'number', description: '估算费用（美元）' },
          currency: { type: 'string', enum: ['USD'], description: '币种' },
          confidence: {
            type: 'string',
            enum: ['exact', 'approximate'],
            description: '估算置信度',
          },
          breakdown: { type: 'string', description: '费用拆分说明（可选）' },
        },
        required: ['provider', 'estimatedUsd', 'currency', 'confidence'],
      },
    },
    providerErrors: {
      type: 'array',
      items: { type: 'string' },
      description: '失败分支：本次尝试过的 Provider 名称列表',
    },
  },
  required: ['costBreakdown', 'totalCostUsd'],
};

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：把 `aspectRatio` 归一化为**显式 size**。
 *
 * 现场：`aspectRatio:"9:16"` 被 provider 完全忽略，返回 1024×1024 方形；工具回执 success，
 * 两张图作废。接口文档写的是"aspectRatio 优先于 size"，但 provider 适配层没人实现它。
 *
 * 口径（provider 无关）：以 1024×1024 面积等比计算，宽高各自对齐到 64 的倍数，
 * 再由宽反推高以保证比例；无 aspectRatio 时原样返回 size（不臆造）。
 * 例：9:16 ⇒ 768x1344（真机最终成功的尺寸）；16:9 ⇒ 1344x768；4:3 ⇒ 1152x896。
 */
export function normalizeImageSize(params: {
  aspectRatio?: string;
  size?: string;
}): string | undefined {
  const ratio = params.aspectRatio?.trim();
  if (!ratio) return params.size;
  const m = /^(\d+)\s*:\s*(\d+)$/.exec(ratio);
  if (!m) return params.size;
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  if (!(rw > 0) || !(rh > 0)) return params.size;
  const AREA = 1024 * 1024;
  const snap = (n: number) => Math.max(64, Math.round(n / 64) * 64);
  const width = snap(Math.sqrt((AREA * rw) / rh));
  const height = snap((width * rh) / rw);
  return `${width}x${height}`;
}

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：生图尺寸**像素上限预检**（纯函数）。
 *
 * 现场：`size:"1088x1920"` = 2,088,960 像素，超过供应商上限 2,073,600 ⇒ 服务端 400，
 * 白跑一次（可能已计费）。现在在调用前用模型配置的 `maxPixels` 拦截。
 *
 * 返回 `null` ⇒ 未超限 / 未配置 / 尺寸不可解析（不臆造上限）。
 */
export function describePixelLimitViolation(params: {
  size: string;
  maxPixels: number;
  model: string;
}): string | null {
  const m = /^(\d+)\s*x\s*(\d+)$/i.exec(params.size.trim());
  if (!m) return null;
  const pixels = Number(m[1]) * Number(m[2]);
  if (!(params.maxPixels > 0) || pixels <= params.maxPixels) return null;
  return (
    `请求尺寸 ${params.size}（${pixels} 像素）超过模型「${params.model}」的上限 ` +
    `${params.maxPixels} 像素，已取消本次生成。` +
    '请改用更小的 size 或 aspectRatio；上限可在「模型管理」中为生图模型配置。'
  );
}

export interface TopUpImageItem {
  url: string;
  provider: string;
}

/**
 * 2026-12-06：`n` 不足时**是否自动补足**（默认关闭）。
 *
 * 自动补足会发起额外生成请求并产生费用，因此必须显式开启：
 * 环境变量 `IMAGE_GEN_AUTO_TOPUP=true`。
 * 关闭时行为 = 如实回显「请求 N 张、实际 M 张」，不追加请求。
 */
export function isImageAutoTopUpEnabled(): boolean {
  return getRuntimeConfig<string>('tools.imageGenAutoTopup') === 'true';
}

/**
 * 应用层注入的「模型像素上限」读取器。
 *
 * 为什么用注入：packages 不得反向依赖 `app/src`（`lint:package-independence`），
 * 而 `model_registry.max_pixels` 的读取属于应用层（`@modules/ai`）。
 */
export type ImageMaxPixelsResolver = (
  modelRef: string | undefined
) => Promise<{ maxPixels: number; label: string } | null>;

export interface TopUpGenerationResult {
  success: boolean;
  error?: string;
  items: TopUpImageItem[];
}

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：`n` 不足时**自动补足**。
 *
 * 现场：模型请求 `n:2`，Provider 只返回 1 张，工具仍报 success ⇒ 用户少拿到图。
 * 口径：
 * - 仅当实际有效图数 < 请求数时补足，每次以**剩余张数**为 `n` 重新请求；
 * - 每次只要拿到 ≥1 张有效图就继续（因此最多 `requested - already` 次，不会无限重试）；
 * - 任一次失败 / 0 张即停止，并把真实原因带回（不隐藏、不谎报成功）。
 *
 * 纯编排函数（无 I/O），调用方注入 `generate` 以便单测。
 */
export async function topUpMissingImages(params: {
  requested: number;
  already: number;
  generate: (n: number) => Promise<TopUpGenerationResult>;
}): Promise<{
  items: TopUpImageItem[];
  attempts: number;
  failure?: string;
}> {
  const items: TopUpImageItem[] = [];
  const maxAttempts = Math.max(0, params.requested - params.already);
  let attempts = 0;
  let failure: string | undefined;
  while (
    params.already + items.length < params.requested &&
    attempts < maxAttempts
  ) {
    attempts += 1;
    const remaining = params.requested - params.already - items.length;
    try {
      const attempt = await params.generate(remaining);
      if (!attempt.success) {
        failure = attempt.error?.trim() || '补足请求失败';
        break;
      }
      if (attempt.items.length === 0) {
        failure = '供应商未返回可用图片';
        break;
      }
      items.push(...attempt.items);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      break;
    }
  }
  return {
    items,
    attempts,
    ...(failure !== undefined ? { failure } : {}),
  };
}

export class ImageGenerateTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.image_generate;

  /** 应用层注入（见 `ImageMaxPixelsResolver`）；未注入 ⇒ 不做像素预检 */
  private static maxPixelsResolver: ImageMaxPixelsResolver | null = null;

  /** 由应用启动接线调用（幂等；传 null 可卸载） */
  static setMaxPixelsResolver(resolver: ImageMaxPixelsResolver | null): void {
    ImageGenerateTool.maxPixelsResolver = resolver;
  }

  description =
    'Generate AI images from text descriptions (prompts). Use this when the user ' +
    'asks to create, draw, or generate an image. Supports multiple aspect ratios, ' +
    'quality levels, and output formats. Returns file paths of generated images.';

  /** U-03（2026-10-19）：模型可见出参结构（含 images/params/cost 明细） */
  override outputJsonSchema = IMAGE_GENERATE_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'prompt',
      type: 'string',
      description: 'Text description of the image to generate',
      required: true,
    },
    {
      name: 'model',
      type: 'string',
      description:
        'Image generation model name. Auto-resolved from modelRouter if empty.',
      required: false,
    },
    {
      name: 'negativePrompt',
      type: 'string',
      description: 'What to avoid in the generated image',
      required: false,
    },
    {
      name: 'size',
      type: 'string',
      description:
        'Image dimensions (e.g. "1024x1024"). Provider decides supported values.',
      required: false,
      default: '1024x1024',
    },
    {
      name: 'aspectRatio',
      type: 'string',
      description:
        'Aspect ratio (e.g. "1:1", "16:9", "9:16", "4:3", "3:2"). Priority over size.',
      required: false,
    },
    {
      name: 'quality',
      type: 'string',
      enum: ['standard', 'hd'],
      description: 'Image quality (DALL-E only)',
      required: false,
      default: 'standard',
    },
    {
      name: 'style',
      type: 'string',
      enum: ['vivid', 'natural'],
      description: 'Image style (DALL-E only)',
      required: false,
      default: 'vivid',
    },
    {
      name: 'n',
      type: 'number',
      // 张数契约的双端单一事实源见 `shared/constants/imageGeneration.ts`
      description:
        `Number of images to generate (` +
        `${IMAGE_GENERATION_COUNT_MIN}-${IMAGE_GENERATION_COUNT_MAX})`,
      required: false,
      default: 1,
    },
    {
      name: 'format',
      type: 'string',
      enum: ['png', 'jpeg', 'webp'],
      description: 'Output image format',
      required: false,
      default: 'png',
    },
    {
      name: 'provider',
      type: 'string',
      enum: ['openai', 'stability', 'sdwebui', 'replicate'],
      description:
        'AI provider to use. If not specified, uses the fallback chain.',
      required: false,
    },
  ];

  /** 全局 Router 实例（懒加载） */
  private static router: ImageGenerationRouter | null = null;
  /** #2404：Router 缓存创建时间与 TTL，运行期模型/Provider 变更可失效 */
  private static routerCreatedAt = 0;
  /** issue #2403：缓存 Router 对应的显式请求模型（null = 任务分工默认） */
  private static routerRequestedModel: string | null = null;
  private static readonly ROUTER_TTL = 5 * 60 * 1000;

  /** 获取 Router 实例 */
  private async getRouter(
    requestedModel?: string
  ): Promise<ImageGenerationRouter> {
    const explicitModel = requestedModel?.trim() || null;
    if (
      ImageGenerateTool.router &&
      (ImageGenerateTool.router.getProviders().length === 0 ||
        Date.now() - ImageGenerateTool.routerCreatedAt >
          ImageGenerateTool.ROUTER_TTL ||
        // issue #2403：显式 params.model 变化时重建 Router，避免路由到错误 Provider
        ImageGenerateTool.routerRequestedModel !== explicitModel)
    ) {
      logger.info(
        'ImageGenerateTool.getRouter() · Router 缓存过期/Provider 为空/模型覆盖变化，重建 Router'
      );
      ImageGenerateTool.router = null;
      ImageGenerateTool.routerCreatedAt = 0;
      ImageGenerateTool.routerRequestedModel = null;
    }

    if (!ImageGenerateTool.router) {
      logger.info('ImageGenerateTool.getRouter() · 创建 Router（模型驱动）');
      ImageGenerateTool.router = new ImageGenerationRouter();
      ImageGenerateTool.routerCreatedAt = Date.now();
      ImageGenerateTool.routerRequestedModel = explicitModel;

      try {
        const resolvedModel =
          explicitModel ||
          (await getAiRuntimePort().resolveModelRoute(RouteKey.IMAGE_GENERATE));
        if (!resolvedModel) {
          throw new AppError(
            '未配置生图模型，请在模型管理 → 任务分工中设置生图模型',
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'NO_IMAGE_MODEL_CONFIGURED'
          );
        }

        const modelRecord =
          await getAiModelCatalogPort().getModelRecord(resolvedModel);
        if (!modelRecord) {
          throw new AppError(
            `模型 "${resolvedModel}" 未在 DB 中注册`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'MODEL_NOT_FOUND'
          );
        }

        const providerRegistryId =
          getAiModelCatalogPort().resolveProviderRegistryId(
            modelRecord.providerId
          ) || modelRecord.providerId;

        let aiProvider: AIProvider;
        try {
          aiProvider =
            getAiRuntimePort().providerRegistry.get(providerRegistryId);
        } catch (err) {
          throw new AppError(
            `Provider "${modelRecord.providerId}" 未注册`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_NOT_FOUND'
          );
        }

        if (!aiProvider.generateImage) {
          throw new AppError(
            `Provider "${aiProvider.displayName}" 不支持生图`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_NO_IMAGE_SUPPORT'
          );
        }

        const realType =
          getAiRuntimePort().providerRegistry.getProviderTypeById?.(
            aiProvider.id
          );
        const normalized = (realType ?? '').toLowerCase();
        let mappedType:
          | 'openai'
          | 'stability'
          | 'sdwebui'
          | 'replicate'
          | 'fal'
          | null = null;
        if (normalized === 'openai' || normalized === 'custom')
          mappedType = 'openai';
        else if (normalized.includes('stability')) mappedType = 'stability';
        else if (normalized.includes('webui')) mappedType = 'sdwebui';
        else if (normalized === 'replicate') mappedType = 'replicate';
        else if (normalized === 'fal') mappedType = 'fal';
        else if (realType) mappedType = 'openai';

        if (!mappedType) {
          throw new AppError(
            `无法确定 Provider "${aiProvider.displayName}" 的类型`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_TYPE_UNKNOWN'
          );
        }

        ImageGenerateTool.router.setProviders([
          new RegistryImageProvider(aiProvider, mappedType),
        ]);
        logger.info('ImageGenerateTool.getRouter() · 模型匹配完成', {
          modelId: modelRecord.modelId,
          provider: aiProvider.displayName,
          mappedType,
        });
      } catch (error) {
        await handleError(error, {
          module: 'tools:imageGenerate',
          action: '创建Router失败',
        });
        ImageGenerateTool.router = null;
        ImageGenerateTool.routerCreatedAt = 0;
        ImageGenerateTool.routerRequestedModel = null;
        throw error;
      }
    }
    return ImageGenerateTool.router;
  }

  async execute(input: any, _context: ToolUseContext): Promise<ToolResult> {
    const params = input as ImageGenerateParams;
    logger.info('ImageGenerateTool.execute() 入口', {
      prompt: params.prompt?.slice(0, 80),
      provider: params.provider ?? 'auto',
      size: params.size ?? '1024x1024',
      n: params.n ?? 1,
      hasPrompt: !!params.prompt,
    });

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('image.generate', {
      'tool.name': this.name,
      'image.prompt_length': params.prompt?.length ?? 0,
      'image.count': params.n ?? 1,
      'image.size': params.size ?? '1024x1024',
      'image.provider': params.provider ?? 'auto',
    });

    try {
      if (!params.prompt || typeof params.prompt !== 'string') {
        logger.warn('ImageGenerateTool · 缺少提示词');
        otel.endSpanSafe(span, SpanStatusCode.ERROR, 'missing prompt');
        return {
          success: false,
          error: 'prompt is required and must be a string',
          failureKind: 'tool_error',
        };
      }

      // Issue #1639：仅接受有限整数 number，NaN/小数/非数值不得绕过范围校验
      const rawCount: unknown = params.n ?? 1;
      const count = typeof rawCount === 'number' ? rawCount : Number.NaN;
      if (
        !Number.isInteger(count) ||
        count < IMAGE_GENERATION_COUNT_MIN ||
        count > IMAGE_GENERATION_COUNT_MAX
      ) {
        logger.warn('ImageGenerateTool · 数量超出范围', { n: count });
        otel.endSpanSafe(span, SpanStatusCode.ERROR, 'invalid count');
        return {
          success: false,
          error:
            `n must be between ${IMAGE_GENERATION_COUNT_MIN} and ` +
            `${IMAGE_GENERATION_COUNT_MAX}`,
          failureKind: 'tool_error',
        };
      }

      // 2026-12-06：调用前像素上限预检（模型级 maxPixels；未配置则跳过）
      const pixelLimitError = await this.checkPixelLimit(
        params,
        normalizeImageSize({
          aspectRatio: params.aspectRatio,
          size: params.size,
        })
      );
      if (pixelLimitError) {
        logger.warn('ImageGenerateTool · 尺寸超过模型像素上限，未发起生成', {
          size: params.size,
          aspectRatio: params.aspectRatio,
          model: params.model,
        });
        otel.endSpanSafe(span, SpanStatusCode.ERROR, 'pixel limit exceeded');
        return {
          success: false,
          error: pixelLimitError,
          failureKind: 'tool_error',
        };
      }

      // P3-1: 分辨率自动推断（参照 openclaw）
      // 如果有输入参考图且未指定 resolution，自动从图片尺寸推断
      if (!(params as any).resolution && (params as any).inputImage) {
        try {
          const { imageFormatDetector } =
            await import('@openliri/infra/media/image/ImageFormatDetector');
          const inputPath = (params as any).inputImage as string;
          if (inputPath) {
            const dims = imageFormatDetector.detectDimensions(inputPath);
            if (dims) {
              const maxSide = Math.max(dims.width, dims.height);
              const inferred =
                maxSide >= 3000 ? '4K' : maxSide >= 1500 ? '2K' : '1K';
              (params as any).resolution = inferred;
              logger.info('ImageGenerateTool · 分辨率自动推断', {
                inputSize: `${dims.width}x${dims.height}`,
                maxSide,
                inferred,
              });
            }
          }
        } catch (err) {
          // 推断失败不影响主流程
        }
      }

      // 兼容旧调用方式：指定 provider 时跳过 fallback 链，走原有 ProviderRegistry
      if (params.provider) {
        logger.info('ImageGenerateTool · 走兼容模式', {
          provider: params.provider,
        });
        const result = await this.executeWithSpecificProvider(params);
        otel.endSpanSafe(
          span,
          result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR
        );
        return result;
      }

      // 新方式：走 fallback 链
      logger.info('ImageGenerateTool · 走 Router 模式');
      const result = await this.executeWithRouter(params);
      otel.endSpanSafe(
        span,
        result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR
      );
      return result;
    } catch (error) {
      otel.endSpanSafe(
        span,
        SpanStatusCode.ERROR,
        error instanceof Error ? error.message : String(error)
      );
      await handleError(error, {
        module: 'tools:imageGenerate',
        action: 'execute',
      });
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Failed to generate image: ${errorMsg}`,
        failureKind: classifyImageGenerationFailure(errorMsg),
      };
    }
  }

  /**
   * 2026-12-06：按模型配置的 `maxPixels` 做**调用前**像素上限预检。
   *
   * 数据来源：`model_registry.max_pixels`（DB 唯一事实源；`0` = 未配置 ⇒ 不预检）。
   * 读取失败不阻断生成（本地 DB 读取异常不应让生图整体不可用），仅留痕。
   */
  private async checkPixelLimit(
    params: ImageGenerateParams,
    size?: string
  ): Promise<string | null> {
    if (!size) return null;
    const resolver = ImageGenerateTool.maxPixelsResolver;
    if (!resolver) return null;
    try {
      const ref =
        params.model ||
        (await getAiRuntimePort().resolveModelRoute(RouteKey.IMAGE_GENERATE));
      const limit = await resolver(ref);
      if (!limit || !(limit.maxPixels > 0)) return null;
      return describePixelLimitViolation({
        size,
        maxPixels: limit.maxPixels,
        model: limit.label,
      });
    } catch (err) {
      logger.warn('ImageGenerateTool · 像素上限预检读取失败（跳过）', {
        model: params.model,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * 通过新的 Router 执行图片生成（fallback 链）
   */
  private async executeWithRouter(
    params: ImageGenerateParams
  ): Promise<ToolResult> {
    const router = await this.getRouter(params.model);

    // 2026-12-06：aspectRatio → 显式 size（provider 不会消费 aspectRatio）。
    const effectiveSize = normalizeImageSize({
      aspectRatio: params.aspectRatio,
      size: params.size,
    });

    // 预先显示费用估算
    const providers = router.getProviders();
    // #2390：单个 Provider 费用估算异常隔离，不阻断实际生图
    const costEstimates = (
      await Promise.all(
        providers.map(async (p) => {
          try {
            return {
              provider: p.name,
              ...(await p.estimateCost({
                prompt: params.prompt,
                model: params.model,
                negativePrompt: params.negativePrompt,
                size: effectiveSize,
                aspectRatio: params.aspectRatio,
                quality: params.quality,
                style: params.style,
                n: params.n,
                format: params.format,
              })),
            };
          } catch (err) {
            logger.warn('ImageGenerateTool · 费用估算失败（忽略）', {
              provider: p.name,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          }
        })
      )
    ).filter(Boolean);

    logger.info('ImageGenerateTool · 开始生成 (Router 模式)', {
      prompt: params.prompt.slice(0, 80),
      providers: providers.map((p) => p.name),
      count: params.n ?? 1,
      size: effectiveSize,
    });

    const { result, costBreakdown, totalCostUsd, usedProvider } =
      await router.generate({
        prompt: params.prompt,
        model: params.model,
        negativePrompt: params.negativePrompt,
        size: effectiveSize,
        aspectRatio: params.aspectRatio,
        quality: params.quality,
        style: params.style,
        n: params.n ?? 1,
        format: params.format,
      });

    if (!result.success) {
      logger.error('ImageGenerateTool · 生成失败 (Router)', {
        error: result.error,
        costBreakdown,
      });
      const errorMessage = String(result.error ?? '');
      return {
        success: false,
        error: result.error,
        // INV-EC-O2：402 余额/配额、Provider 未配置属环境类，其余归执行异常。
        failureKind: classifyImageGenerationFailure(errorMessage),
        data: {
          costBreakdown,
          totalCostUsd,
          providerErrors: costBreakdown
            .filter((c) => c.status === 'failed')
            .map((c) => c.provider),
        },
      };
    }

    const images: GeneratedImage[] = [];
    let invalidUrlCount = 0;
    for (const img of result.data) {
      if (
        !img.url ||
        typeof img.url !== 'string' ||
        img.url.trim().length === 0
      ) {
        invalidUrlCount += 1;
        logger.warn(
          'ImageGenerateTool · 生成的图片 URL 无效（未进入安全检查）',
          {
            url: img.url,
          }
        );
        continue;
      }

      images.push({
        url: img.url,
        alt: params.prompt.slice(0, 100),
        // B2：先记请求值；落盘后若有本地文件，用**实际尺寸**覆盖（见下方注册段）
        size: effectiveSize ?? '',
        format: params.format ?? 'png',
        provider: usedProvider,
      });
    }

    if (images.length === 0) {
      // B2（2026-12-06，INV-EC-O2）：此前无论"没返回图"还是"URL 全空"，都报
      // "failed security checks" —— 归因撒谎（真机日志即如此）。改为如实归因。
      const error = describeEmptyImageOutcome({
        returnedCount: result.data.length,
        invalidUrlCount,
        provider: usedProvider,
      });
      logger.error('ImageGenerateTool · 未产出可用图片', {
        returnedCount: result.data.length,
        invalidUrlCount,
        usedProvider,
      });
      return {
        success: false,
        error,
        failureKind: 'tool_error',
      };
    }

    // 2026-12-06：`n` 不足自动补足（Provider 常忽略 n 只返回 1 张）。
    // 补足必须绕过缓存（缓存 key 不含 n，否则会拿到同一批图）。
    const requestedCount = params.n ?? 1;
    let extraCostUsd = 0;
    let extraDurationMs = 0;
    const extraCostBreakdown: CostRecord[] = [];
    const topUp: {
      items: TopUpImageItem[];
      attempts: number;
      failure?: string;
    } = isImageAutoTopUpEnabled()
      ? await topUpMissingImages({
          requested: requestedCount,
          already: images.length,
          generate: async (n) => {
            const extra = await router.generate(
              {
                prompt: params.prompt,
                model: params.model,
                negativePrompt: params.negativePrompt,
                size: effectiveSize,
                aspectRatio: params.aspectRatio,
                quality: params.quality,
                style: params.style,
                n,
                format: params.format,
              },
              { skipCache: true }
            );
            extraCostUsd += extra.totalCostUsd;
            extraDurationMs += extra.result.durationMs ?? 0;
            extraCostBreakdown.push(...extra.costBreakdown);
            if (!extra.result.success) {
              return {
                failureKind: 'tool_error',
                success: false,
                error: String(extra.result.error ?? ''),
                items: [],
              };
            }
            const items = extra.result.data
              .map((img) => img.url)
              .filter(
                (url): url is string =>
                  typeof url === 'string' && url.trim().length > 0
              )
              .map((url) => ({ url, provider: extra.usedProvider }));
            return { success: true, items };
          },
        })
      : { items: [], attempts: 0 };
    for (const item of topUp.items) {
      images.push({
        url: item.url,
        alt: params.prompt.slice(0, 100),
        size: effectiveSize ?? '',
        format: params.format ?? 'png',
        provider: item.provider,
      });
    }
    const finalCostBreakdown = [...costBreakdown, ...extraCostBreakdown];
    const finalCostUsd = totalCostUsd + extraCostUsd;
    const finalDurationMs = (result.durationMs ?? 0) + extraDurationMs;

    logger.info('ImageGenerateTool · 生成完成 (Router)', {
      count: images.length,
      usedProvider,
      model: result.model,
      durationMs: finalDurationMs,
      totalCostUsd: finalCostUsd,
      topUpAttempts: topUp.attempts,
    });

    // 同步注册生成的图片到 FileRegistry，返回本地持久化路径
    const persistedImages: GeneratedImage[] = await Promise.all(
      images.map(async (img) => {
        const fmt = img.format || 'png';
        try {
          const result = await registerGeneratedMedia(
            img.url,
            params.prompt,
            'images',
            fmt
          );
          // B2：有本地文件时以**实际像素尺寸**回显（此前回显请求值 / 硬编码 1024x1024）
          const dims = result?.savedFullPath
            ? imageProcessor.getDimensions(result.savedFullPath)
            : null;
          return {
            ...img,
            ...(dims
              ? { size: `${dims.width}x${dims.height}` }
              : { size: img.size || effectiveSize || '' }),
            fileId: result?.fileId,
            localUrl: result?.savedPath
              ? ImageUrlHelper.toDisplayUrl(result.savedPath)
              : undefined,
            filePath: result?.savedFullPath,
          };
        } catch (err) {
          logger.warn('ImageGenerateTool · 图片注册到本地失败（Router模式）', {
            error: err instanceof Error ? err.message : String(err),
            imgUrl: (img.url || '').slice(0, 200),
          });
          return img;
        }
      })
    );

    return {
      success: true,
      data: {
        images: persistedImages,
        params,
        model: result.model,
        durationMs: finalDurationMs,
        usedProvider,
        costBreakdown: finalCostBreakdown,
        totalCostUsd: finalCostUsd,
        costEstimates,
      },
      // 增强的上下文回传：完整 prompt + 参数，让 AI 后续对话可引用图片元数据
      output:
        `[IMAGE_GENERATED]\n` +
        // B2：回显**实际返回张数**（请求 n 与实际可能不一致，此前直接报请求值）
        `Generated ${persistedImages.length} image(s) using ${usedProvider} (${result.model}).\n` +
        (params.n && params.n !== persistedImages.length
          ? `（请求 ${params.n} 张，实际返回 ${persistedImages.length} 张` +
            (topUp.failure ? `；补足中止：${topUp.failure}` : '') +
            `）\n`
          : '') +
        (topUp.attempts > 0 && !topUp.failure
          ? `（自动补足：额外请求 ${topUp.attempts} 次，额外费用 $${extraCostUsd.toFixed(4)}）\n`
          : '') +
        `Prompt: "${params.prompt}"\n` +
        `Size: ${persistedImages[0]?.size || effectiveSize || (params.aspectRatio ? `ratio ${params.aspectRatio}` : 'unknown')} | Style: ${params.style ?? 'vivid'} | Quality: ${params.quality ?? 'standard'}\n` +
        `Cost: $${finalCostUsd.toFixed(4)}\n` +
        persistedImages
          .map((img, i) =>
            img.localUrl
              ? `Image #${i + 1}: ![Image #${i + 1}](${img.localUrl})`
              : `Image #${i + 1}: (⚠️ 图片未能保存到本地媒体库，请告知用户可稍后重试或检查网络；远程地址: ${(img.url || '').slice(0, 200)})`
          )
          .join('\n') +
        `\n(You can reference these images in follow-up requests, e.g. "change the style to watercolor" or "make it larger".)`,
      metadata: {
        images: persistedImages.map((img) => ({
          alt: img.alt,
          size: img.size,
          format: img.format,
          provider: img.provider,
        })),
        model: result.model,
        prompt: params.prompt,
        params: {
          size: params.size,
          // 2026-12-06：aspectRatio 归一化后的实际请求尺寸（provider 实际收到的）
          effectiveSize,
          aspectRatio: params.aspectRatio,
          style: params.style,
          quality: params.quality,
          n: params.n,
        },
        // B2：请求量 vs 实际量（n 不生效对模型可见，不再静默）
        requestedCount: params.n ?? 1,
        actualCount: persistedImages.length,
        topUpAttempts: topUp.attempts,
        ...(extraCostUsd > 0 ? { topUpCostUsd: extraCostUsd } : {}),
        ...(topUp.failure ? { topUpFailure: topUp.failure } : {}),
        costUsd: finalCostUsd,
        durationMs: finalDurationMs,
      },
    };
  }

  /**
   * 通过原有的 ProviderRegistry 执行（兼容旧接口）
   */
  private async executeWithSpecificProvider(
    params: ImageGenerateParams
  ): Promise<ToolResult> {
    if (!params.provider) {
      throw new AppError(
        'ImageGenerateTool: 未指定供应商，请在参数中传入 provider 或通过任务分工配置。',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    const provider = getAiRuntimePort().providerRegistry.get(params.provider);

    if (!provider.generateImage) {
      logger.warn('ImageGenerateTool · 提供商不支持图片生成', {
        provider: provider.id,
      });
      return {
        success: false,
        error: `Provider '${provider.id}' does not support image generation. Use 'openai' provider with DALL-E 3.`,
        failureKind: 'env_unavailable',
      };
    }

    // 2026-12-06：aspectRatio → 显式 size（兼容模式同口径）
    const effectiveSize = normalizeImageSize({
      aspectRatio: params.aspectRatio,
      size: params.size,
    });

    logger.info('ImageGenerateTool · 开始生成 (兼容模式)', {
      prompt: params.prompt.slice(0, 80),
      provider: provider.id,
      count: params.n ?? 1,
      size: effectiveSize,
    });

    // #2428：兼容模式同样执行 beforeGenerate 安全过滤，禁止绕过 Router 安全检查
    const safetyFilter = getImageSafetyFilter();
    const safetyCheck = safetyFilter.beforeGenerate(params.prompt);
    if (!safetyCheck.passed) {
      logger.warn('ImageGenerateTool · 兼容模式安全过滤拦截', {
        provider: params.provider,
        reason: safetyCheck.reason,
      });
      return {
        success: false,
        failureKind: 'safety_blocked',
        error: safetyCheck.reason || 'Content safety check failed',
      };
    }
    const result = await provider.generateImage({
      prompt: params.prompt,
      model: params.model,
      negativePrompt: params.negativePrompt,
      size: effectiveSize,
      quality: params.quality,
      style: params.style,
      n: params.n ?? 1,
      format: params.format,
    });

    if (!result.success) {
      logger.error('ImageGenerateTool · 生成失败 (兼容模式)', {
        error: result.error,
      });
      return {
        success: false,
        error: result.error,
        failureKind: classifyImageGenerationFailure(String(result.error ?? '')),
      };
    }

    const images: GeneratedImage[] = [];
    let invalidUrlCount = 0;
    for (const img of result.data) {
      if (
        !img.url ||
        typeof img.url !== 'string' ||
        img.url.trim().length === 0
      ) {
        invalidUrlCount += 1;
        logger.warn(
          'ImageGenerateTool · 生成的图片 URL 无效（未进入安全检查）',
          {
            url: img.url,
          }
        );
        continue;
      }
      images.push({
        url: img.url,
        alt: params.prompt.slice(0, 100),
        size: effectiveSize ?? '',
        format: params.format ?? 'png',
        provider: params.provider ?? '',
      });
    }

    if (images.length === 0) {
      // B2（INV-EC-O2）：如实归因（不再一律报"安全检查拦截"）
      const error = describeEmptyImageOutcome({
        returnedCount: result.data.length,
        invalidUrlCount,
        provider: params.provider ?? '',
      });
      logger.error('ImageGenerateTool · 未产出可用图片 (兼容模式)', {
        returnedCount: result.data.length,
        invalidUrlCount,
      });
      return {
        success: false,
        error,
        failureKind: 'tool_error',
      };
    }

    // 2026-12-06：`n` 不足自动补足（与 Router 路径同口径；兼容模式无缓存层）
    const requestedCount = params.n ?? 1;
    let extraDurationMs = 0;
    const topUp: {
      items: TopUpImageItem[];
      attempts: number;
      failure?: string;
    } = isImageAutoTopUpEnabled()
      ? await topUpMissingImages({
          requested: requestedCount,
          already: images.length,
          generate: async (n) => {
            const extra = await provider.generateImage!({
              prompt: params.prompt,
              model: params.model,
              negativePrompt: params.negativePrompt,
              size: effectiveSize,
              quality: params.quality,
              style: params.style,
              n,
              format: params.format,
            });
            extraDurationMs += extra.durationMs ?? 0;
            if (!extra.success) {
              return {
                failureKind: 'tool_error',
                success: false,
                error: String(extra.error ?? ''),
                items: [],
              };
            }
            const items = extra.data
              .map((img) => img.url)
              .filter(
                (url): url is string =>
                  typeof url === 'string' && url.trim().length > 0
              )
              .map((url) => ({ url, provider: params.provider ?? '' }));
            return { success: true, items };
          },
        })
      : { items: [], attempts: 0 };
    for (const item of topUp.items) {
      images.push({
        url: item.url,
        alt: params.prompt.slice(0, 100),
        size: effectiveSize ?? '',
        format: params.format ?? 'png',
        provider: item.provider,
      });
    }
    const finalDurationMs = (result.durationMs ?? 0) + extraDurationMs;

    logger.info('ImageGenerateTool · 生成完成 (兼容模式)', {
      count: images.length,
      model: result.model,
      durationMs: finalDurationMs,
      topUpAttempts: topUp.attempts,
    });

    // 同步注册并返回本地持久化路径
    const persistedImages: GeneratedImage[] = await Promise.all(
      images.map(async (img) => {
        const fmt = img.format || 'png';
        try {
          const result = await registerGeneratedMedia(
            img.url,
            params.prompt,
            'images',
            fmt
          );
          // B2：有本地文件时以**实际像素尺寸**回显（此前回显请求值 / 硬编码 1024x1024）
          const dims = result?.savedFullPath
            ? imageProcessor.getDimensions(result.savedFullPath)
            : null;
          return {
            ...img,
            ...(dims
              ? { size: `${dims.width}x${dims.height}` }
              : { size: img.size || effectiveSize || '' }),
            fileId: result?.fileId,
            localUrl: result?.savedPath
              ? ImageUrlHelper.toDisplayUrl(result.savedPath)
              : undefined,
            filePath: result?.savedFullPath,
          };
        } catch (err) {
          logger.warn('ImageGenerateTool · 图片注册到本地失败（兼容模式）', {
            error: err instanceof Error ? err.message : String(err),
            imgUrl: (img.url || '').slice(0, 200),
          });
          return img;
        }
      })
    );

    return {
      success: true,
      data: {
        images: persistedImages,
        params,
        model: result.model,
        durationMs: finalDurationMs,
      },
      // 增强的上下文回传：完整 prompt + 参数 + 文件路径，让 AI 后续可引用图片
      output:
        `[IMAGE_GENERATED]\n` +
        `Generated ${persistedImages.length} image(s) using ${params.provider ?? 'openai'} (${result.model}).\n` +
        (params.n && params.n !== persistedImages.length
          ? `（请求 ${params.n} 张，实际返回 ${persistedImages.length} 张` +
            (topUp.failure ? `；补足中止：${topUp.failure}` : '') +
            `）\n`
          : '') +
        (topUp.attempts > 0 && !topUp.failure
          ? `（自动补足：额外请求 ${topUp.attempts} 次，费用以供应商账单为准）\n`
          : '') +
        `Prompt: "${params.prompt}"\n` +
        `Size: ${persistedImages[0]?.size || effectiveSize || (params.aspectRatio ? `ratio ${params.aspectRatio}` : 'unknown')} | Style: ${params.style ?? 'vivid'} | Quality: ${params.quality ?? 'standard'}\n` +
        persistedImages
          .map((img, i) =>
            img.localUrl
              ? `Image #${i + 1}: ![Image #${i + 1}](${img.localUrl})`
              : `Image #${i + 1}: (⚠️ 图片未能保存到本地媒体库，请告知用户可稍后重试或检查网络；远程地址: ${(img.url || '').slice(0, 200)})`
          )
          .join('\n') +
        `\n(You can reference these images in follow-up requests, e.g. "change the style to watercolor" or "make it larger".)`,
      metadata: {
        images: persistedImages.map((img) => ({
          alt: img.alt,
          size: img.size,
          format: img.format,
          provider: params.provider ?? '',
        })),
        model: result.model,
        prompt: params.prompt,
        params: {
          size: params.size,
          // 2026-12-06：aspectRatio 归一化后的实际请求尺寸（provider 实际收到的）
          effectiveSize,
          aspectRatio: params.aspectRatio,
          style: params.style,
          quality: params.quality,
          n: params.n,
        },
        // B2：请求量 vs 实际量（n 不生效对模型可见，不再静默）
        requestedCount: params.n ?? 1,
        actualCount: persistedImages.length,
        topUpAttempts: topUp.attempts,
        ...(topUp.failure ? { topUpFailure: topUp.failure } : {}),
        durationMs: finalDurationMs,
      },
    };
  }
}

export function createImageGenerateTool(): ImageGenerateTool {
  return new ImageGenerateTool();
}
