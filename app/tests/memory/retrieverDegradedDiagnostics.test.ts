/**
 * Issue #2803：全局/团队 MemoryRetriever 语义检索异常回退关键词时，诊断可读取。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { resolveAiAccess } from '@openliri/kernel/spi';
import {
  MemoryRetrieverImpl,
  type MemorySearchConfig,
} from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

function makeMemory(id: string, content: string): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({
      name: id,
      description: '',
      type: 'decision',
      createdAt: now,
      updatedAt: now,
    }),
    createdAt: now,
    updatedAt: now,
  };
}

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
});

describe('MemoryRetriever 降级诊断（#2803）', () => {
  it('hybridSearch 捕获语义异常后标记 degraded/keyword-only', async () => {
    const access = resolveAiAccess() as unknown as {
      getEmbeddingManager: () => unknown;
    };
    const original = access.getEmbeddingManager;
    access.getEmbeddingManager = () => ({
      embedOne: async () => {
        throw new Error('embedding unavailable');
      },
      getProvider: async () => ({ modelName: 'fake-model' }),
    });
    restores.push(() => {
      access.getEmbeddingManager = original;
    });

    const config: MemorySearchConfig = {
      sources: ['memory'],
      query: {
        maxResults: 5,
        minScore: 0.1,
        hybrid: { enabled: true, vectorWeight: 0.5, textWeight: 0.5 },
        mmr: { enabled: false, lambda: 0.5 },
        temporalDecay: { enabled: false, halfLifeDays: 30, minScore: 0.1 },
      },
      cache: { enabled: false, maxEntries: 0 },
    };
    const retriever = new MemoryRetrieverImpl('/tmp/unused-memory-dir', config);
    retriever.updateIndex(makeMemory('m1', '部署前先跑门禁'));
    const hits = await retriever.hybridSearch('部署', 5);
    expect(hits.length).toBeGreaterThan(0);
    const diag = retriever.getLastSearchDiagnostics?.();
    expect(diag?.degraded).toBe(true);
    expect(diag?.mode).toBe('keyword-only');
    expect(diag?.reasons).toContain('semantic-search-unavailable');
  });
});
