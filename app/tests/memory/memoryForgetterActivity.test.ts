/**
 * GitHub #328：遗忘年龄基于最近活动时间（lastAccessedAt），近期活跃旧记忆不遗忘。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryForgetter } from '@openliri/infra/memory/utils/MemoryForgetter';

const DAY = 24 * 60 * 60 * 1000;

function register(
  forgetter: MemoryForgetter,
  createdAt: number,
  lastAccessedAt: number
): void {
  forgetter.registerMemory({
    id: 'mem',
    createdAt,
    lastAccessedAt,
    importance: 0.5,
    accessCount: 5,
    isPinned: false,
    isImportant: false,
    tags: [],
  });
}

describe('MemoryForgetter 最近活动年龄（#328）', () => {
  it('创建 200 天前但昨天访问过 ⇒ 不遗忘', () => {
    const now = Date.now();
    const forgetter = new MemoryForgetter();
    register(forgetter, now - 200 * DAY, now - 1 * DAY);

    const evalResult = forgetter.evaluateForget('mem');
    expect(evalResult?.shouldForget).toBe(false);
    expect(evalResult?.reason).toBe('年龄未达到阈值');
  });

  it('创建与访问均在 200 天前 ⇒ 超过 maxAge 强制遗忘', () => {
    const now = Date.now();
    const forgetter = new MemoryForgetter();
    register(forgetter, now - 200 * DAY, now - 200 * DAY);

    const evalResult = forgetter.evaluateForget('mem');
    expect(evalResult?.shouldForget).toBe(true);
    expect(evalResult?.reason).toBe('超过最大年龄');
  });

  it('updateAccess 刷新访问时间后不再遗忘', () => {
    const now = Date.now();
    const forgetter = new MemoryForgetter();
    register(forgetter, now - 200 * DAY, now - 200 * DAY);
    expect(forgetter.evaluateForget('mem')?.shouldForget).toBe(true);

    forgetter.updateAccess('mem', 6, now);
    expect(forgetter.evaluateForget('mem')?.shouldForget).toBe(false);
  });
});
