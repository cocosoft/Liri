/**
 * SearchCache 非法 TTL 不产生永不过期条目回归（issue #2486）。
 */
import { describe, expect, it } from 'bun:test';
import { SearchCache } from '@openliri/knowledge/search/SearchCache';

describe('SearchCache TTL 边界（issue #2486）', () => {
  it('NaN/Infinity/非数字 TTL 不缓存；正常 TTL 可命中并过期', async () => {
    for (const ttl of [Number.NaN, Infinity, -1, 0]) {
      const cache = new SearchCache<string>(ttl, 10);
      cache.set('k', 'v');
      expect(cache.get('k')).toBeUndefined();
    }

    const cache = new SearchCache<string>(20, 10);
    cache.set('k', 'v');
    expect(cache.get('k')).toBe('v');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cache.get('k')).toBeUndefined();
  });
});
