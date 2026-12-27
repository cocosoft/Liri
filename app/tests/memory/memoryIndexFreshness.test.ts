/**
 * GitHub #177：跨进程索引刷新
 * 主应用/MCP/CLI 共享目录时，已有索引的读取方无需重启即可看到新增/更新/删除。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import {
  MemoryRetrieverImpl,
  type MemorySearchConfig,
} from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-index-freshness-'));
  dirs.push(dir);
  return dir;
}

function makeConfig(): MemorySearchConfig {
  return {
    sources: ['memory'],
    query: {
      maxResults: 10,
      minScore: 0.01,
      hybrid: { enabled: false, vectorWeight: 0.5, textWeight: 0.5 },
      mmr: { enabled: false, lambda: 0.5 },
      temporalDecay: { enabled: false, halfLifeDays: 30, minScore: 0.1 },
    },
    cache: { enabled: false, maxEntries: 0 },
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('跨进程索引新鲜度（#177）', () => {
  it('writer 新增/删除后，已加载索引的 reader 检索自动刷新', async () => {
    const dir = makeDir();
    const writer = new MemoryManagerImpl(dir);
    const first = await writer.createMemory({
      content: '跨进程记忆 alpha 关键字',
      metadata: createMemoryMetadata({ name: 'alpha', type: 'decision' }),
    });

    const reader = new MemoryRetrieverImpl(dir, makeConfig());
    await reader.loadIndex();
    expect((await reader.retrieve('alpha', 10)).map((m) => m.id)).toContain(
      first.id
    );

    // writer 新增
    const second = await writer.createMemory({
      content: '跨进程记忆 beta 关键字',
      metadata: createMemoryMetadata({ name: 'beta', type: 'decision' }),
    });
    const afterAdd = await reader.retrieve('beta', 10);
    expect(afterAdd.map((m) => m.id)).toContain(second.id);

    // writer 删除：reader 不应再召回已删条目
    await writer.deleteMemory(first.id);
    const afterDelete = await reader.retrieve('alpha', 10);
    expect(afterDelete.map((m) => m.id)).not.toContain(first.id);
  });
});
