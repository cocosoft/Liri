// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉模型分析（单一入口，2026-11-21；2026-12-25 补齐）
 *
 * 供 `browser_vision` 与 `computer_use(analyze=true)` 共用：把一张图片交给
 * `RouteKey.IMAGE_ANALYZE` 路由到的视觉 Provider，返回**文字结论**（不返回 base64）。
 *
 * 设计约束（CS01）：模型路由与 Provider 选择是既有唯一事实源（`resolveModelRoute` +
 * `providerRegistry`），本模块不新造模型/供应商逻辑；失败按"可诊断"返回而不是抛裸错。
 *
 * 2026-12-25：
 * - 空描述/空白串不得记为成功（与 `ImageAnalysisTool` 的 B2 口径统一）；
 * - 请求前走 `normalizeVisionImage`（视觉 token 预算/降采样/EXIF 纠正）；
 * - 按 providerType 解析 provider 专属 API 模型名（与 `ImageAnalysisTool.doVisionAnalysis` 同口径）。
 */

import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import { normalizeVisionImage } from '@openliri/infra/media/image/visionImageNormalizer';

export interface AnalyzeImageResult {
  ok: boolean;
  /** 成功时为描述文本；失败时为可读原因 */
  text: string;
}

const EMPTY_VISION_DESCRIPTION_MESSAGE =
  '视觉模型返回了空结果（未产生任何描述）。' +
  '请检查「模型管理→任务分工」中"视觉识别"模型是否支持图片输入并已启用，或稍后重试。';

export async function analyzeImageBuffer(params: {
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

    const providerType =
      runtime.providerRegistry.getProviderTypeById?.(visionProvider.id) ??
      (visionProvider.id.startsWith('db:')
        ? visionProvider.id.slice(3)
        : visionProvider.id);
    let apiModel = visionModel;
    try {
      const mapped = getAiModelCatalogPort().resolveMappedModel(
        'vision',
        providerType
      );
      if (mapped) apiModel = mapped;
    } catch {
      // @ignore-catch — 模型目录端口未注册/映射不可用时沿用路由解析出的模型名
    }

    const normalized = await normalizeVisionImage(imageBuffer, mimeType, {
      providerType,
    });

    const result = await visionProvider.analyzeImage({
      imageBuffer: normalized.buffer,
      mimeType: normalized.mimeType,
      prompt,
      maxTokens,
      model: apiModel,
    });
    if (!result.success) {
      return { ok: false, text: `视觉分析失败: ${result.error}` };
    }
    if (
      typeof result.description !== 'string' ||
      result.description.trim().length === 0
    ) {
      return { ok: false, text: EMPTY_VISION_DESCRIPTION_MESSAGE };
    }
    return { ok: true, text: result.description };
  } catch (err) {
    return {
      ok: false,
      text: `视觉分析异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
