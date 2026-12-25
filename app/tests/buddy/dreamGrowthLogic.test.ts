/**
 * 梦境成长逻辑回归（2026-12-25，评估报告 P1-05）。
 *
 * 回归点：
 * - 成就在 `persist()` 之后才解锁 ⇒ 新成就不落盘，重启重复解锁；
 * - 一次只返回一个成就、精确 `===` 阈值导致历史数据不再解锁；
 * - 连续天数用 UTC 日期 + 本地时间差混算，午夜/时区会错判。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DreamGrowthTracker, advanceDreamStreak } from '@modules/buddy';
import {
  createEmptyGrowthState,
  loadGrowthState,
  saveGrowthState,
} from '@modules/buddy/growthPersistence';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir = '';

const localKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;

const completedEvent = (taskId: string) => ({
  type: 'dream:completed' as const,
  taskId,
  summary: 'dream',
  sessionsCount: 1,
  insightsGenerated: 0,
  timestamp: Date.now(),
});

describe('梦境成长逻辑（P1-05）', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'buddy-growth-logic-test-'));
    process.env.LIRI_DATA_DIR = tempDir;
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = originalDataDir;
  });

  it('连续天数按本地日历日推进：同日保持、次日 +1、断档重置', () => {
    const morning = new Date(2026, 11, 25, 0, 30);
    expect(advanceDreamStreak('2026-12-25', 3, morning)).toEqual({
      lastCompletedDate: '2026-12-25',
      consecutiveDays: 3,
    });
    expect(advanceDreamStreak('2026-12-24', 3, morning)).toEqual({
      lastCompletedDate: '2026-12-25',
      consecutiveDays: 4,
    });
    expect(advanceDreamStreak('2026-12-20', 3, morning)).toEqual({
      lastCompletedDate: '2026-12-25',
      consecutiveDays: 1,
    });
    expect(advanceDreamStreak('', 0, morning)).toEqual({
      lastCompletedDate: '2026-12-25',
      consecutiveDays: 1,
    });
  });

  it('一次补齐所有满足条件的成就，并在同一次落盘中持久化', async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    await saveGrowthState({
      ...createEmptyGrowthState(),
      totalCompleted: 24,
      consecutiveDays: 6,
      lastCompletedDate: localKey(yesterday),
    });
    const tracker = new DreamGrowthTracker();
    await tracker.init();

    const unlocked = await tracker.recordCompletion(completedEvent('t-1'));

    expect(unlocked.map((item) => item.id).sort()).toEqual(
      [
        'dreamer_10',
        'dreamer_25',
        'dreamer_5',
        'first_dream',
        'week_dream',
      ].sort()
    );
    const persisted = await loadGrowthState();
    expect(persisted.unlockedAchievements.sort()).toEqual(
      [
        'dreamer_10',
        'dreamer_25',
        'dreamer_5',
        'first_dream',
        'week_dream',
      ].sort()
    );
    expect(persisted.consecutiveDays).toBe(7);

    const again = await tracker.recordCompletion(completedEvent('t-2'));
    expect(again).toEqual([]);
  });

  it('同一梦境任务完成事件重复投递不重复计数/加经验', async () => {
    const tracker = new DreamGrowthTracker();
    await tracker.init();
    const event = completedEvent('dup-task');

    const first = await tracker.recordCompletion(event);
    expect(first.map((item) => item.id)).toContain('first_dream');

    const second = await tracker.recordCompletion(event);
    expect(second).toEqual([]);

    const stats = tracker.getStats();
    expect(stats.totalCompleted).toBe(1);
    expect(stats.totalSessions).toBe(1);
    const persisted = await loadGrowthState();
    expect(persisted.experience).toBe(10);
  });

  it('异常梦境事件计数被收敛，不污染成长状态（NaN/负数）', async () => {
    const tracker = new DreamGrowthTracker();
    await tracker.init();
    await tracker.recordCompletion({
      type: 'dream:completed',
      taskId: 'bad-counts',
      summary: 'bad',
      sessionsCount: Number.NaN,
      insightsGenerated: -3,
      timestamp: Date.now(),
    });
    const stats = tracker.getStats();
    expect(stats.totalSessions).toBe(0);
    expect(stats.totalInsights).toBe(0);
    const persisted = await loadGrowthState();
    expect(persisted.totalSessions).toBe(0);
    expect(persisted.totalInsights).toBe(0);
    expect(persisted.experience).toBe(0);
  });
});
