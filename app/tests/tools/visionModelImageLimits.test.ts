// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 模型级视觉图片预算（2026-12-26）：
 * - parseModelImageLimits 解析数字/字符串覆盖值并忽略非法值；
 * - getModelImageLimits 未配置时回落全局默认上限；
 * - 工具结果图片与用户附图请求前应用模型预算（静态守卫在 visionBoundary）。
 */
import { describe, expect, it } from 'bun:test';
import {
  getModelImageLimits,
  parseModelImageLimits,
} from '../../src/ai/models/modelImageLimits';
import {
  VISION_IMAGE_MAX_BYTES,
  VISION_IMAGE_MAX_PIXELS,
} from '@openliri/infra/constants/mediaLimits';

describe('模型级视觉图片预算', () => {
  it('解析数字/字符串覆盖值', () => {
    expect(
      parseModelImageLimits({
        imagePixelBudget: 1000000,
        imageMaxBytes: '524288',
      })
    ).toEqual({ maxPixels: 1000000, maxBytes: 524288 });
  });

  it('忽略空值/非法值/小数向下取整', () => {
    expect(parseModelImageLimits(null)).toEqual({});
    expect(
      parseModelImageLimits({
        imagePixelBudget: 0,
        imageMaxBytes: -1,
      })
    ).toEqual({});
    expect(
      parseModelImageLimits({
        imagePixelBudget: 'abc',
        imageMaxBytes: 12345.9,
      })
    ).toEqual({ maxBytes: 12345 });
  });

  it('未配置时回落全局默认上限', () => {
    const limits = getModelImageLimits('__not_configured_model__');
    expect(limits.maxPixels).toBe(VISION_IMAGE_MAX_PIXELS);
    expect(limits.maxBytes).toBe(VISION_IMAGE_MAX_BYTES);
    expect(limits.configured).toBe(false);
    expect(getModelImageLimits(undefined).configured).toBe(false);
  });
});
