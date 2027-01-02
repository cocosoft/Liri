import { describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { utimesSync, writeFileSync } from 'node:fs';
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

  it('大值自动 gzip 压缩；超过容量上限清理最旧缓存文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-'));
    try {
      const cache = new SessionLogPersistentCache<{ payload: string }>(dir, {
        compressThresholdBytes: 1024,
      });
      const big = 'x'.repeat(80_000);
      await cache.set('big', id, { payload: big });
      const files = await readdir(dir);
      expect(files.length).toBe(1);
      expect(files[0].endsWith('.json.gz')).toBe(true);
      const fresh = new SessionLogPersistentCache<{ payload: string }>(dir);
      expect(await fresh.get('big', id)).toEqual({ payload: big });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const pruneDir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-prune-'));
    try {
      const cache = new SessionLogPersistentCache<{ payload: string }>(
        pruneDir,
        {
          maxTotalBytes: 1200,
          compressThresholdBytes: 1024 * 1024,
          pruneIntervalMs: 0,
        }
      );
      await cache.set(
        'stats',
        { ...id, sessionId: 'old' },
        {
          payload: 'a'.repeat(500),
        }
      );
      await new Promise((r) => setTimeout(r, 20));
      await cache.set(
        'stats',
        { ...id, sessionId: 'new' },
        {
          payload: 'b'.repeat(500),
        }
      );
      const fresh = new SessionLogPersistentCache<{ payload: string }>(
        pruneDir,
        {
          compressThresholdBytes: 1024 * 1024,
        }
      );
      expect(
        await fresh.get('stats', { ...id, sessionId: 'old' })
      ).toBeUndefined();
      expect(await fresh.get('stats', { ...id, sessionId: 'new' })).toEqual({
        payload: 'b'.repeat(500),
      });
    } finally {
      await rm(pruneDir, { recursive: true, force: true });
    }
  });

  it('按 maxAgeMs 清理过期缓存并同步移除内存条目', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-age-'));
    try {
      const cache = new SessionLogPersistentCache<{ v: number }>(dir, {
        maxAgeMs: 1000,
        pruneIntervalMs: 0,
      });
      await cache.set('stats', { ...id, sessionId: 's-old' }, { v: 1 });
      const oldFile = (await readdir(dir)).find((f) => f.startsWith('s-old.'));
      expect(oldFile).toBeDefined();
      const aged = new Date(Date.now() - 10_000);
      utimesSync(join(dir, oldFile!), aged, aged);
      expect(await cache.get('stats', { ...id, sessionId: 's-old' })).toEqual({
        v: 1,
      });
      await cache.set('stats', { ...id, sessionId: 's-new' }, { v: 2 });
      expect(
        await cache.get('stats', { ...id, sessionId: 's-old' })
      ).toBeUndefined();
      const fresh = new SessionLogPersistentCache<{ v: number }>(dir, {
        maxAgeMs: 1000,
        pruneIntervalMs: 0,
      });
      expect(
        await fresh.get('stats', { ...id, sessionId: 's-old' })
      ).toBeUndefined();
      expect(await fresh.get('stats', { ...id, sessionId: 's-new' })).toEqual({
        v: 2,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('缓存 schema 升级：忽略旧版本文件并写入新版本文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-version-'));
    try {
      writeFileSync(
        join(dir, 'sess-1.stats.v1.json'),
        JSON.stringify({
          version: 1,
          identity: id,
          checksum: 'stale',
          value: { old: true },
        }),
        'utf8'
      );
      const cache = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await cache.get('stats', id)).toBeUndefined();
      await cache.set('stats', id, { n: 2 });
      const files = await readdir(dir);
      expect(files.some((f) => f.includes('.v4.'))).toBe(true);
      const fresh = new SessionLogPersistentCache<{ n: number }>(dir);
      expect(await fresh.get('stats', id)).toEqual({ n: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removeSession 清理指定会话的内存与磁盘缓存，不影响其他会话', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liri-proj-cache-remove-'));
    try {
      const cache = new SessionLogPersistentCache<{ v: number }>(dir);
      await cache.set('stats', { ...id, sessionId: 's-del' }, { v: 1 });
      await cache.set('stats', { ...id, sessionId: 's-keep' }, { v: 2 });
      await cache.set('outline', { ...id, sessionId: 's-del' }, { v: 3 });
      await cache.set(
        'global-event-index:rev',
        { ...id, sessionId: '__global__' },
        { v: 9 }
      );
      expect(await cache.get('stats', { ...id, sessionId: 's-del' })).toEqual({
        v: 1,
      });
      await cache.removeSession('s-del');
      await cache.removeSession('__global__');
      expect(
        await cache.get('stats', { ...id, sessionId: 's-del' })
      ).toBeUndefined();
      expect(
        await cache.get('outline', { ...id, sessionId: 's-del' })
      ).toBeUndefined();
      expect(
        await cache.get('global-event-index:rev', {
          ...id,
          sessionId: '__global__',
        })
      ).toBeUndefined();
      const fresh = new SessionLogPersistentCache<{ v: number }>(dir);
      expect(
        await fresh.get('stats', { ...id, sessionId: 's-del' })
      ).toBeUndefined();
      expect(await fresh.get('stats', { ...id, sessionId: 's-keep' })).toEqual({
        v: 2,
      });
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
