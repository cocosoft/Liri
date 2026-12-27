import { describe, expect, it } from 'bun:test';

import { SessionCache } from '../src/core/cache/SessionCache';

describe('SessionCache 容量与更新语义', () => {
  it('达到上限时更新已有 key 不淘汰其他 key', () => {
    const cache = new SessionCache<number>({ maxEntriesPerSession: 2 });
    cache.set('s', 'a', 1);
    cache.set('s', 'b', 2);

    cache.set('s', 'b', 3);

    expect(cache.get('s', 'b')).toBe(3);
    expect(cache.get('s', 'a')).toBe(1);
    expect(cache.sessionSize('s')).toBe(2);
  });

  it('达到上限时新增 key 仍按插入序淘汰最旧 key', () => {
    const cache = new SessionCache<number>({ maxEntriesPerSession: 2 });
    cache.set('s', 'a', 1);
    cache.set('s', 'b', 2);

    cache.set('s', 'c', 3);

    expect(cache.get('s', 'a')).toBeUndefined();
    expect(cache.get('s', 'b')).toBe(2);
    expect(cache.get('s', 'c')).toBe(3);
    expect(cache.sessionSize('s')).toBe(2);
  });

  it('maxEntriesPerSession<=0 不缓存任何条目', () => {
    for (const maxEntriesPerSession of [0, -1, Number.NaN]) {
      const cache = new SessionCache<number>({ maxEntriesPerSession });
      cache.set('s', 'a', 1);
      expect(cache.sessionSize('s')).toBe(0);
      expect(cache.get('s', 'a')).toBeUndefined();
      expect(cache.has('s', 'a')).toBe(false);
    }
  });

  it('已缓存 undefined 值仍视为命中（has=true，getOrSet 不重复执行 factory）', () => {
    const cache = new SessionCache<undefined>();
    let existingFactoryCalls = 0;
    cache.set('s', 'k', undefined);
    expect(cache.has('s', 'k')).toBe(true);
    expect(cache.get('s', 'k')).toBeUndefined();

    cache.getOrSet('s', 'k', () => {
      existingFactoryCalls++;
      return undefined;
    });
    expect(existingFactoryCalls).toBe(0);

    const cache2 = new SessionCache<undefined>();
    let factoryCalls = 0;
    cache2.getOrSet('s', 'k', () => {
      factoryCalls++;
      return undefined;
    });
    cache2.getOrSet('s', 'k', () => {
      factoryCalls++;
      return undefined;
    });
    expect(factoryCalls).toBe(1);
    expect(cache2.has('s', 'k')).toBe(true);
  });

  it('ttlMs 为 NaN 时回退默认 TTL，不产生永不过期条目', () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const cache = new SessionCache<string>({ ttlMs: Number.NaN });
      cache.set('s', 'k', 'v');
      expect(cache.has('s', 'k')).toBe(true);
      now += 5 * 60 * 1000 + 1;
      expect(cache.has('s', 'k')).toBe(false);

      const perEntry = new SessionCache<string>({ ttlMs: 1000 });
      perEntry.set('s', 'k', 'v', Number.NaN);
      expect(perEntry.has('s', 'k')).toBe(true);
      now += 1500;
      expect(perEntry.has('s', 'k')).toBe(false);
      expect(perEntry.get('s', 'k')).toBeUndefined();
    } finally {
      Date.now = originalNow;
    }
  });

  it('cleanupIntervalMs 非法/非正回退默认值，小数向下取整', () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    let capturedDelay: number | undefined;
    globalThis.setInterval = ((_fn: () => void, delay?: number) => {
      capturedDelay = delay;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = (() => {}) as unknown as typeof clearInterval;

    const caches: SessionCache<number>[] = [];
    try {
      for (const cleanupIntervalMs of [Number.NaN, 0]) {
        const cache = new SessionCache<number>({ cleanupIntervalMs });
        caches.push(cache);
        cache.startCleanup();
        expect(capturedDelay).toBe(60_000);
      }

      const fractional = new SessionCache<number>({
        cleanupIntervalMs: 5000.9,
      });
      caches.push(fractional);
      fractional.startCleanup();
      expect(capturedDelay).toBe(5000);
    } finally {
      for (const cache of caches) cache.stopCleanup();
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });
});
