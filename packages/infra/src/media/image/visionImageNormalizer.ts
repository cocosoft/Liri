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
  DEEPSEEK_IMAGE_MAX_SIDE,
  VISION_IMAGE_CACHE_MAX_BYTES,
  VISION_IMAGE_CACHE_MAX_ENTRIES,
  VISION_IMAGE_MAX_BYTES,
  VISION_IMAGE_MAX_PIXELS,
  VISION_IMAGE_MAX_SIDE,
} from '../../constants/mediaLimits';
import {
  capImageLongEdge,
  deepSeekRequestImageDimensions,
} from './visionTokens';

const logger = getLogger('media:image:visionNormalizer');

const JPEG_QUALITIES = [85, 75, 65, 55] as const;

interface VisionImageCacheEntry {
  bytes: number;
  value: NormalizedVisionImage;
}

/**
 * P1-3（2026-12-19，参考 DSH request-image 变体缓存）：按调用方提供的
 * `cacheKey`（路径 + mtime + size + 规范化参数）缓存规范化结果，避免历史工具结果图片
 * 在多轮请求里被反复 sharp 解码/缩放/编码。Map 插入序即 LRU 序。
 */
const visionImageCache = new Map<string, VisionImageCacheEntry>();
let visionImageCacheBytes = 0;

/** 清空视觉图片变体缓存（测试隔离用） */
export function clearVisionImageNormalizeCache(): void {
  visionImageCache.clear();
  visionImageCacheBytes = 0;
}

function readVisionImageCache(key: string): NormalizedVisionImage | undefined {
  const entry = visionImageCache.get(key);
  if (!entry) return undefined;
  visionImageCache.delete(key);
  visionImageCache.set(key, entry);
  return entry.value;
}

function writeVisionImageCache(
  key: string,
  value: NormalizedVisionImage
): void {
  const bytes = value.buffer.length;
  if (bytes > VISION_IMAGE_CACHE_MAX_BYTES) return;
  const existing = visionImageCache.get(key);
  if (existing) {
    visionImageCache.delete(key);
    visionImageCacheBytes -= existing.bytes;
  }
  visionImageCache.set(key, { bytes, value });
  visionImageCacheBytes += bytes;
  while (
    visionImageCache.size > VISION_IMAGE_CACHE_MAX_ENTRIES ||
    visionImageCacheBytes > VISION_IMAGE_CACHE_MAX_BYTES
  ) {
    const oldestKey = visionImageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = visionImageCache.get(oldestKey);
    visionImageCache.delete(oldestKey);
    if (oldest) visionImageCacheBytes -= oldest.bytes;
  }
}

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
  /** 供应商类型（如 deepseek）：按其视觉 token 预算决定请求目标尺寸 */
  providerType?: string;
  /** 变体缓存键（建议 path + mtimeMs + size + 规范化参数）；缺省不缓存 */
  cacheKey?: string;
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
  const cacheKey = options?.cacheKey;
  if (cacheKey) {
    const cached = readVisionImageCache(cacheKey);
    if (cached) return cached;
  }
  const remember = (value: NormalizedVisionImage): NormalizedVisionImage => {
    if (cacheKey) writeVisionImageCache(cacheKey, value);
    return value;
  };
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
    const providerType = options?.providerType?.trim().toLowerCase() ?? '';
    // P1-3：DeepSeek 用其公开的 1024 视觉 token 网格求请求尺寸（≤1024 tokens，长边≤4096）；
    // 其它供应商沿用统一长边/像素上限。
    let target: { width: number; height: number };
    if (providerType === 'deepseek' || providerType.startsWith('deepseek')) {
      const ds = deepSeekRequestImageDimensions(srcWidth, srcHeight);
      target = capImageLongEdge(ds.width, ds.height, DEEPSEEK_IMAGE_MAX_SIDE);
    } else {
      target = fitVisionImageDimensions(
        srcWidth,
        srcHeight,
        maxSide,
        maxPixels
      );
    }
    const needsResize =
      target.width !== srcWidth || target.height !== srcHeight;
    const needsOrient = transposed;
    const needsByteCap = buffer.length > maxBytes;
    const supportedMime = SUPPORTED_MIMES.has(mimeType);
    if (!needsResize && !needsOrient && !needsByteCap && supportedMime) {
      return remember({
        ...passthrough,
        width: srcWidth,
        height: srcHeight,
        originalWidth: srcWidth,
        originalHeight: srcHeight,
      });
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
    return remember({
      buffer: encoded.data,
      mimeType: `image/${format}`,
      width: encoded.info.width,
      height: encoded.info.height,
      originalWidth: srcWidth,
      originalHeight: srcHeight,
      downscaled:
        encoded.info.width !== srcWidth || encoded.info.height !== srcHeight,
      reencoded: true,
    });
  } catch (err) {
    // @ignore-catch — 规范化失败保持原图，不阻断视觉调用
    logger.warn('vision_image:normalize_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return passthrough;
  }
}
