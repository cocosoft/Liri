/**
 * GitHub #496：单行向量数据损坏时跳过该行，不使全部向量加载失败。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@openliri/infra/external';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';

const dirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStore(): { store: MemoryStoreImpl; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'memory-vector-corrupt-'));
  dirs.push(root);
  const dbPath = join(root, 'app.db');
  const store = new MemoryStoreImpl(join(root, 'memory'), dbPath);
  stores.push(store);
  return { store, dbPath };
}

function corruptRow(dbPath: string, memoryId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const db = new Database(dbPath);
    db.run(
      "UPDATE memory_vectors SET vector = '{not-json' WHERE memory_id = ?",
      [memoryId],
      (err: Error | null) => {
        db.close();
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

afterEach(async () => {
  while (stores.length > 0) {
    try {
      await stores.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('持久化向量损坏行容错（#496）', () => {
  it('loadVectorIndex 跳过坏行保留正常行；getMemoryVector 坏行返回 null', async () => {
    const { store, dbPath } = makeStore();
    await store.saveVectorIndex({
      good: {
        vector: [1, 2],
        model: 'm',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      bad: {
        vector: [3, 4],
        model: 'm',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    });
    await store.close();
    await corruptRow(dbPath, 'bad');

    const loaded = await store.loadVectorIndex();
    expect(Object.keys(loaded)).toEqual(['good']);
    expect(loaded.good.vector).toEqual([1, 2]);
    expect(await store.getMemoryVector('bad')).toBeNull();
    expect((await store.getMemoryVector('good'))?.vector).toEqual([1, 2]);
  });
});
