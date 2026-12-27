import { describe, expect, it } from 'bun:test';

import { TtlCache } from '../src/core/spi/CacheService';

describe('TtlCache 容量边界', () => {
  it('maxSize<=0 不缓存任何条目，正容量保持 FIFO 淘汰', () => {
    const zero = new TtlCache<string>(0);
    zero.set('k', 'v');
    expect(zero.size()).toBe(0);
    expect(zero.get('k')).toBeNull();
    expect(zero.has('k')).toBe(false);

    const nan = new TtlCache<string>(Number.NaN);
    nan.set('k', 'v');
    expect(nan.size()).toBe(0);

    const one = new TtlCache<string>(1);
    one.set('a', '1');
    one.set('b', '2');
    expect(one.size()).toBe(1);
    expect(one.get('a')).toBeNull();
    expect(one.get('b')).toBe('2');
  });

  it('ttlMs/defaultTtlMs 为 NaN 时回退默认 TTL，不产生永不过期条目', () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const cache = new TtlCache<string>(10, 1000);
      cache.set('k', 'v', Number.NaN);
      expect(cache.has('k')).toBe(true);
      now += 1500;
      expect(cache.has('k')).toBe(false);
      expect(cache.get('k')).toBeNull();

      const fallback = new TtlCache<string>(10, Number.NaN);
      fallback.set('k', 'v');
      expect(fallback.has('k')).toBe(true);
      now += 300_001;
      expect(fallback.has('k')).toBe(false);
    } finally {
      Date.now = originalNow;
    }
  });
});
