/**
 * GitHub #104：语义召回不应被关键词 top-30 预筛完全截断。
 * 已有缓存向量（含从持久层恢复）的记忆即使无词面命中也要参与向量计算。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { resolveAiAccess } from '@openliri/kernel/spi';
import {
  MemoryRetrieverImpl,
  type MemorySearchConfig,
  type MemoryVectorPersistencePort,
} from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

function patchEmbeddingManager(manager: unknown): () => void {
  const access = resolveAiAccess() as unknown as {
    getEmbeddingManager: () => unknown;
  };
  const original = access.getEmbeddingManager;
  access.getEmbeddingManager = () => manager;
  return () => {
    access.getEmbeddingManager = original;
  };
}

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

describe('retrieveBySimilarity 语义预筛（#104）', () => {
  it('无词面命中的缓存向量记忆仍可被语义召回', async () => {
    const fakeManager = {
      embedOne: async (text: string): Promise<number[]> =>
        text === 'query-zzz' ? [1, 0] : [0, 1],
      getProvider: async () => ({ modelName: 'fake-model' }),
    };
    restores.push(patchEmbeddingManager(fakeManager));

    const persistence: MemoryVectorPersistencePort = {
      loadVectorIndex: async () => ({
        'target-31': {
          vector: [1, 0],
          model: 'fake-model',
          timestamp: new Date().toISOString(),
        },
      }),
      saveMemoryVector: async () => {},
      deleteMemoryVector: async () => {},
    };

    const config: MemorySearchConfig = {
      sources: ['memory'],
      query: {
        maxResults: 5,
        minScore: 0.1,
        hybrid: { enabled: false, vectorWeight: 0.5, textWeight: 0.5 },
        mmr: { enabled: false, lambda: 0.5 },
        temporalDecay: { enabled: false, halfLifeDays: 30, minScore: 0.1 },
      },
      cache: { enabled: false, maxEntries: 0 },
    };

    const retriever = new MemoryRetrieverImpl(
      '/tmp/unused-memory-dir',
      config,
      persistence
    );
    // 31 条均无词面命中；target-31 排在第 31 位（旧实现会被 top-30 预筛截掉）
    for (let i = 0; i < 31; i++) {
      retriever.updateIndex(makeMemory(`filler-${i}`, `filler content ${i}`));
    }
    retriever.updateIndex(makeMemory('target-31', 'semantic-only target'));

    await retriever.loadPersistedVectors();
    const hits = await retriever.retrieveBySimilarity('query-zzz', 5, 0.9);

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].memory.id).toBe('target-31');
  });
});
