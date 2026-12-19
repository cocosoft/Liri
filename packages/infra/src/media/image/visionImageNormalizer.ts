// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-3（2026-12-19，参考 DSH `attachment-local/normalization.ts` + `request-image.ts`）：
 * 视觉输入图片的确定性规范化（请求前降采样/压缩）。
 *
 * 为什么需要：视觉模型/供应商对单边像素、总像素与字节有隐性上限；原图直传可能：
 * - 被 provider 以「图片尺寸过大」拒收；
 * - 浪费视觉 token（像素远超模型视觉网格所需）；
 * - 携带 EXIF 方向/元数据造成方向错误或额外字节。
 *
 * 口径（与 DSH 默认像素预算对齐）：
 * - 单边 ≤ `VISION_IMAGE_MAX_SIDE`，总像素 ≤ `VISION_IMAGE_MAX_PIXELS`，按比例缩小、不放大；
 * - 字节 ≤ `maxBytes`：不透明图走 JPEG 质量阶梯（85→75→65→55），有透明通道保留 alpha
 *   （PNG，超限时尝试 WebP）；
 * - EXIF 方向自动纠正（`rotate()`，无参数按 EXIF 定向）；
 * - 已在限内且无需重编码 ⇒ **原样 pass-through**（零改动，不重编码）；
 * - `sharp` 加载/解码失败 ⇒ 原样返回并告警，不阻断视觉调用（best-effort）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { loadSharp } from '../../utils/externalDeps';
import {
  VISION_IMAGE_MAX_BYTES,
  VISION_IMAGE_MAX_PIXELS,
  VISION_IMAGE_MAX_SIDE,
} from '../../constants/mediaLimits';

const logger = getLogger('media:image:visionNormalizer');

const JPEG_QUALITIES = [85, 75, 65, 55] as const;

const SUPPORTED_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export interface VisionImageNormalizeOptions {
  maxSide?: number;
  maxPixels?: number;
  maxBytes?: number;
}

export interface NormalizedVisionImage {
  buffer: Buffer;
  mimeType: string;
  /** 规范化后的像素尺寸（解码失败/无法读取时为 0） */
  width: number;
  height: number;
  /** 规范化前的原始像素尺寸（解码失败时为 0） */
  originalWidth: number;
  originalHeight: number;
  downscaled: boolean;
  reencoded: boolean;
}

/**
 * 计算满足单边/总像素上限的目标尺寸（保持宽高比、不放大）。
 * 导出为纯函数供单测锁定判据。
 */
export function fitVisionImageDimensions(
  width: number,
  height: number,
  maxSide: number,
  maxPixels: number
): { width: number; height: number } {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { width, height };
  }
  let w = width;
  let h = height;
  const longEdge = Math.max(w, h);
  if (longEdge > maxSide) {
    const scale = maxSide / longEdge;
    w = Math.max(1, Math.floor(w * scale));
    h = Math.max(1, Math.floor(h * scale));
  }
  const pixels = w * h;
  if (pixels > maxPixels) {
    const scale = Math.sqrt(maxPixels / pixels);
    w = Math.max(1, Math.floor(w * scale));
    h = Math.max(1, Math.floor(h * scale));
  }
  return { width: w, height: h };
}

export async function normalizeVisionImage(
  buffer: Buffer,
  mimeType: string,
  options?: VisionImageNormalizeOptions
): Promise<NormalizedVisionImage> {
  const maxSide = options?.maxSide ?? VISION_IMAGE_MAX_SIDE;
  const maxPixels = options?.maxPixels ?? VISION_IMAGE_MAX_PIXELS;
  const maxBytes = options?.maxBytes ?? VISION_IMAGE_MAX_BYTES;
  const passthrough: NormalizedVisionImage = {
    buffer,
    mimeType,
    width: 0,
    height: 0,
    originalWidth: 0,
    originalHeight: 0,
    downscaled: false,
    reencoded: false,
  };

  try {
    const sharp = loadSharp();
    const meta = await sharp(buffer).metadata();
    const rawWidth = meta.width ?? 0;
    const rawHeight = meta.height ?? 0;
    if (!rawWidth || !rawHeight) return passthrough;
    // EXIF 方向 5-8 会转置宽高，按“视觉呈现方向”计算目标尺寸
    const transposed = (meta.orientation ?? 1) >= 5;
    const srcWidth = transposed ? rawHeight : rawWidth;
    const srcHeight = transposed ? rawWidth : rawHeight;
    const target = fitVisionImageDimensions(
      srcWidth,
      srcHeight,
      maxSide,
      maxPixels
    );
    const needsResize =
      target.width !== srcWidth || target.height !== srcHeight;
    const needsOrient = transposed;
    const needsByteCap = buffer.length > maxBytes;
    const supportedMime = SUPPORTED_MIMES.has(mimeType);
    if (!needsResize && !needsOrient && !needsByteCap && supportedMime) {
      return {
        ...passthrough,
        width: srcWidth,
        height: srcHeight,
        originalWidth: srcWidth,
        originalHeight: srcHeight,
      };
    }

    const hasAlpha = meta.hasAlpha === true;
    const build = (quality: number) => {
      let pipeline = sharp(buffer).rotate();
      if (needsResize) {
        pipeline = pipeline.resize({
          width: target.width,
          height: target.height,
          fit: 'inside',
          withoutEnlargement: true,
        });
      }
      return hasAlpha
        ? pipeline.png({ compressionLevel: 9 })
        : pipeline.jpeg({ quality });
    };

    let encoded: {
      data: Buffer;
      info: { width: number; height: number; format?: string };
    } | null = null;
    if (hasAlpha) {
      encoded = await build(85).toBuffer({ resolveWithObject: true });
      if (encoded.data.length > maxBytes) {
        const webp = await build(85)
          .webp({ quality: 85 })
          .toBuffer({ resolveWithObject: true });
        if (webp.data.length < encoded.data.length) encoded = webp;
      }
    } else {
      for (const quality of JPEG_QUALITIES) {
        encoded = await build(quality).toBuffer({ resolveWithObject: true });
        if (encoded.data.length <= maxBytes) break;
      }
    }
    if (!encoded) return passthrough;

    const format =
      encoded.info.format === 'png'
        ? 'png'
        : encoded.info.format === 'webp'
          ? 'webp'
          : 'jpeg';
    return {
      buffer: encoded.data,
      mimeType: `image/${format}`,
      width: encoded.info.width,
      height: encoded.info.height,
      originalWidth: srcWidth,
      originalHeight: srcHeight,
      downscaled:
        encoded.info.width !== srcWidth || encoded.info.height !== srcHeight,
      reencoded: true,
    };
  } catch (err) {
    // @ignore-catch — 规范化失败保持原图，不阻断视觉调用
    logger.warn('vision_image:normalize_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return passthrough;
  }
}
