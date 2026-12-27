/**
 * GitHub #178：过期/弃用记忆不得经 MemorySummarizer 注入，也不得成为精确去重目标。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemorySummarizer } from '@openliri/infra/memory/services/MemorySummarizer';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-summary-lifecycle-'));
  dirs.push(dir);
  return dir;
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

describe('MemorySummarizer 生命周期过滤（#178）', () => {
  it('过期与弃用记忆不出现在摘要（缓存与回退路径一致）', async () => {
    const manager = new MemoryManagerImpl(makeDir());
    await manager.createMemory({
      content: '活跃记忆内容 alpha',
      metadata: createMemoryMetadata({ name: 'active', type: 'user_fact' }),
    });
    await manager.createMemory({
      content: '过期记忆内容 expired',
      metadata: createMemoryMetadata({
        name: 'expired',
        type: 'user_fact',
        expiresAt: new Date(Date.now() - 60_000),
      }),
    });
    await manager.createMemory({
      content: '弃用记忆内容 deprecated',
      metadata: createMemoryMetadata({
        name: 'deprecated',
        type: 'user_fact',
        deprecatedBy: 'other-id',
      }),
    });

    const summarizer = new MemorySummarizer(manager);
    manager.recentSummaryCache = null;
    const fallback = await summarizer.getSummaries(10);
    const fallbackText = fallback.summaries.join('\n');
    expect(fallbackText).toContain('活跃记忆内容');
    expect(fallbackText).not.toContain('过期记忆内容');
    expect(fallbackText).not.toContain('弃用记忆内容');

    // 走缓存路径
    const cached = await summarizer.getSummaries(10);
    const cachedText = cached.summaries.join('\n');
    expect(cachedText).toContain('活跃记忆内容');
    expect(cachedText).not.toContain('过期记忆内容');
    expect(cachedText).not.toContain('弃用记忆内容');
  });

  it('与过期记忆同内容的新建应创建新条目，不复用过期死条目', async () => {
    const manager = new MemoryManagerImpl(makeDir());
    const expired = await manager.createMemory({
      content: '完全相同的内容 XYZ',
      metadata: createMemoryMetadata({
        name: 'old-expired',
        type: 'user_fact',
        expiresAt: new Date(Date.now() - 60_000),
      }),
    });
    const all = await manager.getAllMemories();
    manager.recentSummaryCache = {
      memories: all,
      summaries: [],
      totalCount: all.length,
    };

    const created = await manager.createMemory({
      content: '完全相同的内容 XYZ',
      metadata: createMemoryMetadata({ name: 'new-active', type: 'user_fact' }),
    });

    expect(created.id).not.toBe(expired.id);
    const stored = await manager.getMemory(created.id);
    expect(stored?.id).toBe(created.id);
    expect(stored?.content).toBe('完全相同的内容 XYZ');
  });
});
