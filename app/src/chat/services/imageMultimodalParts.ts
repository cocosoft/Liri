// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 用户附图 → 多模态内容块（直连主对话模型）
 *
 * 职责：图片路径 + 本轮模型 → `{ kind: 'native', parts } | { kind: 'fallback' } | { kind: 'reject' }`。
 * 任一条件不满足即回落今天的 `formatAttachedImagesBlock` + `image_analysis` 路径。
 */

import { feature as buildFeature } from 'bun:bundle';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { normalizeVisionImage } from '@openliri/infra/media/image/visionImageNormalizer';
import { DEFAULT_MAX_VISION_BYTES } from '@openliri/infra/constants/mediaLimits';
import { modelPricingService, providerRegistry } from '@modules/ai';
import { ModelCapability, imageToContentPart } from '../../ai/models/types';
import { getModelImageLimits } from '../../ai/models/modelImageLimits';
import type { ContentPart } from '../../ai/models/types';
import {
  decideImageDelivery,
  protocolSupportsImages,
  SHRINK_TARGET_BYTES,
} from './imageDeliveryPolicy';

const logger = getLogger('chat:imageDelivery');

/** 超过 20MB 硬上限的统一拒绝文案（可行动：提示压缩后重试） */
const REJECT_REASON = '图片超过 20MB 上限，请压缩后再试';

export type ImageMultimodalResult =
  | {
      kind: 'native';
      parts: ContentPart[];
      imageCount: number;
      totalBytes: number;
      shrunkCount: number;
    }
  | { kind: 'fallback'; reason: string }
  | { kind: 'reject'; reason: string };

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

function mimeFromExtension(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

/** 读取模型视觉能力位（DB 事实来源）；缺失/查询异常 ⇒ undefined（回落） */
async function readVisionCapable(
  modelId: string | undefined
): Promise<boolean | undefined> {
  if (!modelId) return undefined;
  try {
    const record = await modelPricingService.getPricing(modelId);
    if (!record) return undefined;
    return record.capabilities.includes(ModelCapability.VISION);
  } catch {
    // @ignore-catch — DB 未就绪/查询失败 ⇒ 按未知处理（回落工具链）
    return undefined;
  }
}

function logDelivery(payload: {
  mode: 'native' | 'fallback' | 'reject';
  modelId: string | undefined;
  imageCount: number;
  totalBytes: number;
  shrunkCount: number;
  reason?: string;
}): void {
  logger.info('image_delivery', payload);
}

/**
 * 图片路径 + 本轮模型 → 多模态内容块（含用户原话 text part）
 *
 * 所有决策均为回落式：能力位/协议/MIME 不满足 ⇒ fallback；>20MB ⇒ reject。
 */
export async function buildImageMultimodalParts(
  imagePaths: string[],
  modelId: string | undefined,
  userText: string
): Promise<ImageMultimodalResult> {
  const existing: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const filePath of imagePaths) {
    try {
      const info = await stat(filePath);
      if (info.isFile()) {
        existing.push({
          path: filePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
      }
    } catch {
      // @ignore-catch — 不存在/不可读的图片忽略（保持现有路径解析口径）
    }
  }
  if (existing.length === 0) {
    logDelivery({
      mode: 'fallback',
      modelId,
      imageCount: 0,
      totalBytes: 0,
      shrunkCount: 0,
      reason: 'no_valid_images',
    });
    return { kind: 'fallback', reason: 'no_valid_images' };
  }

  const visionCapable = await readVisionCapable(modelId);
  const providerType = modelId
    ? providerRegistry.resolveModelToProviderId(modelId)
    : undefined;
  const protocolSupported = protocolSupportsImages(providerType);

  // 决策表前两条：能力/协议不满足 ⇒ 直接回落（不读文件，也不因大文件拒绝）
  if (visionCapable !== true || !protocolSupported) {
    const reason =
      visionCapable !== true
        ? 'vision_capability_unavailable'
        : 'protocol_unsupported';
    logDelivery({
      mode: 'fallback',
      modelId,
      imageCount: existing.length,
      totalBytes: 0,
      shrunkCount: 0,
      reason,
    });
    return { kind: 'fallback', reason };
  }

  // T6：默认构建裁剪媒体领域实现；仍可降级到工具链，不把 media 代码带入核心 bundle。
  const routerModule = buildFeature('DROP_MEDIA')
    ? null
    : await import('@openliri/tool-media/ImageGenerateTool/ImageInputRouter');
  if (!routerModule) {
    logDelivery({
      mode: 'fallback',
      modelId,
      imageCount: existing.length,
      totalBytes: 0,
      shrunkCount: 0,
      reason: 'media_pack_unavailable',
    });
    return { kind: 'fallback', reason: 'media_pack_unavailable' };
  }
  const router = new routerModule.ImageInputRouter();
  const imageParts: ContentPart[] = [];
  let totalBytes = 0;
  let shrunkCount = 0;
  const modelImageLimits = getModelImageLimits(modelId);
  const shrinkTargetBytes = Math.min(
    SHRINK_TARGET_BYTES,
    modelImageLimits.maxBytes
  );

  for (const candidate of existing) {
    if (candidate.size > DEFAULT_MAX_VISION_BYTES) {
      logDelivery({
        mode: 'reject',
        modelId,
        imageCount: existing.length,
        totalBytes: 0,
        shrunkCount: 0,
        reason: 'image_too_large',
      });
      return { kind: 'reject', reason: REJECT_REASON };
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(candidate.path);
    } catch {
      // @ignore-catch — 读取失败忽略该图（后续无可用图则回落）
      continue;
    }

    const detected = imageFormatDetector.detectFormat(buffer);
    const mime = detected?.mimeType || mimeFromExtension(candidate.path);

    const delivery = decideImageDelivery({
      sizeBytes: buffer.length,
      mime,
      visionCapable,
      protocolSupportsImages: protocolSupported,
    });
    if (delivery === 'reject') {
      logDelivery({
        mode: 'reject',
        modelId,
        imageCount: existing.length,
        totalBytes: 0,
        shrunkCount: 0,
        reason: 'image_too_large',
      });
      return { kind: 'reject', reason: REJECT_REASON };
    }
    if (delivery === 'tool-bridge') {
      logDelivery({
        mode: 'fallback',
        modelId,
        imageCount: existing.length,
        totalBytes: 0,
        shrunkCount: 0,
        reason: 'mime_unsupported',
      });
      return { kind: 'fallback', reason: 'mime_unsupported' };
    }

    let finalBuffer = buffer;
    let finalMime = mime;
    if (finalBuffer.length > shrinkTargetBytes) {
      const shrunk = await router.shrinkIfNeeded(
        finalBuffer,
        shrinkTargetBytes
      );
      if (shrunk.shrunk) {
        finalBuffer = Buffer.from(shrunk.buffer);
        // localSharpResize 输出 JPEG，mime 必须同步（否则 Anthropic/Gemini 解码失败）
        finalMime = 'image/jpeg';
        shrunkCount++;
      }
    }
    // 极端压缩仍超 20MB ⇒ 明确拒绝（不静默发送超限请求）
    if (finalBuffer.length > DEFAULT_MAX_VISION_BYTES) {
      logDelivery({
        mode: 'reject',
        modelId,
        imageCount: existing.length,
        totalBytes: 0,
        shrunkCount,
        reason: 'image_too_large_after_shrink',
      });
      return { kind: 'reject', reason: REJECT_REASON };
    }

    // P1-3：按长边/像素/字节预算做确定性规范化（字节 ≤2MB 但像素过大的图也降采样；
    // 限内小图 pass-through 零改动）
    const normalized = await normalizeVisionImage(finalBuffer, finalMime, {
      maxPixels: modelImageLimits.maxPixels,
      maxBytes: shrinkTargetBytes,
      maxSide: modelImageLimits.maxSide,
      providerType: providerType ?? undefined,
      cacheKey: `user|${candidate.path}|${candidate.mtimeMs}|${candidate.size}|${mime}|${providerType ?? ''}|${modelImageLimits.maxPixels}|${shrinkTargetBytes}`,
    });
    if (normalized.downscaled || normalized.reencoded) {
      finalBuffer = normalized.buffer;
      finalMime = normalized.mimeType;
      shrunkCount++;
    }

    imageParts.push(imageToContentPart(finalBuffer, undefined, finalMime));
    totalBytes += finalBuffer.length;
  }

  if (imageParts.length === 0) {
    logDelivery({
      mode: 'fallback',
      modelId,
      imageCount: 0,
      totalBytes: 0,
      shrunkCount: 0,
      reason: 'no_readable_images',
    });
    return { kind: 'fallback', reason: 'no_readable_images' };
  }

  const parts: ContentPart[] = [
    { type: 'text', text: userText },
    ...imageParts,
  ];
  logDelivery({
    mode: 'native',
    modelId,
    imageCount: imageParts.length,
    totalBytes,
    shrunkCount,
  });
  return {
    kind: 'native',
    parts,
    imageCount: imageParts.length,
    totalBytes,
    shrunkCount,
  };
}
