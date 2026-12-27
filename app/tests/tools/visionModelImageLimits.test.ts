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
  resolveModelImageOverride,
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

  it('解析扁平 config 键（与 PUT /v1/config 写入形态一致，含点模型名）', () => {
    const config = {
      'models.overrides.gemini-2.5-flash.imagePixelBudget': 500000,
      'models.overrides.gemini-2.5-flash.imageMaxBytes': '200000',
      'models.overrides.gemini-2.5-flash-legacy.imagePixelBudget': 999,
      'models.overrides.gemini-2.5-flashy.imageMaxBytes': 888,
      'unrelated.key': 1,
    };
    const record = resolveModelImageOverride(config, 'gemini-2.5-flash');
    expect(record).toEqual({
      imagePixelBudget: 500000,
      imageMaxBytes: '200000',
    });
    expect(parseModelImageLimits(record)).toEqual({
      maxPixels: 500000,
      maxBytes: 200000,
    });
    expect(
      resolveModelImageOverride(config, 'gemini-2.5-flash-legacy')
    ).toEqual({ imagePixelBudget: 999 });
  });

  it('兼容嵌套对象形态（历史/手工配置）', () => {
    const config = {
      models: {
        overrides: {
          'qwen2.5-vl': { imagePixelBudget: 300000, imageMaxBytes: 123456 },
        },
      },
    };
    expect(resolveModelImageOverride(config, 'qwen2.5-vl')).toEqual({
      imagePixelBudget: 300000,
      imageMaxBytes: 123456,
    });
    expect(resolveModelImageOverride(config, 'missing')).toBeUndefined();
  });

  it('解析 URL 编码模型名（冒号/斜杠）的扁平覆盖键', () => {
    const config = {
      'models.overrides.qwen3-vl%3Alatest.imagePixelBudget': 400000,
      'models.overrides.registry.ollama.ai%2Flibrary%2Fqwen3-vl%3Alatest.imageMaxBytes':
        '300000',
      'models.overrides.qwen3-vl%3Alatest2.imagePixelBudget': 999,
    };
    expect(resolveModelImageOverride(config, 'qwen3-vl:latest')).toEqual({
      imagePixelBudget: 400000,
    });
    expect(
      resolveModelImageOverride(
        config,
        'registry.ollama.ai/library/qwen3-vl:latest'
      )
    ).toEqual({ imageMaxBytes: '300000' });
    expect(resolveModelImageOverride(config, 'qwen3-vl:latest2')).toEqual({
      imagePixelBudget: 999,
    });
  });
});
