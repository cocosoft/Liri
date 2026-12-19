// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-3（2026-12-19）：视觉输入图片规范化（降采样/重编码/透明保留/pass-through）。
 */

import { describe, expect, it } from 'bun:test';
import {
  clearVisionImageNormalizeCache,
  fitVisionImageDimensions,
  normalizeVisionImage,
} from '@openliri/infra/media/image/visionImageNormalizer';
import { deepSeekImageTokens } from '@openliri/infra/media/image/visionTokens';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

describe('fitVisionImageDimensions', () => {
  it('长边超限按比例缩小，小图不放大', () => {
    expect(fitVisionImageDimensions(4000, 2000, 2048, 2048 * 2048)).toEqual({
      width: 2048,
      height: 1024,
    });
    expect(fitVisionImageDimensions(800, 600, 2048, 2048 * 2048)).toEqual({
      width: 800,
      height: 600,
    });
  });

  it('总像素超限再按面积比例缩小', () => {
    const r = fitVisionImageDimensions(2000, 2000, 2048, 1_000_000);
    expect(r.width * r.height).toBeLessThanOrEqual(1_000_000);
    expect(r.width).toBe(1000);
    expect(r.height).toBe(1000);
  });
});

describe('normalizeVisionImage', () => {
  it('限内小图 pass-through：零重编码、原缓冲不变', async () => {
    const out = await normalizeVisionImage(TINY_PNG, 'image/png');
    expect(out.downscaled).toBe(false);
    expect(out.reencoded).toBe(false);
    expect(out.buffer).toBe(TINY_PNG);
    expect(out.mimeType).toBe('image/png');
    expect(out.width).toBe(1);
    expect(out.height).toBe(1);
  });

  it('超大图按长边预算降采样并重编码为 JPEG', async () => {
    const { default: sharp } = await import('sharp');
    const big = await sharp({
      create: {
        width: 4000,
        height: 2000,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    const out = await normalizeVisionImage(big, 'image/png');

    expect(out.downscaled).toBe(true);
    expect(out.reencoded).toBe(true);
    expect(out.width).toBe(2048);
    expect(out.height).toBe(1024);
    expect(out.originalWidth).toBe(4000);
    expect(out.originalHeight).toBe(2000);
    expect(out.mimeType).toBe('image/jpeg');
    expect(out.buffer.length).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('有透明通道的图保留 PNG（不丢 alpha）', async () => {
    const { default: sharp } = await import('sharp');
    const alphaPng = await sharp({
      create: {
        width: 3000,
        height: 1500,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0.5 },
      },
    })
      .png()
      .toBuffer();

    const out = await normalizeVisionImage(alphaPng, 'image/png');

    expect(out.downscaled).toBe(true);
    expect(out.mimeType).toBe('image/png');
  });

  it('providerType=deepseek：按 1024 视觉 token 网格求目标尺寸', async () => {
    const { default: sharp } = await import('sharp');
    const big = await sharp({
      create: {
        width: 2048,
        height: 2048,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    const out = await normalizeVisionImage(big, 'image/png', {
      providerType: 'deepseek',
    });

    expect(out.downscaled).toBe(true);
    expect(out.width).toBe(1302);
    expect(out.height).toBe(1302);
    expect(deepSeekImageTokens(out.width, out.height)).toBeLessThanOrEqual(
      1024
    );
  });

  it('cacheKey 命中变体缓存：同 key 直接复用上次规范化结果', async () => {
    clearVisionImageNormalizeCache();
    const { default: sharp } = await import('sharp');
    const big = await sharp({
      create: {
        width: 4000,
        height: 2000,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();
    const key = `vision-cache-test-${Date.now()}`;

    const first = await normalizeVisionImage(big, 'image/png', {
      cacheKey: key,
    });
    const second = await normalizeVisionImage(big, 'image/png', {
      cacheKey: key,
    });

    expect(second).toBe(first);
    expect(first.downscaled).toBe(true);
    clearVisionImageNormalizeCache();
  });

  it('解码失败保持原图（best-effort，不阻断视觉调用）', async () => {
    const bogus = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const out = await normalizeVisionImage(bogus, 'image/jpeg');
    expect(out.buffer).toBe(bogus);
    expect(out.downscaled).toBe(false);
    expect(out.reencoded).toBe(false);
  });
});
