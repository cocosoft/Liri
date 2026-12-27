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
});
