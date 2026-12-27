/**
 * GitHub #196：会话记忆语义搜索不得返回已不在 memory.md 中的幽灵向量条目，
 * 且缺失的当前条目向量应能补建。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import type { MemoryItem } from '@openliri/service/session/memory/types';

const dirs: string[] = [];

function makeService(): SessionMemoryManager {
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-vector-'));
  dirs.push(dir);
  const embedding = {
    embedOne: async (text: string): Promise<number[]> =>
      text.includes('phantom') ? [1, 0] : [0, 1],
    embed: async (texts: string[]): Promise<{ embeddings: number[][] }> => ({
      embeddings: texts.map((text) =>
        text.includes('phantom') ? [1, 0] : [0, 1]
      ),
    }),
  } as unknown as EmbeddingRefPort;
  return new SessionMemoryManager(dir, {}, embedding);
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

describe('会话记忆向量索引新鲜度（#196）', () => {
  it('过滤幽灵条目并补建当前条目的向量', async () => {
    const service = makeService();
    const memory = service.initMemory('s1');
    const real: MemoryItem = { type: 'discussion', content: 'real item' };
    service.appendToMemory(memory, [real]);
    // 等 append 的异步索引落定，再篡改为“仅含幽灵项”的 stale 索引
    await new Promise((resolve) => setTimeout(resolve, 20));
    const vectorIndex = (
      service as unknown as {
        vectorIndex: Map<
          string,
          Array<{ item: MemoryItem; vector: number[] }>
        >;
      }
    ).vectorIndex;
    vectorIndex.set('s1', [
      {
        item: { type: 'discussion', content: 'phantom item' },
        vector: [1, 0],
      },
    ]);

    const hits = await service.searchMemory('s1', 'phantom', 5);
    expect(hits.some((item) => item.content === 'phantom item')).toBe(false);
    expect(hits.some((item) => item.content === 'real item')).toBe(true);
  });
});
