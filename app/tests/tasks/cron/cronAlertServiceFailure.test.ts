/**
 * Issue #969：告警回调失败不得占用冷却时间
 */
import { describe, expect, it } from 'bun:test';
import { CronAlertService } from '@openliri/tasks/cron/CronAlertService';
import type { CronJob } from '@modules/tasks/cron/types';

function makeJob(): CronJob {
  return {
    id: 'alert-callback-fail',
    name: 'alert-callback-fail',
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

describe('CronAlertService 回调失败处理', () => {
  it('回调抛错不记录冷却，恢复后重试成功并进入冷却', () => {
    let calls = 0;
    let shouldThrow = true;
    const service = new CronAlertService(
      () => {
        calls += 1;
        if (shouldThrow) throw new Error('notify failed');
      },
      { after: 1, cooldownMs: 60 * 60_000 }
    );
    const job = makeJob();

    service.check(job, 1, 0);
    expect(calls).toBe(1);

    shouldThrow = false;
    service.check(job, 1, 0);
    expect(calls).toBe(2);

    service.check(job, 1, 0);
    expect(calls).toBe(2);
  });
});
