// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #102：SQLite 向量索引全量覆写语义 + 失败回滚 + 连接关闭。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';

const createdDirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStore(): MemoryStoreImpl {
  const root = mkdtempSync(join(tmpdir(), 'mem-vector-overwrite-'));
  createdDirs.push(root);
  const store = new MemoryStoreImpl(join(root, 'memory'), join(root, 'app.db'));
  stores.push(store);
  return store;
}

afterEach(async () => {
  while (stores.length > 0) {
    const store = stores.pop()!;
    try {
      await store.close();
    } catch {
      // 关闭失败不影响断言
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 句柄未即时释放不影响断言
    }
  }
});

describe('saveVectorIndex 全量覆写（#102）', () => {
  it('不在本次输入中的旧行被删除（不再残留）', async () => {
    const store = makeStore();
    await store.saveVectorIndex({
      a: { vector: [1, 0], model: 'm', timestamp: '2026-01-01T00:00:00.000Z' },
      b: { vector: [0, 1], model: 'm', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(Object.keys(await store.loadVectorIndex()).sort()).toEqual([
      'a',
      'b',
    ]);

    await store.saveVectorIndex({
      a: { vector: [1, 0], model: 'm', timestamp: '2026-01-02T00:00:00.000Z' },
    });

    expect(Object.keys(await store.loadVectorIndex())).toEqual(['a']);
    expect(await store.getMemoryVector('b')).toBeNull();
    expect(await store.getMemoryVector('a')).toEqual({
      vector: [1, 0],
      model: 'm',
      timestamp: '2026-01-02T00:00:00.000Z',
    });
  });

  it('写入中途异常 ⇒ 事务回滚，旧索引保持完整', async () => {
    const store = makeStore();
    await store.saveVectorIndex({
      a: { vector: [1, 2], model: 'm', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    // JSON.stringify 循环引用在写第二行时抛错 ⇒ 必须 ROLLBACK，不能留下 DELETE 后的空表
    const circular: unknown[] = [];
    circular.push(circular);
    await expect(
      store.saveVectorIndex({
        a: {
          vector: [9, 9],
          model: 'm',
          timestamp: '2026-01-02T00:00:00.000Z',
        },
        bad: {
          vector: circular as unknown as number[],
          model: 'm',
          timestamp: '2026-01-02T00:00:00.000Z',
        },
      })
    ).rejects.toThrow();

    const loaded = await store.loadVectorIndex();
    expect(Object.keys(loaded)).toEqual(['a']);
    expect(loaded.a.vector).toEqual([1, 2]);
  });

  it('close 幂等；关闭后再次使用会重新打开连接', async () => {
    const store = makeStore();
    await store.saveMemoryVector('m1', [0.6, 0.8], 'test-model');

    await store.close();
    await store.close();

    const loaded = await store.loadVectorIndex();
    expect(loaded.m1.vector).toEqual([0.6, 0.8]);
  });
});
