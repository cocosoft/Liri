// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 云端视觉服务（视觉能力域唯一模型调用入口，2026-12-25 架构收敛）。
 *
 * 定位：视觉是**第一方可插拔能力域**（bundled capability pack），不是 skill，也不下沉到
 * kernel/core。本文件是视觉域里**唯一**负责以下语义的实现点：
 * - 任务分工/模型记录/供应商实例解析与 provider 专属 API 模型名映射；
 * - SVG→PNG 栅格化（失败 fail-closed，不把原始 SVG 外发给云端）；
 * - 视觉输入图片规范化（token 预算/降采样/EXIF）与空描述守卫。
 *
 * 工具层（`ImageAnalysisTool` / `VideoAnalysisTool` / `PdfExtractTool`）与
 * `visionAnalyze` 只做轻量适配，不得复制上述逻辑（见 R49 / `.trae/specs/vision-capability-boundary-20261225.md`）。
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { resolveTempDir } from '@openliri/infra/environment';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import { imageFormatDetector } from '../image/ImageFormatDetector';
import { imageProcessor } from '../image/ImageProcessor';
import { normalizeVisionImage } from '../image/visionImageNormalizer';

const logger = getLogger('media:vision:cloud');

export interface CloudVisionResult {
  success: boolean;
  description: string;
  error?: string;
  durationMs?: number;
}

/** 二进制/截图视觉入口的返回契约（原 `visionAnalyze.AnalyzeImageResult`） */
export interface AnalyzeImageResult {
  ok: boolean;
  /** 成功时为描述文本；失败时为可读原因 */
  text: string;
}

export const EMPTY_VISION_DESCRIPTION_MESSAGE =
  '视觉模型返回了空结果（未产生任何描述）。' +
  '请检查「模型管理→任务分工」中"视觉识别"模型是否支持图片输入并已启用，或稍后重试。';

/**
 * B2（2026-12-06）：视觉分析结果是否**空**（非字符串 / 空白串）。
 * 导出供单测锁定「空描述不得当成功」的判据。
 */
export function isEmptyVisionDescription(description: unknown): boolean {
  return typeof description !== 'string' || description.trim().length === 0;
}

interface PreparedVisionInput {
  ok: boolean;
  path: string;
  cleanup?: () => void;
  error?: string;
}

/**
 * 准备云端视觉输入：SVG 先栅格化为 PNG（写临时目录，返回 cleanup）。
 *
 * 原始 SVG 可能携带脚本/外部实体（安全策略禁止 `image/svg+xml` 外发）⇒ 转换失败时
 * 不得退回把原始 SVG 字节交给云端视觉模型，必须如实失败。
 */
async function prepareVisionInput(
  filePath: string
): Promise<PreparedVisionInput> {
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

function resolveProviderType(providerId: string): string {
  return (
    getAiRuntimePort().providerRegistry.getProviderTypeById?.(providerId) ??
    (providerId.startsWith('db:') ? providerId.slice(3) : providerId)
  );
}

function resolveMappedModel(
  task: 'vision' | 'ocr',
  providerType: string,
  fallback: string
): string {
  try {
    const mapped = getAiModelCatalogPort().resolveMappedModel(
      task,
      providerType
    );
    return mapped || fallback;
  } catch {
    // @ignore-catch — 映射失败沿用调用方兜底模型名
    return fallback;
  }
}

/** 统一的 provider 调用 + 空描述守卫（两条路由解析路径共用）。 */
async function invokeVisionProvider(
  provider: AIProvider,
  request: {
    imageBuffer: Buffer;
    mimeType: string;
    prompt: string;
    model: string;
    maxTokens?: number;
  },
  sourceLabel: string
): Promise<CloudVisionResult> {
  const result = await provider.analyzeImage!(request);
  if (!result.success) return result;
  if (isEmptyVisionDescription(result.description)) {
    logger.warn('CloudVision · 视觉模型返回空结果', { source: sourceLabel });
    return {
      success: false,
      description: '',
      error: EMPTY_VISION_DESCRIPTION_MESSAGE,
      durationMs: result.durationMs,
    };
  }
  return result;
}

/**
 * 通过任务分工解析视觉 Provider（文件路径入口，供 image_analysis / PDF 抽取 / 视频帧分析）。
 *
 * 解析链路（既有单一路径，不做第二套）：任务分工 → 模型记录（UUID/modelId）→ 供应商 →
 * Provider 实例；OCR 任务未配置时降级到 vision 路由。
 */
async function resolveTaskVisionProvider(taskType: 'ocr' | 'vision'): Promise<
  | {
      ok: true;
      provider: AIProvider;
      modelFallback: string;
      actualTaskType: 'ocr' | 'vision';
    }
  | { ok: false; error: string }
> {
  let modelIdForError = '';
  let provider: AIProvider | undefined;
  let actualTaskType: 'ocr' | 'vision' = taskType;

  try {
    const tasks = getAiModelCatalogPort().getTaskModelMap();
    let modelUuid: string | undefined;
    if (taskType === 'ocr') {
      modelUuid = tasks['ocr'] || tasks['vision'];
      if (modelUuid && !tasks['ocr']) {
        actualTaskType = 'vision';
        logger.info('CloudVision · OCR 任务未配置，降级使用识图模型');
      }
    } else {
      modelUuid = tasks['vision'];
    }

    if (!modelUuid) {
      const taskLabel = taskType === 'ocr' ? 'OCR/识图' : '视觉识别';
      return {
        ok: false,
        error: `任务分工中未配置"${taskLabel}"模型。请在「模型管理→任务分工」中为"${taskLabel}"任务指定一个支持图片分析的模型。`,
      };
    }
    modelIdForError = modelUuid;

    const record = await getAiModelCatalogPort().getModelRecord(modelUuid);
    if (!record) {
      return {
        ok: false,
        error: `任务分工中指定的模型「${modelUuid}」在数据库中不存在。请检查模型是否已被删除，或重新配置「模型管理→任务分工」。`,
      };
    }

    const providerId = record.providerId;
    if (!providerId) {
      return {
        ok: false,
        error: `模型「${modelUuid}」未关联供应商。请在「模型管理」中为该模型设置正确的供应商。`,
      };
    }

    try {
      const registryId =
        getAiModelCatalogPort().resolveProviderRegistryId(providerId) ||
        `db:${providerId}`;
      provider = getAiRuntimePort().providerRegistry.get(registryId);
    } catch {
      // @ignore-catch — 供应商未注册按结构化错误返回（不绕行其他供应商）
      return {
        ok: false,
        error: `模型「${modelUuid}」关联的供应商「${providerId}」未注册到运行时。请检查该供应商是否已正确配置 API Key 并启用。`,
      };
    }
  } catch (err) {
    await handleError(err, {
      module: 'media:vision:cloud',
      action: 'UUID链路查找失败',
    });
    return {
      ok: false,
      error:
        `任务分工查询失败：${err instanceof Error ? err.message : String(err)}。` +
        '请检查「模型管理→任务分工」中的配置是否正确，并确保对应的供应商已启用。',
    };
  }

  if (!provider?.analyzeImage) {
    return {
      ok: false,
      error:
        `任务分工中"视觉识别"指定的模型「${modelIdForError}」对应的供应商不支持图片分析。` +
        '请在「模型管理→任务分工」中将"视觉识别"任务重新配置为支持视觉能力的模型（如 OpenAI GPT-4V 或 Google Gemini），' +
        '并确保该供应商已正确配置 API Key 且已启用。',
    };
  }

  return {
    ok: true,
    provider,
    modelFallback: modelIdForError,
    actualTaskType,
  };
}

/**
 * 文件路径 → 云端视觉分析（image_analysis / PDF / 视频帧共用）。
 *
 * `purpose='ocr'` 走 OCR 任务路由（未配置 OCR 时降级到 vision）；`purpose='vision'` 走视觉路由。
 */
export async function analyzeImageFileWithCloudVision(params: {
  filePath: string;
  prompt: string;
  purpose?: 'ocr' | 'vision';
}): Promise<CloudVisionResult> {
  const { filePath, prompt } = params;
  const purpose = params.purpose ?? 'ocr';

  const prepared = await prepareVisionInput(filePath);
  if (!prepared.ok) {
    return { success: false, description: '', error: prepared.error };
  }
  try {
    const resolved = await resolveTaskVisionProvider(purpose);
    if (!resolved.ok) {
      return { success: false, description: '', error: resolved.error };
    }
    const { provider, modelFallback, actualTaskType } = resolved;

    const providerType = resolveProviderType(provider.id);
    const imageStat = fs.statSync(prepared.path);
    const imageBuffer = fs.readFileSync(prepared.path);
    const ext = path.extname(prepared.path).slice(1).toLowerCase();
    const formatResult = imageFormatDetector.detectFormat(imageBuffer);
    const mimeType =
      formatResult?.mimeType || (ext ? `image/${ext}` : 'image/png');

    // P1-3：视觉请求前按 provider 视觉 token 网格/统一预算确定性降采样；
    // 同文件重复调用命中变体缓存（path+mtime+size+providerType）。
    const normalized = await normalizeVisionImage(imageBuffer, mimeType, {
      providerType,
      cacheKey: `${prepared.path}|${imageStat.mtimeMs}|${imageStat.size}|${providerType}`,
    });

    const apiModel = resolveMappedModel(
      actualTaskType,
      providerType,
      modelFallback
    );

    return await invokeVisionProvider(
      provider,
      {
        imageBuffer: normalized.buffer,
        mimeType: normalized.mimeType,
        prompt,
        model: apiModel,
      },
      prepared.path
    );
  } finally {
    prepared.cleanup?.();
  }
}

/**
 * 图片二进制缓冲 → 云端视觉分析（浏览器/桌面截图等共享入口）。
 *
 * 走 `RouteKey.IMAGE_ANALYZE` 路由（`resolveModelRoute` + `providerRegistry.getByModel`），
 * 再按 providerType 解析 provider 专属 API 模型名、规范化图片、空描述守卫。
 */
export async function analyzeImageBufferWithCloudVision(params: {
  imageBuffer: Buffer;
  prompt: string;
  mimeType?: string;
  maxTokens?: number;
}): Promise<AnalyzeImageResult> {
  const {
    imageBuffer,
    prompt,
    mimeType = 'image/jpeg',
    maxTokens = 1024,
  } = params;
  try {
    const runtime = getAiRuntimePort();
    const visionModel = await runtime.resolveModelRoute(RouteKey.IMAGE_ANALYZE);
    const visionProvider = runtime.providerRegistry.getByModel(visionModel);
    if (!visionProvider?.analyzeImage) {
      return {
        ok: false,
        text: '未找到可用的视觉分析 Provider。请在「模型管理 → 任务分工」把 image_analyze 指向支持视觉的模型。',
      };
    }

    const providerType = resolveProviderType(visionProvider.id);
    const apiModel = resolveMappedModel('vision', providerType, visionModel);
    const normalized = await normalizeVisionImage(imageBuffer, mimeType, {
      providerType,
    });

    const result = await invokeVisionProvider(
      visionProvider,
      {
        imageBuffer: normalized.buffer,
        mimeType: normalized.mimeType,
        prompt,
        maxTokens,
        model: apiModel,
      },
      'buffer'
    );
    if (!result.success) {
      return { ok: false, text: `视觉分析失败: ${result.error}` };
    }
    return { ok: true, text: result.description };
  } catch (err) {
    return {
      ok: false,
      text: `视觉分析异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
