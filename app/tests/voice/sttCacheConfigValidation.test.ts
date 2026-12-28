/**
 * STT 缓存配置参数校验回归（Issue #1777）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';

afterEach(() => {
  STTRegistry.configureCache({
    maxEntries: 50,
    ttlMs: 5 * 60 * 1000,
    minAudioSize: 256,
  });
});

describe('STTRegistry.configureCache 参数校验', () => {
  it('拒绝负/非整数 maxEntries 与非法 ttl/minAudioSize', () => {
    for (const config of [
      { maxEntries: -1 },
      { maxEntries: 1.5 },
      { maxEntries: Number.NaN },
      { ttlMs: 0 },
      { ttlMs: -1 },
      { ttlMs: Number.NaN },
      { minAudioSize: -1 },
      { minAudioSize: Number.NaN },
      { minAudioSize: Infinity },
    ]) {
      expect(() => STTRegistry.configureCache(config)).toThrow(RangeError);
    }
  });

  it('合法配置仍可设置并正常返回统计', () => {
    expect(() =>
      STTRegistry.configureCache({
        maxEntries: 50,
        ttlMs: 300000,
        minAudioSize: 256,
      })
    ).not.toThrow();
    expect(STTRegistry.getCacheStats().size).toBe(0);
  });
});
