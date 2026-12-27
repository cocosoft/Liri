/**
 * CalendarMerger 时区展示：Cron 实例与 AI 日程的 date/time 必须按请求时区格式化，
 * 不能按服务器进程本地时区输出。
 */
import { describe, expect, it } from 'bun:test';
import { CalendarMerger } from '@openliri/office/calendar/CalendarMerger';
import { EventStatus } from '@openliri/office/calendar/types';
import type { CalendarEvent } from '@openliri/office/calendar/types';
import type { AIScheduleIndex } from '@openliri/office/calendar/AIScheduleIndex';
import type { CronJobStorePort } from '@openliri/office/ports';

const JOB_SCHEDULE = { expr: '0 9 * * *' };
const RANGE = {
  start: '2027-05-31T20:00:00Z',
  end: '2027-06-03T00:00:00Z',
};

const AI_EVENT: CalendarEvent = {
  id: 'ev-1',
  summary: 'AI 会议',
  start: '2027-06-01T16:00:00Z',
  end: '2027-06-01T17:00:00Z',
  status: EventStatus.PENDING,
};

function makeMerger(jobTz?: string): CalendarMerger {
  const jobs = [
    {
      id: 'job-1',
      name: '每日站会',
      state: 'scheduled',
      schedule: { ...JOB_SCHEDULE, ...(jobTz ? { tz: jobTz } : {}) },
    },
  ];
  const store = {
    async init() {},
    async loadJobs() {
      return jobs;
    },
    async close() {},
  } as unknown as CronJobStorePort;
  const entries = [
    {
      id: 'ais-1',
      calendarEventId: 'ev-1',
      sessionId: 's1',
      deleted: false,
      createdAt: '',
    },
  ];
  const aiIndex = {
    async init() {},
    async listActive() {
      return entries;
    },
    async close() {},
  } as unknown as AIScheduleIndex;
  return new CalendarMerger(store, aiIndex);
}

describe('CalendarMerger 时区展示', () => {
  it('Cron 实例按请求时区格式化：Asia/Tokyo 与 America/Los_Angeles 均为 09:00', async () => {
    for (const timezone of ['Asia/Tokyo', 'America/Los_Angeles']) {
      const result = await makeMerger().getMergedEvents(
        { ...RANGE, timezone },
        []
      );
      expect(result.errors).toEqual([]);
      expect(result.data.cronEvents[0]?.occurrences[0]).toEqual({
        date: '2027-06-01',
        time: '09:00',
      });
    }
  });

  it('AI 日程按请求时区输出日期时间', async () => {
    const tokyo = await makeMerger().getMergedEvents(
      { ...RANGE, timezone: 'Asia/Tokyo' },
      [AI_EVENT]
    );
    expect(tokyo.data.aiSchedules[0]).toMatchObject({
      date: '2027-06-02',
      time: '01:00',
    });

    const losAngeles = await makeMerger().getMergedEvents(
      { ...RANGE, timezone: 'America/Los_Angeles' },
      [AI_EVENT]
    );
    expect(losAngeles.data.aiSchedules[0]).toMatchObject({
      date: '2027-06-01',
      time: '09:00',
    });
  });

  it('Cron 任务自带 tz 时：按触发绝对时间换算为用户时区展示', async () => {
    // LA 9:00 = 2027-06-01T16:00:00Z ⇒ Asia/Tokyo 为 2027-06-02 01:00
    const result = await makeMerger('America/Los_Angeles').getMergedEvents(
      { ...RANGE, timezone: 'Asia/Tokyo' },
      []
    );
    expect(result.data.cronEvents[0]?.occurrences[0]).toEqual({
      date: '2027-06-02',
      time: '01:00',
    });
  });
});
