/**
 * GitHub #107：记忆生命周期 —— 检索/TTL 回归。
 *
 * - 检索（retrieve / retrieveBySimilarity / hybridSearch）与索引重建应排除
 *   已过期（metadata.expiresAt <= now）和已弃用（metadata.deprecatedBy）的记忆。
 * - TTL 计时基准为最后活动时间 max(createdAt, updatedAt)，避免"早期创建、近期更新"
 *   的活跃记忆因创建时间过早被清理。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MemoryRetrieverImpl,
  type MemorySearchConfig,
} from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const DAY = 86_400_000;
const createdDirs: string[] = [];

function makeRoot(prefix = 'memory-lifecycle-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function makeConfig(): MemorySearchConfig {
  return {
    sources: ['memory'],
    query: {
      maxResults: 10,
      minScore: 0.01,
      hybrid: { enabled: true, vectorWeight: 0.5, textWeight: 0.5 },
      mmr: { enabled: false, lambda: 0.5 },
      temporalDecay: { enabled: false, halfLifeDays: 30, minScore: 0.1 },
    },
    cache: { enabled: false, maxEntries: 0 },
  };
}

function makeMemory(
  id: string,
  content: string,
  overrides: Partial<Memory['metadata']> = {}
): Memory {
  const now = new Date();
  const createdAt = overrides.createdAt ?? now;
  const updatedAt = overrides.updatedAt ?? now;
  return {
    id,
    content,
    metadata: createMemoryMetadata({
      name: id,
      description: '',
      type: 'decision',
      ...overrides,
      createdAt,
      updatedAt,
    }),
    createdAt,
    updatedAt,
  };
}

describe('生命周期检索过滤（#107）', () => {
  function buildRetriever(): MemoryRetrieverImpl {
    const dir = makeRoot();
    const retriever = new MemoryRetrieverImpl(dir, makeConfig());
    retriever.updateIndex(
      makeMemory('active', '部署窗口 每周二 三点 发布流程')
    );
    retriever.updateIndex(
      makeMemory('expired', '部署窗口 每周二 三点 发布流程', {
        expiresAt: new Date(Date.now() - 1_000),
      })
    );
    retriever.updateIndex(
      makeMemory('deprecated', '部署窗口 每周二 三点 发布流程', {
        deprecatedBy: 'active',
      })
    );
    return retriever;
  }

  it('retrieve 只返回未过期、未弃用的记忆', async () => {
    const retriever = buildRetriever();
    const hits = await retriever.retrieve('部署窗口', 10);
    expect(hits.map((m) => m.id)).toEqual(['active']);
  });

  it('retrieveBySimilarity 只返回未过期、未弃用的记忆', async () => {
    const retriever = buildRetriever();
    const hits = await retriever.retrieveBySimilarity('部署窗口', 10, 0);
    expect(hits.map((r) => r.memory.id)).toEqual(['active']);
  });

  it('hybridSearch 只返回未过期、未弃用的记忆', async () => {
    const retriever = buildRetriever();
    const hits = await retriever.hybridSearch('部署窗口', 10);
    expect(hits.map((m) => m.id)).toEqual(['active']);
  });

  it('索引重建排除过期与弃用文件（含 frontmatter.deprecatedBy）', async () => {
    const dir = makeRoot();
    const store = new MemoryStoreImpl(dir);
    await store.saveMemory(makeMemory('active', '部署窗口 每周二 三点'));
    await store.saveMemory(
      makeMemory('expired', '部署窗口 每周二 三点', {
        expiresAt: new Date(Date.now() - 1_000),
      })
    );
    await store.saveMemory(
      makeMemory('deprecated', '部署窗口 每周二 三点', {
        deprecatedBy: 'active',
      })
    );
    await store.flushBatch();

    const retriever = new MemoryRetrieverImpl(dir, makeConfig());
    await retriever.buildMemoryIndex();

    expect(Array.from(retriever.getMemoryIndex().keys())).toEqual(['active']);
    const hits = await retriever.retrieve('部署窗口', 10);
    expect(hits.map((m) => m.id)).toEqual(['active']);
  });

  it('维护期注入索引 MEMORY.md 不上榜已弃用记忆', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'global'), { recursive: true });
    const manager = new MemoryManagerImpl(dir);

    await manager.createMemory({
      content: '部署窗口 每周二 三点',
      metadata: createMemoryMetadata({ name: '活跃条目', type: 'decision' }),
    });
    await manager.createMemory({
      content: '旧的发布流程说明',
      metadata: createMemoryMetadata({
        name: '已弃用条目',
        type: 'decision',
        deprecatedBy: 'some-newer-memory',
      }),
    });

    await manager.runMaintenancePass();

    const index = readFileSync(join(dir, 'global', 'MEMORY.md'), 'utf-8');
    expect(index).toContain('活跃条目');
    expect(index).not.toContain('已弃用条目');
  });
});

describe('TTL 以最后活动时间为准（#107）', () => {
  it('创建早但近期更新的记忆不被 TTL 清理、也不计为即将过期', async () => {
    const dir = makeRoot();
    const now = new Date();
    const createdAt = new Date(now.getTime() - 120 * DAY);
    const store = new MemoryStoreImpl(dir);
    await store.saveMemory({
      id: 'recently-updated',
      content: '最近仍然活跃的记忆',
      metadata: createMemoryMetadata({
        name: '活跃记忆',
        type: 'conversation',
        createdAt,
        updatedAt: now,
      }),
      createdAt,
      updatedAt: now,
    });
    await store.flushBatch();

    const manager = new MemoryManagerImpl(dir);
    expect(await manager.cleanupExpiredMemories()).toBe(0);
    expect(await manager.getExpiringMemories()).toHaveLength(0);
    expect(await manager.getMemory('recently-updated')).not.toBeNull();
  });

  it('最后活动时间超过 TTL 的记忆仍会过期清理', async () => {
    const dir = makeRoot();
    const now = new Date();
    const createdAt = new Date(now.getTime() - 120 * DAY);
    const updatedAt = new Date(now.getTime() - 100 * DAY);
    const store = new MemoryStoreImpl(dir);
    await store.saveMemory({
      id: 'stale',
      content: '很久没有更新的记忆',
      metadata: createMemoryMetadata({
        name: '过期记忆',
        type: 'conversation',
        createdAt,
        updatedAt,
      }),
      createdAt,
      updatedAt,
    });
    await store.flushBatch();

    const manager = new MemoryManagerImpl(dir);
    expect(await manager.cleanupExpiredMemories()).toBe(1);
    expect(await manager.getMemory('stale')).toBeNull();
  });
});
