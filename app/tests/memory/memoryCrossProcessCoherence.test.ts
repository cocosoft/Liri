/**
 * GitHub #159：跨进程记忆读写一致性
 * - 外部/另一实例写入的新内容不得被 DriftDetector 回滚；
 * - LRU 缓存过期后必须重读磁盘，不能返回旧对象。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStorePair(): {
  dir: string;
  a: MemoryStoreImpl;
  b: MemoryStoreImpl;
} {
  const dir = mkdtempSync(join(tmpdir(), 'memory-cross-process-'));
  dirs.push(dir);
  const db = join(dir, 'app.db');
  const a = new MemoryStoreImpl(dir, db);
  const b = new MemoryStoreImpl(dir, db);
  stores.push(a, b);
  return { dir, a, b };
}

function mem(id: string, content: string): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({ name: id, type: 'decision' }),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(async () => {
  while (stores.length > 0)
    await stores
      .pop()!
      .close()
      .catch(() => {});
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('跨实例/跨进程记忆一致性（#159）', () => {
  it('另一实例更新后，缓存过的读取返回新内容且文件不被回滚', async () => {
    const { a, b } = makeStorePair();
    await a.saveMemory(mem('m1', '旧内容'));
    await a.flushBatch();

    // A 缓存旧内容
    expect((await a.readMemory('m1'))?.content).toBe('旧内容');

    // B（模拟另一进程/CLI/MCP）更新
    await b.saveMemory(mem('m1', '新内容 from B'));
    await b.flushBatch();

    const fromA = await a.readMemory('m1');
    expect(fromA?.content).toBe('新内容 from B');
    const filePath = join(dirs[dirs.length - 1], 'global', 'm1.md');
    expect(readFileSync(filePath, 'utf-8')).toContain('新内容 from B');
  });

  it('外部直接修改文件后，读取采纳新内容而不是回滚旧快照', async () => {
    const { a } = makeStorePair();
    await a.saveMemory(mem('m2', '旧内容'));
    await a.flushBatch();
    expect((await a.readMemory('m2'))?.content).toBe('旧内容');

    const root = dirs[dirs.length - 1];
    const filePath = join(root, 'global', 'm2.md');
    const original = readFileSync(filePath, 'utf-8');
    writeFileSync(
      filePath,
      original.replace('旧内容', '外部更新内容'),
      'utf-8'
    );

    // 缓存失效 + DriftDetector 采纳外部内容（不回滚）
    expect((await a.readMemory('m2'))?.content).toBe('外部更新内容');
    expect(readFileSync(filePath, 'utf-8')).toContain('外部更新内容');
  });
});
