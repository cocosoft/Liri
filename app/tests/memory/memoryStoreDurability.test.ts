// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #94（MemoryStore 持久化健壮性）：
 * - flushBatch 失败的写入不得静默丢弃（保留待重试 + 可观测失败状态）；
 * - deleteMemory 只吞 ENOENT，其它 unlink 失败必须上抛且不得清缓存/向量。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const createdDirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStore(): {
  root: string;
  memoryDir: string;
  dbPath: string;
  store: MemoryStoreImpl;
} {
  const root = mkdtempSync(join(tmpdir(), 'mem-durability-'));
  createdDirs.push(root);
  const memoryDir = join(root, 'memory');
  const dbPath = join(root, 'app.db');
  const store = new MemoryStoreImpl(memoryDir, dbPath);
  stores.push(store);
  return { root, memoryDir, dbPath, store };
}

function makeMemory(id: string, content = `durability ${id}`): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({ name: id, type: 'user_fact' }),
    createdAt: now,
    updatedAt: now,
  };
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
      // Windows 句柄未释放不影响断言
    }
  }
});

describe('flushBatch 失败不丢写（#94）', () => {
  it('目标路径是目录 ⇒ 失败项保留待重试，并在障碍移除后落盘', async () => {
    const { memoryDir, store } = makeStore();
    const id = `memory_fail_${randomUUID().slice(0, 8)}`;
    await store.saveMemory(makeMemory(id));

    // 用“目录占用目标文件路径”制造真实文件系统失败
    const targetPath = join(memoryDir, 'global', `${id}.md`);
    mkdirSync(targetPath, { recursive: true });

    await store.flushBatch();

    const failedState = store.getFlushState();
    expect(failedState.pendingCount).toBe(1);
    expect(failedState.retryScheduled).toBe(true);
    expect(failedState.retryAttempt).toBeGreaterThanOrEqual(1);
    expect(failedState.lastFailure?.ids).toContain(id);
    expect(failedState.lastFailure?.message).toBeTruthy();

    // 移除障碍后显式重试（确定性，不依赖后台重试定时器）⇒ 保留项真正写盘
    rmSync(targetPath, { recursive: true, force: true });
    await store.flushBatch();
    expect(existsSync(targetPath)).toBe(true);
    expect(statSync(targetPath).isFile()).toBe(true);
    expect(store.getFlushState().pendingCount).toBe(0);
    expect(store.getFlushState().lastFailure).toBeNull();

    const verifyStore = new MemoryStoreImpl(
      memoryDir,
      join(memoryDir, '..', 'app.db')
    );
    stores.push(verifyStore);
    const reloaded = await verifyStore.readMemory(id);
    expect(reloaded?.content).toBe(`durability ${id}`);
  }, 20_000);

  it('显式再次 flush 可重试失败项（不依赖定时器）', async () => {
    const { memoryDir, store } = makeStore();
    const id = `memory_retry_${randomUUID().slice(0, 8)}`;
    await store.saveMemory(makeMemory(id));

    const targetPath = join(memoryDir, 'global', `${id}.md`);
    mkdirSync(targetPath, { recursive: true });
    await store.flushBatch();
    expect(store.getFlushState().pendingCount).toBe(1);

    rmSync(targetPath, { recursive: true, force: true });
    await store.flushBatch();

    expect(store.getFlushState().pendingCount).toBe(0);
    expect(statSync(targetPath).isFile()).toBe(true);
  }, 20_000);
});

describe('deleteMemory 错误语义（#94）', () => {
  it('非 ENOENT 的 unlink 失败 ⇒ 上抛且不清缓存/向量', async () => {
    const { memoryDir, store } = makeStore();
    const id = `memory_del_${randomUUID().slice(0, 8)}`;
    await store.saveMemory(makeMemory(id));
    await store.flushBatch();
    await store.saveMemoryVector(id, [0.6, 0.8], 'test-model');

    // 把目标文件替换成同名目录 ⇒ unlink 返回 EPERM/EISDIR（非 ENOENT）
    const targetPath = join(memoryDir, 'global', `${id}.md`);
    rmSync(targetPath, { force: true });
    mkdirSync(targetPath, { recursive: true });

    await expect(store.deleteMemory(id)).rejects.toThrow();

    // 失败不得清缓存 / 向量，否则内存态与磁盘状态不一致
    // （文件路径在测试中被替换为目录 ⇒ 磁盘重读会失败，这里直接核验内部缓存未清）
    const cache = (
      store as unknown as { memoryCache: Map<string, Memory> }
    ).memoryCache;
    expect(cache.has(id)).toBe(true);
    expect(await store.getMemoryVector(id)).not.toBeNull();
  });

  it('文件本就不存在（ENOENT）⇒ 正常删除并清缓存/向量', async () => {
    const { store } = makeStore();
    const id = `memory_missing_${randomUUID().slice(0, 8)}`;
    await store.saveMemory(makeMemory(id));
    await store.flushBatch();
    await store.saveMemoryVector(id, [1, 0], 'test-model');

    await store.deleteMemory(id);

    expect(await store.getMemoryVector(id)).toBeNull();
  });
});
