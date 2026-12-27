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
});
