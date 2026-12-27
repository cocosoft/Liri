/**
 * Issue #1156：GlobalCronScheduler 停止时应关闭 CronRunLog 并清空单例
 */
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testDataDir = join(tmpdir(), `cron-global-cleanup-${randomUUID()}.d`);
const prevDataDir = process.env.LIRI_DATA_DIR;
process.env.LIRI_DATA_DIR = testDataDir;
mkdirSync(testDataDir, { recursive: true });

const { CronRunLog } = await import('../../src/tasks/cron/CronRunLog.js');
const {
  ensureGlobalCronSchedulerStarted,
  stopGlobalCronScheduler,
  getGlobalCronScheduler,
  isGlobalCronSchedulerStarted,
} = await import('../../src/tasks/cron/GlobalCronScheduler.js');

afterAll(async () => {
  await stopGlobalCronScheduler();
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  rmSync(testDataDir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 50,
  });
});

describe('GlobalCronScheduler 资源清理', () => {
  it('stop 关闭 CronRunLog 并清空单例状态', async () => {
    await stopGlobalCronScheduler();
    const closeSpy = spyOn(CronRunLog.prototype, 'close');
    try {
      await ensureGlobalCronSchedulerStarted({});
      expect(isGlobalCronSchedulerStarted()).toBe(true);
      const beforeStop = closeSpy.mock.calls.length;

      await stopGlobalCronScheduler();
      expect(closeSpy.mock.calls.length).toBeGreaterThan(beforeStop);
      expect(getGlobalCronScheduler()).toBeNull();
      expect(isGlobalCronSchedulerStarted()).toBe(false);
    } finally {
      closeSpy.mockRestore();
      await stopGlobalCronScheduler();
    }
  });
});
