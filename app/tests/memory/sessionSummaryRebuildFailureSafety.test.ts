/**
 * GitHub #840：rebuildForSession 新建失败时不删除旧摘要（避免数据丢失）。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildSessionSummaryMemoryInput,
  rebuildForSession,
  SESSION_SUMMARY_MEMORY_TYPE,
  type SessionSummaryMemorySink,
} from '@openliri/infra/memory/adapters/SessionSummaryAdapter';
import type { Memory } from '@openliri/infra/memory/types/Memory';

describe('rebuildForSession 写入失败保留旧摘要（#840）', () => {
  it('createMemory 失败时旧 key 摘要仍保留且 deleted=0', async () => {
    const oldBuilt = buildSessionSummaryMemoryInput({
      sessionId: 's-session',
      content: 'old summary content long enough',
      keywords: [],
      compactedRange: { startSeq: 1, endSeq: 10 },
      summarySeq: 20,
    })!;
    const now = new Date();
    const oldMemory: Memory = {
      ...oldBuilt,
      id: 'old-1',
      metadata: {
        ...oldBuilt.metadata,
        type: SESSION_SUMMARY_MEMORY_TYPE,
      },
      createdAt: now,
      updatedAt: now,
    };
    const memories: Memory[] = [oldMemory];
    const sink: SessionSummaryMemorySink = {
      getAllMemories: async () => [...memories],
      getMemory: async (id) => memories.find((m) => m.id === id) ?? null,
      createMemory: async () => {
        throw new Error('disk full');
      },
      updateMemory: async () => {
        throw new Error('disk full');
      },
      deleteMemory: async (id) => {
        const index = memories.findIndex((m) => m.id === id);
        if (index >= 0) memories.splice(index, 1);
      },
    };

    const result = await rebuildForSession(
      's-session',
      [
        {
          sessionId: 's-session',
          content: 'new summary content long enough',
          keywords: [],
          compactedRange: { startSeq: 11, endSeq: 20 },
          summarySeq: 30,
        },
      ],
      sink
    );

    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
    expect(memories.map((m) => m.id)).toEqual(['old-1']);
  });
});
