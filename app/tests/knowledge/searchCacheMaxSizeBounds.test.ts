/**
 * Issue #1432：SearchCache maxSize<=0/NaN 容量边界。
 */
import { describe, expect, it } from 'bun:test';
import { SearchCache } from '@openliri/knowledge/search/SearchCache';

describe('SearchCache 容量边界', () => {
  it('maxSize 0/-1/NaN 不缓存；正常容量淘汰不回归', () => {
    for (const maxSize of [0, -1, Number.NaN]) {
      const cache = new SearchCache<number>(1000, maxSize);
      cache.set('a', 1);
      cache.set('b', 2);
      expect(cache.size).toBe(0);
      expect(cache.get('a')).toBeUndefined();
      expect(cache.get('b')).toBeUndefined();
    }

    const cache2 = new SearchCache<number>(1000, 2);
    cache2.set('a', 1);
    cache2.set('b', 2);
    cache2.set('c', 3);
    expect(cache2.size).toBe(2);
    expect(cache2.get('a')).toBeUndefined();
    expect(cache2.get('b')).toBe(2);
    expect(cache2.get('c')).toBe(3);
  });
});
