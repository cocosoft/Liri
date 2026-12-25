/**
 * P2-1（2026-11-25）：伙伴读记忆端口 —— 未注入不伪造、注入后 talk 引用真实记忆、
 * 非 talk 动作不读取记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { InteractionManager, rollWithSeed } from '@modules/buddy';
import type { Companion } from '@modules/buddy';
import {
  selectBuddyMemoryDigests,
  setBuddyMemoryPort,
} from '@modules/buddy/memoryPort';

const makeCompanion = (): Companion => {
  const { bones } = rollWithSeed('p2-1-buddy');
  return { ...bones, name: 'P21', personality: 'calm', hatchedAt: Date.now() };
};

describe('伙伴读记忆端口（P2-1）', () => {
  afterEach(() => {
    setBuddyMemoryPort(null);
  });

  it('未注入端口 ⇒ talk 不追加回忆（不伪造记忆）', async () => {
    const result = await new InteractionManager().execute(
      makeCompanion(),
      'talk'
    );
    expect(result.response.includes('It recalls')).toBe(false);
  });

  it('注入端口 ⇒ talk 引用最近一条真实记忆', async () => {
    setBuddyMemoryPort({
      getRecentMemories: async (limit) => {
        expect(limit).toBe(5);
        return [
          {
            name: '偏好',
            description: '用户偏好 TypeScript',
          },
        ];
      },
    });

    const result = await new InteractionManager().execute(
      makeCompanion(),
      'talk'
    );
    expect(result.response).toContain('用户偏好 TypeScript');
  });

  it('多次 talk 轮换最近记忆，避免连续重复同一句', async () => {
    setBuddyMemoryPort({
      getRecentMemories: async () => [
        { name: 'A', description: '记忆 A' },
        { name: 'B', description: '记忆 B' },
      ],
    });
    const manager = new InteractionManager();
    const first = await manager.execute(makeCompanion(), 'talk');
    const second = await manager.execute(makeCompanion(), 'talk');
    expect(first.response).not.toBe(second.response);
    expect(first.response).toContain('记忆 ');
    expect(second.response).toContain('记忆 ');
  });

  it('非 talk 动作不读取记忆', async () => {
    let called = 0;
    setBuddyMemoryPort({
      getRecentMemories: async () => {
        called++;
        return [];
      },
    });

    await new InteractionManager().execute(makeCompanion(), 'pet');
    expect(called).toBe(0);
  });

  it('记忆端口抛错时降级为无回响，不阻断互动', async () => {
    setBuddyMemoryPort({
      getRecentMemories: async () => {
        throw new Error('memory index unavailable');
      },
    });

    const result = await new InteractionManager().execute(
      makeCompanion(),
      'talk'
    );
    expect(result.action).toBe('talk');
    expect(result.response.length).toBeGreaterThan(0);
    expect(result.response.includes('It recalls')).toBe(false);
  });

  it('用户原文作为查询词传给记忆端口，候选按关键词优先匹配', async () => {
    let seenQuery: string | undefined;
    setBuddyMemoryPort({
      getRecentMemories: async (_limit, query) => {
        seenQuery = query;
        return [
          { name: '偏好', description: '用户偏好 TypeScript' },
          { name: '饮食', description: '喜欢喝乌龙茶' },
        ];
      },
    });

    const result = await new InteractionManager().execute(
      makeCompanion(),
      '请记住 TypeScript 偏好'
    );
    expect(result.action).toBe('talk');
    expect(seenQuery).toContain('TypeScript');
    expect(result.response).toContain('TypeScript');
  });

  it('selectBuddyMemoryDigests 按查询词过滤，未命中时回退最近记忆', () => {
    const memories = [
      { name: '偏好', description: '用户偏好 TypeScript' },
      { name: '饮食', description: '喜欢喝乌龙茶' },
    ];
    expect(
      selectBuddyMemoryDigests(memories, 1, 'TypeScript').map((m) => m.name)
    ).toEqual(['偏好']);
    expect(
      selectBuddyMemoryDigests(memories, 1, '完全不相关的内容').map(
        (m) => m.name
      )
    ).toEqual(['偏好']);
    expect(selectBuddyMemoryDigests(memories, 2).map((m) => m.name)).toEqual([
      '偏好',
      '饮食',
    ]);
  });

  it('locale=zh 时返回中文回应与中文记忆前缀', async () => {
    setBuddyMemoryPort({
      getRecentMemories: async () => [
        { name: '偏好', description: '用户偏好 TypeScript' },
      ],
    });
    const result = await new InteractionManager().execute(
      makeCompanion(),
      'talk',
      { locale: 'zh' }
    );
    expect(result.response).toContain('它想起：');
    expect(result.response).not.toContain('It recalls');
    expect(/[\u4e00-\u9fff]/.test(result.response)).toBe(true);
  });
});
