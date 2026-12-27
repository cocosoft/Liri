/**
 * GitHub #303：MemoryForgetter.getMemoriesToForget 遵守 maxForgetPerRun 上限。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryForgetter } from '@openliri/infra/memory/utils/MemoryForgetter';

function registerOldMemories(forgetter: MemoryForgetter): void {
  const old = Date.now() - 100 * 24 * 60 * 60 * 1000;
  for (const id of ['old-a', 'old-b', 'old-c']) {
    forgetter.registerMemory({
      id,
      createdAt: old,
      lastAccessedAt: old,
      importance: 0.5,
      accessCount: 5,
      isPinned: false,
      isImportant: false,
      tags: [],
    });
  }
}

describe('MemoryForgetter 上限一致（#303）', () => {
  it('maxForgetPerRun=1 时 getMemoriesToForget 与 forget 都只返回 1 条', () => {
    const forgetter = new MemoryForgetter({ maxForgetPerRun: 1 });
    registerOldMemories(forgetter);

    expect(forgetter.getMemoriesToForget()).toHaveLength(1);
    const result = forgetter.forget();
    expect(result.forgotten).toHaveLength(1);
    expect(result.preserved).toHaveLength(2);
  });

  it('maxForgetPerRun=0 时返回空列表', () => {
    const forgetter = new MemoryForgetter({ maxForgetPerRun: 0 });
    registerOldMemories(forgetter);
    expect(forgetter.getMemoriesToForget()).toEqual([]);
  });
});
