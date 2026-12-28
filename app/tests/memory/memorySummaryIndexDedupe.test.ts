/**
 * GitHub #507：memoryContext 摘要与 MEMORY.md 索引重复注入收敛。
 */
import { describe, expect, it } from 'bun:test';
import { filterSummariesAlreadyIndexed } from '@openliri/infra/memory/services/MemoryPromptBuilder';

describe('摘要与索引去重（#507）', () => {
  it('命中索引 name 的摘要移除，未命中/无前缀保留', () => {
    const kept = filterSummariesAlreadyIndexed(
      ['[A] content A', '[B] content B', 'plain summary without name'],
      [
        { name: 'A', hook: 'hook A' },
        { name: ' C ', hook: '' },
      ]
    );
    expect(kept).toEqual(['[B] content B', 'plain summary without name']);
  });

  it('空索引保留全部；全部命中返回空数组', () => {
    const all = ['[A] a', 'plain'];
    expect(filterSummariesAlreadyIndexed(all, [])).toEqual(all);
    expect(
      filterSummariesAlreadyIndexed(
        ['[A] a', '[B] b'],
        [
          { name: 'A', hook: '' },
          { name: 'B', hook: '' },
        ]
      )
    ).toEqual([]);
  });
});
