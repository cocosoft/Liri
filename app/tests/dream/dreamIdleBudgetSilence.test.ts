/**
 * #1847：日预算已满后，空闲检测不应每 60s 继续记录“触发梦境”并回调调度。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { DreamScheduler } from '@modules/dream';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const dirs: string[] = [];
const originalDataDir = process.env.LIRI_DATA_DIR;

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
});

describe('#1847 Dream 空闲检测预算耗尽静默', () => {
  it('日预算已满时多次空闲 tick 不记录“触发梦境”且不回调调度', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-idle-budget-'));
    dirs.push(dir);
    process.env.LIRI_DATA_DIR = dir;

    const scheduler = new DreamScheduler({
      minIntervalMs: 0,
      maxDailyRuns: 1,
      busyCheck: () => false,
      idleThresholdMs: 1,
      idleCheckIntervalMs: 5,
      cronTrigger: '',
    });
    await scheduler.start();
    try {
      const now = Date.now();
      await scheduler.getPersistence().save({
        id: 'r1',
        startedAt: now,
        completedAt: now,
        triggerSource: 'manual',
        phase: 'light',
        sessionsCount: 0,
        insightsGenerated: 0,
        success: true,
      });

      let triggered = 0;
      scheduler.setTriggerCallback(async () => {
        triggered++;
      });

      const detectorLogger = getLogger('dream:dreamIdleDetector');
      const infoSpy = spyOn(detectorLogger, 'info').mockImplementation(
        () => {}
      );
      try {
        await sleep(45);
        const triggerLogs = infoSpy.mock.calls.filter((args) =>
          String(args[0] ?? '').includes('触发梦境')
        );
        expect(triggered).toBe(0);
        expect(triggerLogs).toHaveLength(0);
      } finally {
        infoSpy.mockRestore();
      }
    } finally {
      scheduler.stop();
    }
  });
});
