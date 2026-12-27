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
});
