/**
 * validateAgainstCapability safeParams 与 n 校验回归（issue #2458）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_OPENAI_IMAGE_CAPABILITY,
  validateAgainstCapability,
} from '@openliri/tool-media/ImageGenerateTool/providers/ProviderCapability';

describe('validateAgainstCapability（issue #2458）', () => {
  it('n 非法值失败；不支持参数进入 violations 且不出现在 safeParams', () => {
    for (const n of [Number.NaN, 0, -1, 1.5, Infinity, 5]) {
      const r = validateAgainstCapability(DEFAULT_OPENAI_IMAGE_CAPABILITY, {
        prompt: 'cat',
        n,
      });
      expect(r.valid).toBe(false);
      expect(r.violations.some((v) => v.includes('n'))).toBe(true);
    }

    const r = validateAgainstCapability(DEFAULT_OPENAI_IMAGE_CAPABILITY, {
      prompt: 'cat',
      n: 1,
      model: 'dall-e-3',
      size: 'square_hd',
      aspectRatio: '1:1',
      resolution: '2K',
      format: 'webp',
      quality: 'hd',
      style: 'vivid',
      negativePrompt: 'blurry',
      extraParam: 'x',
    });
    expect(r.valid).toBe(false);
    expect(r.violations.some((v) => v.includes('负面提示词'))).toBe(true);
    expect(r.safeParams).toBeDefined();
    expect(r.safeParams).toMatchObject({
      prompt: 'cat',
      n: 1,
      model: 'dall-e-3',
      size: 'square_hd',
      aspectRatio: '1:1',
      resolution: '2K',
      format: 'webp',
      quality: 'hd',
      style: 'vivid',
    });
    expect(r.safeParams).not.toHaveProperty('negativePrompt');
    expect(r.safeParams).not.toHaveProperty('extraParam');

    const ok = validateAgainstCapability(DEFAULT_OPENAI_IMAGE_CAPABILITY, {
      prompt: 'cat',
      n: 1,
      format: 'png',
    });
    expect(ok.valid).toBe(true);
    expect(ok.safeParams).toEqual({ prompt: 'cat', n: 1, format: 'png' });
  });
});
