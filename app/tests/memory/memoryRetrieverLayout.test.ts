/**
 * GitHub #86：检索索引重建扫描目录布局 + 启动加载竞态回归。
 *
 * - 记忆按 `<memoryDir>/global/<id>.md` 与 `<memoryDir>/sessions/<sessionId>/<id>.md` 落盘；
 *   重建必须扫描这两层，并跳过 MEMORY.md / wiki / .trash 等非记忆文件。
 * - 写入后触发 sync/dream 类 `buildMemoryIndex()` 不得把历史索引清空。
 * - 构造函数 fire-and-forget 的 `loadIndex()` 与 `updateIndex()` / `removeFromIndex()`
 *   并发时，不得丢失内存中的变更，也不得复活已移除的 id。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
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

const createdDirs: string[] = [];

function makeRoot(prefix = 'memory-layout-'): string {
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
      hybrid: { enabled: false, vectorWeight: 0.5, textWeight: 0.5 },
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

function ids(retriever: MemoryRetrieverImpl): string[] {
  return Array.from(retriever.getMemoryIndex().keys());
}

describe('检索索引重建：记忆目录布局（#86）', () => {
  it('扫描 global/*.md 与 sessions/*/*.md，跳过 wiki / .trash / MEMORY.md', async () => {
    const dir = makeRoot();
    const store = new MemoryStoreImpl(dir);
    await store.saveMemory(makeMemory('global-1', '部署窗口 每周二 三点'));
    await store.saveMemory(
      makeMemory('session-1', '发布流程 先跑门禁', { sessionId: 'sess-a' })
    );
    await store.flushBatch();

    // 干扰项：wiki 子目录、.trash、顶层 MEMORY.md 索引都不是记忆条目
    mkdirSync(join(dir, 'global', 'wiki'), { recursive: true });
    writeFileSync(
      join(dir, 'global', 'wiki', 'decision.md'),
      '---\nid: wiki-1\nname: wiki\n---\n不应被扫描',
      'utf-8'
    );
    mkdirSync(join(dir, '.trash'), { recursive: true });
    writeFileSync(
      join(dir, '.trash', 'trash-1.md'),
      '---\nid: trash-1\nname: trash\n---\n不应被扫描',
      'utf-8'
    );
    await store.updateMemoryIndex();

    const retriever = new MemoryRetrieverImpl(dir, makeConfig());
    await retriever.buildMemoryIndex();

    expect(retriever.getIndexSize()).toBe(2);
    expect(ids(retriever).sort()).toEqual(['global-1', 'session-1']);

    const globalHits = await retriever.retrieve('部署窗口', 10);
    expect(globalHits.map((m) => m.id)).toContain('global-1');
    const sessionHits = await retriever.retrieve('发布流程', 10);
    expect(sessionHits.map((m) => m.id)).toContain('session-1');
  });

  it('写入后 buildMemoryIndex（sync/dream 类调用）保留已有检索历史', async () => {
    const dir = makeRoot();
    const manager = new MemoryManagerImpl(dir);
    manager.getRetriever().setSearchConfig(makeConfig());

    await manager.createMemory({
      content: '部署窗口 每周二 三点',
      metadata: createMemoryMetadata({ name: '部署窗口', type: 'decision' }),
    });
    await manager.createMemory({
      content: '发布流程 先跑门禁',
      metadata: createMemoryMetadata({ name: '发布流程', type: 'decision' }),
    });

    const retriever = manager.getRetriever();
    expect(retriever.getIndexSize()).toBe(2);

    await manager.buildMemoryIndex();

    expect(retriever.getIndexSize()).toBe(2);
    const hits = await retriever.retrieve('部署窗口', 10);
    expect(hits.some((m) => m.content.includes('部署窗口'))).toBe(true);
  });

  it('扫描结果为空时不覆盖已有非空索引（防止布局失配清空）', async () => {
    const dir = makeRoot();
    const retriever = new MemoryRetrieverImpl(dir, makeConfig());
    retriever.updateIndex(makeMemory('kept', '部署窗口 每周二'));

    await retriever.loadIndex();
    await retriever.scanMemoryDirectory();

    expect(retriever.getIndexSize()).toBe(1);
    expect(ids(retriever)).toEqual(['kept']);
  });
});

describe('检索索引启动加载竞态（#86）', () => {
  it('加载期间 updateIndex 的新条目不被旧索引覆盖', async () => {
    const dir = makeRoot();
    const writer = new MemoryRetrieverImpl(dir, makeConfig());
    writer.updateIndex(makeMemory('loaded', '部署窗口 三点'));
    await writer.saveIndex();

    const reader = new MemoryRetrieverImpl(dir, makeConfig());
    // 构造函数已发起异步 loadIndex；此刻同步写入新条目
    reader.updateIndex(makeMemory('fresh', '发布流程 门禁'));

    await reader.loadIndex();
    // 给可能仍在途的构造期加载留出落定时间
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(ids(reader)).toContain('loaded');
    expect(ids(reader)).toContain('fresh');
  });

  it('加载期间 removeFromIndex 的条目不会被索引文件复活', async () => {
    const dir = makeRoot();
    const writer = new MemoryRetrieverImpl(dir, makeConfig());
    writer.updateIndex(makeMemory('keep', '部署窗口 三点'));
    writer.updateIndex(makeMemory('drop', '发布流程 门禁'));
    await writer.saveIndex();

    const reader = new MemoryRetrieverImpl(dir, makeConfig());
    reader.removeFromIndex('drop');

    await reader.loadIndex();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(ids(reader)).toContain('keep');
    expect(ids(reader)).not.toContain('drop');
  });
});
