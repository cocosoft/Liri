import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { DreamScheduler } from '@modules/dream';

const dirs: string[] = [];
const originalDataDir = process.env.LIRI_DATA_DIR;

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
});

describe('Phase 35：Dream 日预算跳过日志去重', () => {
  it('预算已满时多次触发只记录一条跳过日志', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-budget-'));
    dirs.push(dir);
    process.env.LIRI_DATA_DIR = dir;
    const scheduler = new DreamScheduler({
      minIntervalMs: 0,
      maxDailyRuns: 1,
      busyCheck: () => false,
      idleThresholdMs: 1,
      idleCheckIntervalMs: 1,
      cronTrigger: '',
    });
    await scheduler.start();
    scheduler.stop();
    const persistence = scheduler.getPersistence();
    const now = Date.now();
    await persistence.save({
      id: 'r1',
      startedAt: now,
      completedAt: now,
      triggerSource: 'manual',
      phase: 'light',
      sessionsCount: 0,
      insightsGenerated: 0,
      success: true,
    });
    const logger = getLogger('dream:dreamScheduler');
    const infoSpy = spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await scheduler.triggerManual();
      await scheduler.triggerManual();
      await scheduler.triggerManual();
      const budgetSkipLogs = infoSpy.mock.calls.filter((args) =>
        String(args[0] ?? '').includes('达到日预算上限')
      );
      expect(budgetSkipLogs).toHaveLength(1);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
