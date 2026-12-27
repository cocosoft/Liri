import { describe, expect, it } from 'bun:test';

import { MemoryCache } from '../src/core/utils/Performance';

describe('MemoryCache 值往返', () => {
  it('缓存 null 可由 get 原样返回，缺失键返回 undefined', () => {
    const cache = new MemoryCache<string | null>({ maxAge: 1000 });
    cache.set('k', null);
    expect(cache.has('k')).toBe(true);
    expect(cache.get('k')).toBeNull();
    expect(cache.get('missing')).toBeUndefined();
  });

  it('falsy 值原样返回，过期条目被清理', () => {
    const cache = new MemoryCache<number | string | boolean>();
    cache.set('zero', 0);
    cache.set('empty', '');
    cache.set('no', false);
    expect(cache.get('zero')).toBe(0);
    expect(cache.get('empty')).toBe('');
    expect(cache.get('no')).toBe(false);

    cache.set('expired', 'v', -1);
    expect(cache.has('expired')).toBe(false);
    expect(cache.get('expired')).toBeUndefined();
  });
});
