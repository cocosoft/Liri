/**
 * CalendarMerger 查询范围边界时区：
 * date-only 范围（YYYY-MM-DD）必须按请求时区本地 00:00 解析，[start, end) 内三源一致。
 */
import { describe, expect, it } from 'bun:test';
import { CalendarMerger } from '@openliri/office/calendar/CalendarMerger';
import { EventStatus } from '@openliri/office/calendar/types';
import type { CalendarEvent } from '@openliri/office/calendar/types';
import type { AIScheduleIndex } from '@openliri/office/calendar/AIScheduleIndex';
import type { CronJobStorePort } from '@openliri/office/ports';

const EVENT_TOKYO_0100: CalendarEvent = {
  id: 'ev-1',
  summary: '东京凌晨会议',
  start: '2027-05-31T16:00:00Z',
  end: '2027-05-31T17:00:00Z',
  status: EventStatus.PENDING,
};

function makeMerger(): CalendarMerger {
  const jobs = [
    {
      id: 'job-midnight',
      name: '午夜任务',
      state: 'scheduled',
      schedule: { expr: '0 0 * * *' },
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

describe('CalendarMerger 查询范围时区边界', () => {
  it('Asia/Tokyo date-only 范围包含本地首日 00:00 Cron 与 01:00 手动/AI 日程', async () => {
    const result = await makeMerger().getMergedEvents(
      { start: '2027-06-01', end: '2027-06-02', timezone: 'Asia/Tokyo' },
      [EVENT_TOKYO_0100]
    );
    expect(result.errors).toEqual([]);
    expect(result.data.calendarEvents.map((e) => e.id)).toEqual(['ev-1']);
    expect(result.data.aiSchedules[0]).toMatchObject({
      date: '2027-06-01',
      time: '01:00',
    });
    expect(result.data.cronEvents[0]?.occurrences).toEqual([
      { date: '2027-06-01', time: '00:00' },
    ]);
  });
});
