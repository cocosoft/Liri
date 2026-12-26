/**
 * Phase 1 / Task 1-2：时区 / DST 契约
 *
 * - 显式 IANA 时区换算（Asia/Shanghai）；
 * - 春季不存在本地时间跳过（America/New_York 2026-03-08 02:30 不存在）；
 * - 秋季重叠本地时间取较早时刻（America/New_York 2026-11-01 01:30 出现两次）；
 * - 固定间隔按绝对时间（锚点）推进，不受 DST 影响；
 * - 无未来发生时点的规则返回 null/undefined。
 */
import { describe, expect, it } from 'bun:test';
import {
  computeNextCronRun,
  computeNextCronRunMs,
} from '@openliri/infra/utils/cron';
import { computeScheduleNextRun } from '@modules/tasks/cron/CronService';

describe('时区 / DST 契约', () => {
  it('Asia/Shanghai：每日 09:00 换算为 UTC 01:00', () => {
    const now = Date.parse('2026-03-07T16:00:00.000Z'); // 上海 2026-03-08 00:00
    expect(computeNextCronRun('0 9 * * *', now, 'Asia/Shanghai')).toBe(
      '2026-03-08T01:00:00.000Z'
    );
  });

  it('America/New_York 春季 DST：不存在的 02:30 跳过到次日', () => {
    const now = Date.parse('2026-03-07T08:00:00.000Z'); // 美东 03:00 EST
    expect(computeNextCronRun('30 2 * * *', now, 'America/New_York')).toBe(
      '2026-03-09T06:30:00.000Z' // 03-09 02:30 EDT
    );
  });

  it('America/New_York 秋季 DST：重叠的 01:30 取较早时刻', () => {
    const now = Date.parse('2026-11-01T04:00:00.000Z'); // 00:00 EDT
    const first = computeNextCronRunMs(
      '30 1 * * *',
      now,
      'America/New_York'
    );
    expect(first).toBe(Date.parse('2026-11-01T05:30:00.000Z')); // 01:30 EDT（较早）
    const afterFirst = computeNextCronRunMs(
      '30 1 * * *',
      Date.parse('2026-11-01T05:31:00.000Z'),
      'America/New_York'
    );
    expect(afterFirst).toBe(Date.parse('2026-11-02T06:30:00.000Z')); // 次日 01:30 EST
  });

  it('固定间隔按绝对锚点推进，跨 DST 不漂移', () => {
    const anchorAt = Date.parse('2026-03-08T05:30:00.000Z');
    const schedule = {
      kind: 'interval' as const,
      minutes: 60,
      anchorAt,
      display: '每 60 分钟',
    };
    expect(
      computeScheduleNextRun(schedule, Date.parse('2026-03-08T06:45:00.000Z'))
    ).toBe('2026-03-08T07:30:00.000Z');
    expect(
      computeScheduleNextRun(schedule, Date.parse('2026-03-08T07:31:00.000Z'))
    ).toBe('2026-03-08T08:30:00.000Z');
  });

  it('无未来发生时点的 cron 规则返回空（不伪造下一次）', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    expect(computeNextCronRun('0 0 30 2 *', now, 'UTC')).toBeNull();
    expect(computeNextCronRunMs('0 0 30 2 *', now, 'UTC')).toBeUndefined();
  });
});
