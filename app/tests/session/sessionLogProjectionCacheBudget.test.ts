import { describe, expect, test } from 'bun:test';
import { SessionLogProjectionCache } from '@modules/session/kernel/SessionLogProjectionCache';

const id = (sessionId: string) => ({
  sessionId,
  generation: 1,
  lastSeq: 1,
  eventCount: 1,
});

describe('#2919 SessionLogProjectionCache 字节/条目预算与归因统计', () => {
  test('超过 maxBytes 的单值拒绝缓存并计数，不挤占其他会话', () => {
    const cache = new SessionLogProjectionCache<string>(8, 200);
    cache.set('raw', id('small'), 'x'.repeat(80));
    cache.set('raw', id('huge'), 'y'.repeat(500));
    const stats = cache.getStats();
    expect(stats.entries).toBe(1);
    expect(stats.rejectedOversize).toBe(1);
    expect(stats.approxBytes).toBeLessThanOrEqual(200);
    expect(stats.topSessions.map((s) => s.sessionId)).toEqual(['small']);
    expect(cache.get('raw', id('huge'))).toBeUndefined();
  });

  test('超过 maxEntries 或总字节预算时按 LRU 淘汰并给出 topSessions', () => {
    const cache = new SessionLogProjectionCache<string>(10, 180);
    cache.set('raw', id('s1'), 'a'.repeat(60));
    cache.set('raw', id('s2'), 'b'.repeat(60));
    cache.set('raw', id('s3'), 'c'.repeat(60));
    const stats = cache.getStats();
    expect(stats.entries).toBeLessThanOrEqual(3);
    expect(stats.approxBytes).toBeLessThanOrEqual(180);
    expect(stats.topSessions.length).toBeGreaterThan(0);
    expect(stats.evictions).toBeGreaterThan(0);
  });
});

  test('#2919 clearAll 清空所有已实例化投影缓存且归零字节', () => {
    const a = new SessionLogProjectionCache<string>(4, 1000, 'a');
    const b = new SessionLogProjectionCache<string>(4, 1000, 'b');
    a.set('raw', id('s1'), 'x'.repeat(50));
    b.set('raw', id('s2'), 'y'.repeat(50));
    const cleared = SessionLogProjectionCache.clearAll();
    expect(cleared).toBeGreaterThanOrEqual(2);
    expect(a.getStats().entries).toBe(0);
    expect(b.getStats().entries).toBe(0);
    expect(a.getStats().approxBytes).toBe(0);
  });

