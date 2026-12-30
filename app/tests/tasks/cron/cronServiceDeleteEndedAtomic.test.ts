/**
 * CronService.deleteEnded 条件删除回归（issue #2275）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronService } from '@openliri/tasks/cron/CronService';
import { CronJobStore } from '@openliri/tasks/cron/CronJobStore';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('CronService.deleteEnded（issue #2275）', () => {
  it('仅删除仍处于 completed 的任务；已重新启用的任务不会被删', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cron-delete-ended-'));
    dirs.push(dir);
    const dbPath = join(dir, 'cron.db');
    const store = new CronJobStore(dbPath);
    await store.init();
    const service = await CronService.open(dbPath);
    try {
      const ended = await service.create({
        name: 'ended',
        prompt: 'p',
        expression: '0 9 * * *',
      });
      const active = await service.create({
        name: 'active',
        prompt: 'p',
        expression: '0 8 * * *',
      });
      await store.updateJobState(ended.id, 'completed');

      // 清理前主动查询：已结束任务可被删除
      expect(await service.deleteEnded(ended.id)).toBe(true);
      // 未结束任务不会被条件删除
      expect(await service.deleteEnded(active.id)).toBe(false);
      expect(await store.getJob(active.id)).toBeDefined();

      // 重新启用的任务：状态不再是 completed 后拒绝删除
      const revived = await service.create({
        name: 'revived',
        prompt: 'p',
        expression: '0 7 * * *',
      });
      await store.updateJobState(revived.id, 'completed');
      const completedRow = await store.getJob(revived.id);
      await store.upsertJob({
        ...completedRow!,
        state: 'scheduled',
      } as never);
      expect(await service.deleteEnded(revived.id)).toBe(false);
      expect(await store.getJob(revived.id)).toBeDefined();
    } finally {
      await service.close().catch(() => {});
      await store.close();
    }
  });
});
