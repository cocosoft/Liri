/**
 * Issue #1285：ImageGenerationCache 的 key 必须无碰撞且覆盖全部请求参数，
 * 长 prompt 截断或 model/aspectRatio 等变化不得错误命中缓存。
 */
import { describe, it, expect } from 'bun:test';
import { ImageGenerationCache } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationCache';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
} from '@openliri/infra/utils/aiContract';

const RESULT: ImageGenerationResult = {
  success: true,
  data: [{ url: 'https://example.com/a.png' }],
  model: 'm',
  durationMs: 1,
};

function makeCache(semanticMatch = false): ImageGenerationCache {
  return new ImageGenerationCache({
    enabled: true,
    ttlSeconds: 3600,
    semanticMatch,
  });
}

describe('ImageGenerationCache key 无碰撞（Issue #1285）', () => {
  it('前 128 字符相同、后缀不同的长 prompt 不碰撞', () => {
    const cache = makeCache();
    const prefix = '长提示词'.repeat(50);
    expect(prefix.length).toBeGreaterThan(128);
    const promptA = `${prefix}-A`;
    const promptB = `${prefix}-B`;

    cache.set({ prompt: promptA, size: '1024x1024' }, RESULT);

    expect(cache.get({ prompt: promptB, size: '1024x1024' })).toBeNull();
    expect(cache.get({ prompt: promptA, size: '1024x1024' })).toBe(RESULT);
  });

  it('model/negativePrompt/aspectRatio/quality/style/n 任一不同不命中', () => {
    const cache = makeCache();
    const base: ImageGenerationParams = {
      prompt: '一只猫',
      model: 'm1',
      negativePrompt: 'blurry',
      size: '1024x1024',
      aspectRatio: '16:9',
      quality: 'hd',
      style: 'vivid',
      format: 'png',
      n: 1,
    };
    cache.set(base, RESULT);
    expect(cache.get({ ...base })).toBe(RESULT);

    const variants: Array<Partial<ImageGenerationParams>> = [
      { model: 'm2' },
      { negativePrompt: 'text' },
      { aspectRatio: '9:16' },
      { quality: 'standard' },
      { style: 'natural' },
      { n: 2 },
      { format: 'jpeg' },
      { size: '512x512' },
    ];
    for (const variant of variants) {
      expect(cache.get({ ...base, ...variant })).toBeNull();
    }
  });

  it('semanticMatch 只在非 prompt 参数一致时匹配', () => {
    const cache = makeCache(true);
    cache.set({ prompt: 'A  Cat', model: 'm1', size: '512x512' }, RESULT);

    expect(cache.get({ prompt: 'a cat', model: 'm1', size: '512x512' })).toBe(
      RESULT
    );
    expect(
      cache.get({ prompt: 'a cat', model: 'm1', size: '1024x1024' })
    ).toBeNull();
    expect(
      cache.get({ prompt: 'a cat', model: 'm2', size: '512x512' })
    ).toBeNull();
  });
});
