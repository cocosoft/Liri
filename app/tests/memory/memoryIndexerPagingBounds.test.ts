/**
 * GitHub #1261：MemoryIndexer.search 遵守显式 limit=0/负值与负 offset 归一化。
 */
import { describe, expect, it } from 'bun:test';
import {
  MemoryIndexer,
  type IndexEntry,
} from '@openliri/infra/memory/indexer/MemoryIndexer';

function entry(i: number): IndexEntry {
  return {
    memoryId: `m${i}`,
    tags: ['t'],
    type: 'reference',
    createdAt: i,
    updatedAt: i,
    contentHash: `h${i}`,
    contentPreview: `entry ${i}`,
  };
}

describe('MemoryIndexer.search 分页边界（#1261）', () => {
  it('limit=0/-1 返回空，正常分页与负 offset 归一', () => {
    const indexer = new MemoryIndexer();
    indexer.batchIndex([entry(0), entry(1), entry(2)]);

    expect(indexer.search({ limit: 0 })).toEqual([]);
    expect(indexer.search({ limit: -1 })).toEqual([]);
    expect(indexer.search({ offset: 1, limit: 1 }).map((e) => e.memoryId)).toEqual([
      'm1',
    ]);
    expect(indexer.search({ offset: -5 }).map((e) => e.memoryId)).toEqual([
      'm0',
      'm1',
      'm2',
    ]);
  });
});
