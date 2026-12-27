/**
 * GitHub #87：冷存储归档的并发与写失败安全性。
 *
 * 回归点：
 * - archive() 原先是并发的 readAll/writeAll ⇒ 并发归档互相覆盖（丢数据）；
 * - pruneOldMemories 用 Promise.allSettled 并行归档，且写文件非原子；
 * - 归档失败时仍可能删除源记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ColdStorage, pruneOldMemories } from '@modules/dream/ColdStorage';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dream-cold-'));
  dirs.push(dir);
  return dir;
}

function memory(id: string, updatedAtMs: number) {
  return {
    id,
    content: `content-${id}`,
    metadata: {} as Record<string, unknown>,
    createdAt: new Date(updatedAtMs),
    updatedAt: new Date(updatedAtMs),
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ColdStorage 并发归档', () => {
  it('并发 archive 多实例同路径仍保留全部 N 条', async () => {
    const storagePath = join(tempDir(), 'cold_memories.json');
    const first = new ColdStorage(storagePath);
    const second = new ColdStorage(storagePath);
    const count = 10;

    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        (i % 2 === 0 ? first : second).archive(memory(`m${i}`, Date.now()))
      )
    );

    expect(await first.count()).toBe(count);
    expect(await second.getArchivedIds()).toEqual(
      new Set(Array.from({ length: count }, (_, i) => `m${i}`))
    );
  });

  it('archiveBatch 单次事务写入全部条目', async () => {
    const storage = new ColdStorage(join(tempDir(), 'cold_memories.json'));
    const count = 25;

    await storage.archiveBatch(
      Array.from({ length: count }, (_, i) => memory(`batch_${i}`, Date.now()))
    );

    expect(await storage.count()).toBe(count);
  });
});

describe('pruneOldMemories 归档事务', () => {
  const old = Date.now() - 70 * 24 * 60 * 60 * 1000;

  it('只在归档 ID 已提交到冷存储后才删除源记忆', async () => {
    const storage = new ColdStorage(join(tempDir(), 'cold_memories.json'));
    const memories = [
      memory('old_1', old),
      memory('old_2', old),
      memory('recent', Date.now()),
    ];
    const deleted: string[] = [];
    const manager = {
      getAllMemories: async () => memories,
      deleteMemory: async (id: string) => {
        // 删除时必须已在注入的冷存储中可见
        expect((await storage.getArchivedIds()).has(id)).toBe(true);
        deleted.push(id);
      },
    };

    const archived = await pruneOldMemories(manager, storage);

    expect(archived).toBe(2);
    expect(deleted.sort()).toEqual(['old_1', 'old_2']);
    expect(await storage.count()).toBe(2);
    expect(await storage.getArchivedIds()).toEqual(new Set(['old_1', 'old_2']));
  });

  it('归档写入失败时不删除任何源记忆', async () => {
    const dir = tempDir();
    const blocker = join(dir, 'blocked');
    writeFileSync(blocker, 'not a directory', 'utf-8');
    const storage = new ColdStorage(join(blocker, 'cold_memories.json'));
    const memories = [memory('old_1', old), memory('old_2', old)];
    const deleted: string[] = [];
    const manager = {
      getAllMemories: async () => memories,
      deleteMemory: async (id: string) => {
        deleted.push(id);
      },
    };

    const archived = await pruneOldMemories(manager, storage);

    expect(archived).toBe(0);
    expect(deleted).toEqual([]);
  });
});
