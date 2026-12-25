/**
 * 2026-11-25：伙伴域实时推送的前端接线。
 *
 * 服务端已验证会广播 `buddy:hatched` / `buddy:growth`（SSE 抓包）；
 * 这里锁定前端行为：订阅这两个事件 ⇒ 重新拉取 `/v1/buddy/companion` 与 `/stats`，
 * 不再在本地累加经验。
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (data?: unknown) => void>(),
  getBuddy: vi.fn(async () => ({
    name: '阿兔兔',
    level: 1,
    experience: 80,
    experienceToNext: 100,
  })),
  getStats: vi.fn(async () => ({
    interactions: 10,
    dreamsCompleted: 1,
    totalXp: 80,
  })),
}));

vi.mock('../services/sseService', () => ({
  sseService: {
    on: (event: string, handler: (data?: unknown) => void) => {
      h.handlers.set(event, handler);
    },
    off: () => {
      /* noop */
    },
  },
}));

vi.mock('../services/userService', () => ({
  buddyService: {
    getBuddy: h.getBuddy,
    getStats: h.getStats,
    interact: vi.fn(),
  },
}));

describe('buddyStore 实时刷新（SSE）', () => {
  beforeAll(async () => {
    await import('../stores/buddyStore');
  });

  it('订阅 buddy:hatched 与 buddy:growth', () => {
    expect(h.handlers.has('buddy:hatched')).toBe(true);
    expect(h.handlers.has('buddy:growth')).toBe(true);
  });

  it('收到事件 ⇒ 重新拉取伙伴快照与统计', async () => {
    h.getBuddy.mockClear();
    h.getStats.mockClear();

    h.handlers.get('buddy:growth')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.getBuddy).toHaveBeenCalledTimes(1);
    expect(h.getStats).toHaveBeenCalledTimes(1);
  });

  it('收到升级/成就事件 ⇒ 展示成功 toast 并刷新', async () => {
    const { useBuddyStore } = await import('../stores/buddyStore');
    const { useToastStore } = await import('../stores/toastStore');
    useToastStore.setState({ toasts: [] });
    useBuddyStore.setState({
      companion: {
        name: '阿兔兔',
        species: 'rabbit',
        rarity: 'common',
        eye: '·',
        hat: 'none',
        shiny: false,
        stats: { DEBUGGING: 1, PATIENCE: 1, CHAOS: 1, WISDOM: 1, SNARK: 1 },
        level: 1,
        experience: 50,
        experienceToNext: 100,
        hatchedAt: 1,
        personality: '好奇',
      },
    });

    h.handlers.get('buddy:growth')?.({
      level: 2,
      achievements: [{ id: 'first_dream', title: '🌙 初次入梦' }],
    });

    expect(
      useToastStore.getState().toasts.filter((item) => item.type === 'success')
    ).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.getBuddy).toHaveBeenCalled();
  });
});
