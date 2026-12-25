// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * L1 图片色彩分析（2026-12-25）。
 *
 * 原实现（`ImageAnalysisTool.analyzeColors`）直接按固定步长扫描**压缩文件字节**并当作
 * RGB 像素统计 —— 对 JPEG/PNG/WebP 等压缩格式结果没有意义（读到的是熵编码数据）。
 * 这里改为经 `sharp` 解码/降采样为真实 RGB 像素后统计，保留原调色板/暖冷/亮度/丰富度口径。
 */

import { loadSharp } from '../../utils/externalDeps';

export interface ImageColorBucket {
  hex: string;
  rgb: [number, number, number];
  percentage: number;
}

export interface ImageColorAnalysis {
  dominantColors: ImageColorBucket[];
  palette: string;
  isWarm: boolean;
  isCool: boolean;
  brightness: number;
  colorfulness: number;
}

/** 色彩分析前把图片缩到该边长内，避免全尺寸像素扫描（对主色调统计足够）。 */
const COLOR_ANALYSIS_MAX_SIDE = 256;

/**
 * 纯像素统计（导出供单测锁定口径）。
 *
 * @param pixels 连续的 RGB/RGBA 原始字节
 * @param channels 每像素通道数（>= 3）
 * @param precision 1-10，越高采样越密
 */
export function computeImageColorStats(
  pixels: Uint8Array,
  channels: number,
  precision: number
): ImageColorAnalysis {
  const clamped = Math.max(1, Math.min(10, Math.round(precision)));
  const effectiveChannels = Math.max(3, Math.floor(channels));
  const pixelCount = Math.floor(pixels.length / effectiveChannels);
  const stride = Math.max(1, 11 - clamped);
  const colorBuckets = new Map<string, number>();
  let totalSampled = 0;
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;

  const bucket = (value: number): number =>
    Math.min(255, Math.max(0, Math.round(value / 32) * 32));

  for (let pixel = 0; pixel < pixelCount; pixel += stride) {
    const offset = pixel * effectiveChannels;
    const r = pixels[offset];
    const g = pixels[offset + 1];
    const b = pixels[offset + 2];
    totalR += r;
    totalG += g;
    totalB += b;
    totalSampled++;
    // 夹到 0-255：原口径 Math.round(255/32)*32 = 256 会产出非法 RGB/HEX
    const key = `${bucket(r)},${bucket(g)},${bucket(b)}`;
    colorBuckets.set(key, (colorBuckets.get(key) || 0) + 1);
  }

  const sorted = [...colorBuckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  const totalCount = sorted.reduce((sum, [, count]) => sum + count, 0);
  const dominantColors = sorted.map(([key, count]) => {
    const [r, g, b] = key.split(',').map(Number);
    return {
      hex: `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase(),
      rgb: [r, g, b] as [number, number, number],
      percentage: totalCount > 0 ? count / totalCount : 0,
    };
  });

  const avgR = totalSampled > 0 ? totalR / totalSampled : 0;
  const avgG = totalSampled > 0 ? totalG / totalSampled : 0;
  const avgB = totalSampled > 0 ? totalB / totalSampled : 0;
  const isWarm = avgR > avgB;
  const isCool = avgB > avgR;
  const brightness = (avgR + avgG + avgB) / (3 * 255);
  const colorfulness =
    dominantColors.length > 1
      ? Math.min(
          1,
          dominantColors.slice(0, 3).reduce((sum, c) => {
            const [r, g, b] = c.rgb;
            return (
              sum + Math.sqrt((r - g) ** 2 + ((r + g) / 2 - b) ** 2) / 255
            );
          }, 0) / 3
        )
      : 0;

  let palette = 'monochrome';
  if (dominantColors.length >= 3 && colorfulness > 0.3) palette = 'colorful';
  else if (isWarm && colorfulness > 0.15) palette = 'warm tones';
  else if (isCool && colorfulness > 0.15) palette = 'cool tones';
  else if (brightness > 0.7) palette = 'bright';
  else if (brightness < 0.3) palette = 'dark';

  return {
    dominantColors,
    palette,
    isWarm,
    isCool,
    brightness: Math.round(brightness * 100) / 100,
    colorfulness: Math.round(colorfulness * 100) / 100,
  };
}

/**
 * 解码图片为真实 RGB 像素后做色彩分析。
 *
 * @throws 图片无法解码时抛出（由调用方归为工具错误，不用无意义字节结果冒充分析成功）
 */
export async function analyzeImageColors(
  filePath: string,
  precision: number
): Promise<ImageColorAnalysis> {
  const sharp = loadSharp();
  let decoded: { data: Buffer; info: { channels: number } };
  try {
    decoded = await sharp(filePath)
      .rotate()
      .resize({
        width: COLOR_ANALYSIS_MAX_SIDE,
        height: COLOR_ANALYSIS_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    throw new Error(
      `无法解码图片像素: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return computeImageColorStats(
    decoded.data,
    decoded.info.channels,
    precision
  );
}
