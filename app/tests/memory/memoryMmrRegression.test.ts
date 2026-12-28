/**
 * GitHub #104（安全子集）：MMR 的 lambda=0 分支与 embedding 调用缓存回归。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { resolveAiAccess } from '@openliri/kernel/spi';
import {
  MemoryRetrieverImpl,
  type SimilarMemoryResult,
} from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

/** 临时替换 SPI 上的 embedding 管理器（返回还原函数） */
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

function makeResults(count: number): SimilarMemoryResult[] {
  return Array.from({ length: count }, (_, i) => ({
    memory: makeMemory(`m${i}`, `candidate-${i}`),
    similarity: 0.9 - i * 0.05,
  }));
}

const restores: Array<() => void> = [];

afterEach(() => {
  while (restores.length > 0) {
    restores.pop()?.();
  }
});

describe('applyMMR（#104）', () => {
  it('lambda=0（纯多样性）仍执行 MMR 并按 limit 截断', async () => {
    restores.push(patchEmbeddingManager(null));
    const results = makeResults(4);

    const selected = await MemoryRetrieverImpl.applyMMR(results, [], 0, 2);

    expect(selected).toHaveLength(2);
    // 首个选中项始终是相关性最高的条目
    expect(selected[0].memory.id).toBe('m0');
  });

  it('单次 MMR 内按记忆缓存 embedding，避免重复 embedOne 调用', async () => {
    let embedCalls = 0;
    const fakeManager = {
      embedOne: async (_text: string): Promise<number[]> => {
        embedCalls += 1;
        return [1, 0];
      },
    };
    restores.push(patchEmbeddingManager(fakeManager));

    const results = makeResults(4);
    const selected = await MemoryRetrieverImpl.applyMMR(
      results,
      [1, 0],
      0.5,
      3
    );

    expect(selected).toHaveLength(3);
    // 4 条候选最多各嵌入一次（旧实现按 候选×已选 反复嵌入）
    expect(embedCalls).toBeGreaterThan(0);
    expect(embedCalls).toBeLessThanOrEqual(results.length);
  });

  it('非法 lambda（NaN）时原样返回候选', async () => {
    restores.push(patchEmbeddingManager(null));
    const results = makeResults(4);
    const returned = await MemoryRetrieverImpl.applyMMR(
      results,
      [],
      Number.NaN,
      2
    );
    expect(returned).toBe(results);
  });
});
