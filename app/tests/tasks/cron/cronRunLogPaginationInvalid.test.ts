/**
 * Issue #928：非法 limit/offset (NaN) 必须归一化，不触发 SQLite datatype mismatch
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronRunLog } from '@openliri/tasks/cron/CronRunLog';

const dir = mkdtempSync(join(tmpdir(), 'cron-runlog-invalid-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('CronRunLog queryPage 非法分页参数', () => {
  it('NaN limit/offset 回退默认分页且不抛错', async () => {
    const log = new CronRunLog(join(dir, 'invalid-page.db'));
    await log.init();
    try {
      for (const id of ['e1', 'e2']) {
        await log.appendEntry({
          id,
          jobId: 'job-invalid-page',
          ts: Date.now(),
          action: 'finished',
          status: 'ok',
          runAtMs: Date.now(),
        });
      }
      const page = await log.queryPage({
        limit: Number.NaN,
        offset: Number.NaN,
      });
      expect(page.limit).toBe(50);
      expect(page.offset).toBe(0);
      expect(page.entries.length).toBe(2);
      expect(page.hasMore).toBe(false);
    } finally {
      await log.close();
    }
  });
});
