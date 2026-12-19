// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-3（2026-12-19）：DeepSeek 视觉 token 计量与请求尺寸目标
 * （向量来自 DSH `llm-deepseek/tests/image-tokens.spec.ts`，与 DeepSeek 官方计算器同口径）。
 */

import { describe, expect, it } from 'bun:test';
import {
  deepSeekImageTokens,
  deepSeekRequestImageDimensions,
} from '@openliri/infra/media/image/visionTokens';

describe('deepSeekImageTokens', () => {
  it.each([
    [100, 100, 184],
    [544, 544, 184],
    [640, 480, 206],
    [800, 800, 422],
    [1024, 768, 496],
    [1066, 600, 407],
    [1300, 1300, 994],
    [1920, 1080, 968],
    [2000, 2000, 994],
    [5000, 5000, 994],
    [300, 50, 200],
    [8192, 100, 593],
    [16, 8192, 590],
  ])('prices %sx%s as %s tokens', (width, height, expected) => {
    expect(deepSeekImageTokens(width, height)).toBe(expected);
  });

  it('caps every image at 1024 tokens regardless of source size', () => {
    for (const [width, height] of [
      [2000, 2000],
      [5000, 5000],
      [8192, 8192],
      [16, 8192],
      [9000, 1],
      [1, 9000],
    ]) {
      expect(deepSeekImageTokens(width, height)).toBeLessThanOrEqual(1024);
    }
  });

  it('converges through repeated projection passes', () => {
    expect(deepSeekImageTokens(12, 1123)).toBe(380);
    expect(deepSeekImageTokens(89, 2076)).toBe(254);
  });
});

describe('deepSeekRequestImageDimensions', () => {
  it('can cross a token-cell boundary when preserving aspect ratio', () => {
    expect(deepSeekRequestImageDimensions(1224, 1429)).toEqual({
      width: 1187,
      height: 1386,
    });
  });

  it.each([
    [800, 800, 800, 800],
    [1302, 1302, 1302, 1302],
    [8192, 78, 8192, 78],
    [1, 9000, 1, 9000],
  ])(
    'sends %sx%s unchanged because its padded grid fits the cap',
    (width, height, expectedWidth, expectedHeight) => {
      expect(deepSeekRequestImageDimensions(width, height)).toEqual({
        width: expectedWidth,
        height: expectedHeight,
      });
    }
  );

  it.each([
    [1303, 1303, 1302, 1302],
    [2048, 2048, 1302, 1302],
    [2048, 1024, 1848, 924],
    [3840, 2160, 1708, 961],
    [1080, 2400, 838, 1862],
  ])(
    'downscales %sx%s to %sx%s at the solved long edge',
    (width, height, expectedWidth, expectedHeight) => {
      const sent = deepSeekRequestImageDimensions(width, height);
      expect(sent).toEqual({
        width: expectedWidth,
        height: expectedHeight,
      });
      expect(deepSeekImageTokens(sent.width, sent.height)).toBe(
        deepSeekImageTokens(width, height)
      );
    }
  );
});
