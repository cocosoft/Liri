/**
 * 梦境/任务集成生命周期回归（2026-12-25，评估报告 P1-06/P1-07）。
 *
 * 回归点：
 * - 重复初始化会重复订阅，同一事件被处理多次（双倍 XP）；
 * - 返回的 dispose / stop 不生效；
 * - TASK_COMPLETED 真实 payload 与 expMap 不匹配（全部落到 unknown +10）；
 * - 未知来源任务也默认发 XP。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBusImpl, SystemEvents } from '@openliri/kernel';
import {
  DreamGrowthTracker,
  initBuddyDreamIntegration,
  initBuddyTaskGrowthIntegration,
} from '@modules/buddy';
import {
  loadGrowthState,
  saveGrowthState,
  createEmptyGrowthState,
} from '@modules/buddy/growthPersistence';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir = '';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 1500
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await delay(10);
  }
}

const dreamEvent = (taskId: string) => ({
  type: 'dream:completed' as const,
  taskId,
  summary: 'dream',
  sessionsCount: 1,
  insightsGenerated: 0,
  timestamp: Date.now(),
});

describe('梦境/任务集成生命周期（P1-06/P1-07）', () => {
  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buddy-integration-test-'));
    process.env.LIRI_DATA_DIR = tempDir;
    await saveGrowthState(createEmptyGrowthState());
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = originalDataDir;
  });

  it('重复初始化梦境集成不会重复处理同一事件，dispose 后生效', async () => {
    const bus = new EventBusImpl();
    const tracker = new DreamGrowthTracker();
    initBuddyDreamIntegration(bus, tracker);
    const dispose = initBuddyDreamIntegration(bus, tracker) as
      | (() => void)
      | undefined;

    bus.publish(SystemEvents.DREAM_COMPLETED, dreamEvent('life-1'));
    await waitFor(async () => (await loadGrowthState()).totalCompleted > 0);
    await delay(60);
    expect((await loadGrowthState()).totalCompleted).toBe(1);

    dispose?.();
    bus.publish(SystemEvents.DREAM_COMPLETED, dreamEvent('life-2'));
    await delay(120);
    expect((await loadGrowthState()).totalCompleted).toBe(1);
  });

  it('同一 taskId 重复完成任务不重复计数/加经验', async () => {
    const bus = new EventBusImpl();
    const tracker = new DreamGrowthTracker();
    const dispose = initBuddyTaskGrowthIntegration(bus, tracker) as
      | (() => void)
      | undefined;

    bus.publish(SystemEvents.TASK_COMPLETED, {
      taskId: 'dup-task',
      taskType: 'video_generation',
    });
    await waitFor(
      () => tracker.getTaskStats().taskCompletionCount >= 1,
      500
    );
    await delay(60);
    bus.publish(SystemEvents.TASK_COMPLETED, {
      taskId: 'dup-task',
      taskType: 'video_generation',
    });
    await delay(100);

    expect(tracker.getTaskStats()).toEqual({
      taskCompletionCount: 1,
      totalTaskExp: 10,
    });
    expect((await loadGrowthState()).experience).toBe(10);
    dispose?.();
  });

  it('任务成长按真实 payload 映射 XP，未知来源不计，dispose 后生效', async () => {
    const bus = new EventBusImpl();
    const tracker = new DreamGrowthTracker();
    const dispose = initBuddyTaskGrowthIntegration(bus, tracker) as
      | (() => void)
      | undefined;

    bus.publish(SystemEvents.TASK_COMPLETED, { taskId: 'd1', type: 'dream' });
    bus.publish(SystemEvents.TASK_COMPLETED, { taskId: 'u1' });
    bus.publish(SystemEvents.TASK_COMPLETED, {
      taskId: 'v1',
      taskType: 'video_generation',
    });
    bus.publish(SystemEvents.TASK_COMPLETED, {
      taskId: 'p1',
      name: 'daemon-task',
    });
    await waitFor(() => tracker.getTaskStats().taskCompletionCount >= 2, 500);
    await delay(60);

    expect(tracker.getTaskStats()).toEqual({
      taskCompletionCount: 2,
      totalTaskExp: 20,
    });
    expect((await loadGrowthState()).experience).toBe(20);

    dispose?.();
    bus.publish(SystemEvents.TASK_COMPLETED, {
      taskId: 'v2',
      taskType: 'video_generation',
    });
    await delay(100);
    expect(tracker.getTaskStats().taskCompletionCount).toBe(2);
  });
});
