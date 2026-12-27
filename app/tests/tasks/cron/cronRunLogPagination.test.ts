/**
 * CronRunLog 按归属 jobIds 过滤后的分页口径（Phase 2 / Task 2-3）
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronRunLog } from '@openliri/tasks/cron/CronRunLog';

const dir = mkdtempSync(join(tmpdir(), 'cron-runlog-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function entry(
  id: string,
  jobId: string,
  ts: number,
  prompt: string = '指令快照'
) {
  return {
    id,
    jobId,
    ts,
    action: 'finished' as const,
    status: 'ok' as const,
    summary: 'ok',
    prompt,
    runAtMs: ts,
    scheduledAtMs: ts - 1000,
  };
}

describe('CronRunLog.queryPage jobIds 过滤', () => {
  it('total/offset/hasMore 与 jobIds 过滤后的结果集同口径', async () => {
    const runLog = new CronRunLog(join(dir, 'runs.db'));
    await runLog.init();
    try {
      await runLog.appendEntry(entry('a1', 'job-a', 1000));
      await runLog.appendEntry(entry('a2', 'job-a', 2000));
      await runLog.appendEntry(entry('b1', 'job-b', 3000));

      const first = await runLog.queryPage({
        jobIds: ['job-a'],
        limit: 1,
        offset: 0,
      });
      expect(first.total).toBe(2);
      expect(first.entries.map((e) => e.id)).toEqual(['a2']);
      expect(first.entries[0]?.prompt).toBe('指令快照');
      expect(first.entries[0]?.scheduledAtMs).toBeDefined();
      expect(first.hasMore).toBe(true);

      const second = await runLog.queryPage({
        jobIds: ['job-a'],
        limit: 1,
        offset: 1,
      });
      expect(second.total).toBe(2);
      expect(second.entries.map((e) => e.id)).toEqual(['a1']);
      expect(second.hasMore).toBe(false);

      const none = await runLog.queryPage({ jobIds: [], limit: 10 });
      expect(none.total).toBe(0);
      expect(none.entries).toEqual([]);
      expect(none.hasMore).toBe(false);
    } finally {
      await runLog.close();
    }
  });

  it('jobId 与 jobIds 同时传入时取交集，防止跨归属读取', async () => {
    const runLog = new CronRunLog(join(dir, 'runs-intersection.db'));
    await runLog.init();
    try {
      await runLog.appendEntry(entry('a1', 'job-a', 1000));
      await runLog.appendEntry(entry('b1', 'job-b', 2000));

      const own = await runLog.queryPage({
        jobId: 'job-a',
        jobIds: ['job-a'],
        limit: 10,
      });
      expect(own.total).toBe(1);
      expect(own.entries.map((e) => e.id)).toEqual(['a1']);
      expect(own.hasMore).toBe(false);

      const foreign = await runLog.queryPage({
        jobId: 'job-b',
        jobIds: ['job-a'],
        limit: 10,
      });
      expect(foreign.total).toBe(0);
      expect(foreign.entries).toEqual([]);
      expect(foreign.hasMore).toBe(false);

      const noOwned = await runLog.queryPage({
        jobId: 'job-a',
        jobIds: [],
        limit: 10,
      });
      expect(noOwned.total).toBe(0);
      expect(noOwned.entries).toEqual([]);
      expect(noOwned.hasMore).toBe(false);
    } finally {
      await runLog.close();
    }
  });
});
