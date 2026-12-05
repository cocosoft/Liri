// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * image_generate 失败归因（INV-EC-O2，2026-12-05）。
 *
 * 真机复扫：13 次 image_generate 失败全部 failureKind 为空（402 余额不足 /
 * Provider not found）。本用例锁住分类口径：环境类 → env_unavailable；
 * 其余 → tool_error。只断言结构化字段，不解析错误文案（CS02）。
 */
import { describe, expect, it } from 'bun:test';
import { classifyImageGenerationFailure } from '@openliri/tool-media';

describe('classifyImageGenerationFailure', () => {
  it('402 / 余额 / 配额 ⇒ env_unavailable', () => {
    expect(
      classifyImageGenerationFailure(
        '[v2] 图像生成失败 — Image generation API error (402): {"code":30001,"message":"Sorry, your account balance is insufficient"}'
      )
    ).toBe('env_unavailable');
    expect(classifyImageGenerationFailure('供应商账户余额/配额不足')).toBe(
      'env_unavailable'
    );
  });

  it('Provider 未配置 / 不存在 ⇒ env_unavailable', () => {
    expect(
      classifyImageGenerationFailure(
        'Failed to generate image: Provider not found: openai'
      )
    ).toBe('env_unavailable');
    expect(
      classifyImageGenerationFailure('Image provider is not configured')
    ).toBe('env_unavailable');
  });

  it('普通执行异常 ⇒ tool_error', () => {
    expect(
      classifyImageGenerationFailure(
        'All generated images failed security checks'
      )
    ).toBe('tool_error');
    expect(classifyImageGenerationFailure('unexpected response shape')).toBe(
      'tool_error'
    );
  });
});
