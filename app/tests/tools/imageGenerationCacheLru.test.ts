/**
 * Issue #1367：ImageGenerationCache 必须真正按 LRU 淘汰：
 * get 精确/语义命中刷新最近使用顺序，覆盖已有 key 不触发容量淘汰。
 */
import { describe, it, expect } from 'bun:test';
import { ImageGenerationCache } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationCache';
import type { ImageGenerationResult } from '@openliri/infra/utils/aiContract';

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

function fill(cache: ImageGenerationCache, count: number): void {
  for (let i = 0; i < count; i++) {
    cache.set({ prompt: `p${i}`, size: '1024x1024' }, RESULT);
  }
}

describe('ImageGenerationCache LRU 行为（Issue #1367）', () => {
  it('get 命中刷新顺序，淘汰最久未使用的条目', () => {
    const cache = makeCache(false);
    fill(cache, 100);

    expect(cache.get({ prompt: 'p0', size: '1024x1024' })).toBe(RESULT);
    cache.set({ prompt: 'p100', size: '1024x1024' }, RESULT);

    expect(cache.size).toBe(100);
    expect(cache.get({ prompt: 'p0', size: '1024x1024' })).toBe(RESULT);
    expect(cache.get({ prompt: 'p1', size: '1024x1024' })).toBeNull();
  });

  it('semanticMatch 命中同样刷新最近使用顺序', () => {
    const cache = makeCache(true);
    cache.set({ prompt: 'A  Cat', size: '1024x1024' }, RESULT);
    for (let i = 1; i < 100; i++) {
      cache.set({ prompt: `p${i}`, size: '1024x1024' }, RESULT);
    }

    expect(cache.get({ prompt: 'a cat', size: '1024x1024' })).toBe(RESULT);
    cache.set({ prompt: 'p100', size: '1024x1024' }, RESULT);

    expect(cache.get({ prompt: 'A  Cat', size: '1024x1024' })).toBe(RESULT);
    expect(cache.get({ prompt: 'p1', size: '1024x1024' })).toBeNull();
  });

  it('覆盖已有 key 不额外淘汰无关条目', () => {
    const cache = makeCache(false);
    fill(cache, 100);

    cache.set({ prompt: 'p50', size: '1024x1024' }, RESULT);

    expect(cache.size).toBe(100);
    expect(cache.get({ prompt: 'p0', size: '1024x1024' })).not.toBeNull();
  });
});
