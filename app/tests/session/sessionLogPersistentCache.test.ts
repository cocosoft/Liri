import { describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionLogPersistentCache } from '../../../packages/service/src/session/kernel/SessionLogPersistentCache';

const id = {
  sessionId: 'sess-1',
  generation: 1,
  lastSeq: 10,
  eventCount: 10,
};

describe('SessionLogPersistentCache 持久化投影缓存', () => {
  it('跨实例命中；身份变化失效；可覆盖更新', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-'));
    try {
      const a = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await a.get('stats', id)).toBeUndefined();
      await a.set('stats', id, { n: 42 });
      const b = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await b.get('stats', id)).toEqual({ n: 42 });
      expect(
        await b.get('stats', { ...id, lastSeq: 11, eventCount: 11 })
      ).toBeUndefined();
      await b.set('stats', id, { n: 43 });
      const c = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await c.get('stats', id)).toEqual({ n: 43 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('缓存文件损坏/校验失败时返回未命中并清理/重建', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-'));
    try {
      const cache = new SessionLogPersistentCache<{ n: number }>(dir);
      await cache.set('outline', id, { n: 1 });
      const files = await readdir(dir);
      expect(files.length).toBe(1);
      await writeFile(join(dir, files[0]), '{broken', 'utf8');
      const fresh = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await fresh.get('outline', id)).toBeUndefined();
      await fresh.set('outline', id, { n: 2 });
      expect(
        await new SessionLogPersistentCache<{ n: number }>(dir).get(
          'outline',
          id
        )
      ).toEqual({ n: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
