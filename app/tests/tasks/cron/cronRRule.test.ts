/**
 * Phase 1 / Task 1-2：RFC 5545 RRULE 子集（DAILY/WEEKLY/MONTHLY）
 *
 * 覆盖：FREQ/INTERVAL/COUNT/UNTIL/WKST/BY* 白名单、COUNT 与 UNTIL 互斥、
 * BYMONTHDAY/序号 BYDAY 仅月规则、候选耗尽无未来时点拒绝、服务持久化与调度时间。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronService } from '@modules/tasks/cron/CronService';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import {
  computeNextRruleRun,
  parseRRule,
  RRuleValidationError,
} from '@modules/tasks/cron/rrule';

const dir = mkdtempSync(join(tmpdir(), 'cron-rrule-'));
let seq = 0;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z'); // Thursday

async function makeService() {
  const store = new CronJobStore(join(dir, `rrule-${seq++}.db`));
  await store.init();
  const service = new CronService(store, { now: () => NOW, wake: () => {} });
  return { store, service };
}

describe('RRULE 子集解析与求值', () => {
  it('DAILY + INTERVAL + BYHOUR/BYMINUTE：按锚点日期间隔推进', () => {
    const rrule = 'FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=30';
    const parsed = parseRRule(rrule);
    expect(parsed.freq).toBe('DAILY');
    expect(parsed.interval).toBe(2);
    expect(
      computeNextRruleRun(rrule, NOW, 'UTC', { anchorAt: NOW })
    ).toBe('2026-01-01T09:30:00.000Z');
    expect(
      computeNextRruleRun(
        rrule,
        Date.parse('2026-01-01T10:00:00.000Z'),
        'UTC',
        { anchorAt: NOW }
      )
    ).toBe('2026-01-03T09:30:00.000Z');
  });

  it('WEEKLY + BYDAY：按星期集合推进', () => {
    const rrule = 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=8;BYMINUTE=0';
    expect(
      computeNextRruleRun(rrule, NOW, 'UTC', { anchorAt: NOW })
    ).toBe('2026-01-02T08:00:00.000Z'); // Friday
    expect(
      computeNextRruleRun(
        rrule,
        Date.parse('2026-01-02T09:00:00.000Z'),
        'UTC',
        { anchorAt: NOW }
      )
    ).toBe('2026-01-05T08:00:00.000Z'); // Monday
  });

  it('MONTHLY + BYMONTHDAY=31：无该日期的月份跳过（RFC 语义）', () => {
    const rrule = 'FREQ=MONTHLY;BYMONTHDAY=31;BYHOUR=9;BYMINUTE=0';
    expect(
      computeNextRruleRun(rrule, NOW, 'UTC', { anchorAt: NOW })
    ).toBe('2026-01-31T09:00:00.000Z');
    expect(
      computeNextRruleRun(
        rrule,
        Date.parse('2026-01-31T10:00:00.000Z'),
        'UTC',
        { anchorAt: NOW }
      )
    ).toBe('2026-03-31T09:00:00.000Z');
  });

  it('MONTHLY + 序号 BYDAY（-1FR）：月末最后周五', () => {
    const rrule = 'FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=9;BYMINUTE=0';
    expect(
      computeNextRruleRun(rrule, NOW, 'UTC', { anchorAt: NOW })
    ).toBe('2026-01-30T09:00:00.000Z');
  });

  it('UNTIL 之后返回 null；COUNT 由解析结果暴露给 repeat.times', () => {
    const rrule =
      'FREQ=DAILY;UNTIL=20260103T000000Z;BYHOUR=9;BYMINUTE=0';
    expect(parseRRule(rrule).until).toBe('2026-01-03T00:00:00.000Z');
    expect(
      computeNextRruleRun(rrule, NOW, 'UTC', { anchorAt: NOW })
    ).toBe('2026-01-01T09:00:00.000Z');
    expect(
      computeNextRruleRun(
        rrule,
        Date.parse('2026-01-01T10:00:00.000Z'),
        'UTC',
        { anchorAt: NOW }
      )
    ).toBe('2026-01-02T09:00:00.000Z');
    expect(
      computeNextRruleRun(
        rrule,
        Date.parse('2026-01-02T10:00:00.000Z'),
        'UTC',
        { anchorAt: NOW }
      )
    ).toBeNull();

    expect(parseRRule('FREQ=DAILY;COUNT=2').count).toBe(2);
  });

  it('非法/越界 RRULE 拒绝（白名单、互斥、BY* 范围、候选耗尽）', () => {
    const invalid = [
      'INTERVAL=2',
      'FREQ=SECONDLY',
      'FREQ=DAILY;INTERVAL=0',
      'FREQ=DAILY;COUNT=1001',
      'FREQ=DAILY;COUNT=2;UNTIL=20260103T000000Z',
      'FREQ=DAILY;BYSETPOS=1',
      'FREQ=WEEKLY;BYMONTHDAY=1',
      'FREQ=WEEKLY;BYDAY=1MO',
      'FREQ=MONTHLY;BYDAY=0MO',
      'FREQ=MONTHLY;BYMONTHDAY=32',
      'FREQ=DAILY;BYHOUR=24',
      'FREQ=DAILY;BYMINUTE=60',
    ];
    for (const rrule of invalid) {
      expect(() => parseRRule(rrule)).toThrow(RRuleValidationError);
    }
    expect(
      computeNextRruleRun(
        'FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30;BYHOUR=0;BYMINUTE=0',
        NOW,
        'UTC',
        { anchorAt: NOW }
      )
    ).toBeNull();
  });

  it('CronService：rrule 持久化、repeat.times 取 COUNT、无未来/非法输入拒绝', async () => {
    const { store, service } = await makeService();
    try {
      const job = await service.create({
        name: 'rrule-daily',
        prompt: 'p',
        scheduleMode: 'rrule',
        rrule: 'FREQ=DAILY;COUNT=2;BYHOUR=9;BYMINUTE=30',
        timezone: 'UTC',
      });
      expect(job.schedule.kind).toBe('rrule');
      expect(job.schedule.rrule).toBe(
        'FREQ=DAILY;COUNT=2;BYHOUR=9;BYMINUTE=30'
      );
      expect(job.schedule.tz).toBe('UTC');
      expect(job.nextRunAt).toBe('2026-01-01T09:30:00.000Z');
      expect(job.repeat.times).toBe(2);
      const loaded = await store.getJob(job.id);
      expect(loaded?.schedule.kind).toBe('rrule');
      expect(loaded?.schedule.rrule).toBe(job.schedule.rrule);

      await expect(
        service.create({
          name: 'bad-rrule',
          prompt: 'p',
          scheduleMode: 'rrule',
          rrule: 'FREQ=DAILY;COUNT=2;UNTIL=20260103T000000Z',
          timezone: 'UTC',
        })
      ).rejects.toThrow();

      await expect(
        service.create({
          name: 'past-rrule',
          prompt: 'p',
          scheduleMode: 'rrule',
          rrule: 'FREQ=DAILY;UNTIL=20251231T000000Z;BYHOUR=9;BYMINUTE=0',
          timezone: 'UTC',
        })
      ).rejects.toThrow();
    } finally {
      await store.close();
    }
  });
});
