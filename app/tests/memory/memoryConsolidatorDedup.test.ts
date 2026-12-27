/**
 * GitHub #100：去重分组的保留顺序（survivor）回归。
 *
 * `MemoryManager.runMaintenancePass()` 与 HTTP `/v1/memory/consolidate` 均按
 * "每组保留第一条、删除其余" 消费 `duplicates`，因此分组必须确定性地把
 * 最新 `createdAt` 的条目放在首位。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryConsolidator } from '@openliri/infra/memory/consolidation/MemoryConsolidator';

const CONTENT =
  '完全相同的记忆正文内容，用于验证去重分组确定地保留最新创建的条目。';

describe('MemoryConsolidator.dedup 保留顺序（#100）', () => {
  it('分组首项为 createdAt 最新的条目（findDuplicates / findDuplicatesChunked 一致）', async () => {
    const consolidator = new MemoryConsolidator({ similarityThreshold: 0.85 });
    const memories = [
      { id: 'old', content: CONTENT, createdAt: 100 },
      { id: 'mid', content: CONTENT, createdAt: 200 },
      { id: 'new', content: CONTENT, createdAt: 300 },
    ];

    const sync = consolidator.findDuplicates(memories);
    expect(sync.duplicates).toHaveLength(1);
    expect(sync.duplicates[0]).toEqual(['new', 'mid', 'old']);
    expect(sync.totalRemoved).toBe(2);

    const chunked = await consolidator.findDuplicatesChunked(memories, 1);
    expect(chunked.duplicates).toEqual(sync.duplicates);
  });

  it('createdAt 相同 ⇒ 按 id 升序稳定排序（确定性）', () => {
    const consolidator = new MemoryConsolidator({ similarityThreshold: 0.85 });
    const memories = [
      { id: 'beta', content: CONTENT, createdAt: 100 },
      { id: 'alpha', content: CONTENT, createdAt: 100 },
    ];

    const result = consolidator.findDuplicates(memories);
    expect(result.duplicates[0]).toEqual(['alpha', 'beta']);
  });
});
