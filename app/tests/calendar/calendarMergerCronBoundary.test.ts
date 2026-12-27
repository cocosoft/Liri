/**
 * CalendarMerger Cron 实例展开边界：
 * 查询范围 [start, end) 起点恰好触发时应包含该实例，结束时刻触发应排除。
 */
import { describe, expect, it } from 'bun:test';
import { CalendarMerger } from '@openliri/office/calendar/CalendarMerger';
import type { AIScheduleIndex } from '@openliri/office/calendar/AIScheduleIndex';
import type { CronJobStorePort } from '@openliri/office/ports';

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
  const aiIndex = {
    async init() {},
    async listActive() {
      return [];
    },
    async close() {},
  } as unknown as AIScheduleIndex;
  return new CalendarMerger(store, aiIndex);
}

describe('CalendarMerger Cron 区间边界', () => {
  it('范围起点恰好触发时包含起点实例', async () => {
    const result = await makeMerger().getMergedEvents(
      { start: '2027-06-01', end: '2027-06-03', timezone: 'UTC' },
      []
    );
    const occurrences = result.data.cronEvents[0]?.occurrences ?? [];
    expect(occurrences).toEqual([
      { date: '2027-06-01', time: '00:00' },
      { date: '2027-06-02', time: '00:00' },
    ]);
  });

  it('范围结束时刻的触发按右开区间排除', async () => {
    const result = await makeMerger().getMergedEvents(
      { start: '2027-06-01', end: '2027-06-02', timezone: 'UTC' },
      []
    );
    const occurrences = result.data.cronEvents[0]?.occurrences ?? [];
    expect(occurrences).toEqual([{ date: '2027-06-01', time: '00:00' }]);
  });
});
