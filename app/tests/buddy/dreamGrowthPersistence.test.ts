/**
 * 伙伴成长持久化回归（2026-12-25，评估报告 P0-01）。
 *
 * 回归点：
 * - `recordUserSession()` 未等 `init()` 就用全 0 状态覆盖磁盘；
 * - 损坏的 `buddy-growth.json` 被静默当作空状态且不留备份；
 * - 落盘失败被吞掉，调用方误以为已成功。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DreamGrowthTracker } from '@modules/buddy';
import {
  createEmptyGrowthState,
  growthStatePath,
  loadGrowthState,
  saveGrowthState,
} from '@modules/buddy/growthPersistence';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir = '';

function useTempDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'buddy-growth-test-'));
  process.env.LIRI_DATA_DIR = tempDir;
  return tempDir;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('伙伴成长持久化（P0-01）', () => {
  beforeEach(() => {
    useTempDir();
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
    if (originalDataDir === undefined) {
      delete process.env.LIRI_DATA_DIR;
    } else {
      process.env.LIRI_DATA_DIR = originalDataDir;
    }
  });

  it('recordUserSession 等待 init，不覆盖既有成长状态', async () => {
    await saveGrowthState({
      ...createEmptyGrowthState(),
      experience: 250,
      totalCompleted: 3,
      totalSessions: 9,
      totalInsights: 4,
      lastCompletedDate: '2026-12-20',
      consecutiveDays: 2,
      userSessions: 7,
    });

    const tracker = new DreamGrowthTracker();
    await tracker.recordUserSession();
    await delay(30);

    const state = await loadGrowthState();
    expect(state.experience).toBe(250);
    expect(state.totalCompleted).toBe(3);
    expect(state.totalSessions).toBe(9);
    expect(state.userSessions).toBe(8);
  });

  it('损坏的成长状态文件先备份再按空状态启动（不静默丢失）', async () => {
    const dir = useTempDir();
    const file = growthStatePath();
    writeFileSync(file, '{not-valid-json', 'utf-8');

    const state = await loadGrowthState();

    expect(state.experience).toBe(0);
    const backups = readdirSync(dir).filter((name) =>
      name.startsWith('buddy-growth.corrupt-')
    );
    expect(backups.length).toBe(1);
    expect(readFileSync(join(dir, backups[0]!), 'utf-8')).toBe(
      '{not-valid-json'
    );
    expect(existsSync(file)).toBe(false);
  });

  it('落盘失败必须向上抛出，而不是静默成功', async () => {
    const dir = useTempDir();
    const blocker = join(dir, 'blocker-file');
    writeFileSync(blocker, 'x', 'utf-8');
    process.env.LIRI_DATA_DIR = blocker;

    await expect(saveGrowthState(createEmptyGrowthState())).rejects.toThrow();
  });

  it('并发记录不丢计数且最终文件为合法 JSON', async () => {
    await saveGrowthState({
      ...createEmptyGrowthState(),
      experience: 100,
      userSessions: 5,
    });
    const tracker = new DreamGrowthTracker();
    await tracker.init();

    await Promise.all([
      ...Array.from({ length: 10 }, () => tracker.recordUserSession()),
      ...Array.from({ length: 3 }, () =>
        tracker.recordCompletion({
          type: 'dream:completed',
          taskId: `task-${Math.random()}`,
          summary: 'test dream',
          sessionsCount: 2,
          insightsGenerated: 1,
          timestamp: Date.now(),
        })
      ),
    ]);

    const state = await loadGrowthState();
    expect(state.userSessions).toBe(15);
    expect(state.totalCompleted).toBe(3);
    expect(state.experience).toBe(100 + 3 * (2 * 10 + 1 * 5));
    expect(() =>
      JSON.parse(readFileSync(growthStatePath(), 'utf-8'))
    ).not.toThrow();
  });

  it('loadGrowthState 返回独立副本，并能感知外部文件修改（读缓存正确失效）', async () => {
    await saveGrowthState({
      ...createEmptyGrowthState(),
      experience: 100,
      unlockedAchievements: ['a'],
    });
    const first = await loadGrowthState();
    expect(first.experience).toBe(100);
    first.experience = 999;
    first.unlockedAchievements.push('polluted');

    const second = await loadGrowthState();
    expect(second.experience).toBe(100);
    expect(second.unlockedAchievements).toEqual(['a']);

    writeFileSync(
      growthStatePath(),
      JSON.stringify({
        ...createEmptyGrowthState(),
        experience: 200,
        unlockedAchievements: ['b', 'c'],
      }),
      'utf-8'
    );
    const third = await loadGrowthState();
    expect(third.experience).toBe(200);
    expect(third.unlockedAchievements).toEqual(['b', 'c']);
  });
});
