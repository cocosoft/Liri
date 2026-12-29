/**
 * #686：CalendarMerger 聚合关键词过滤（手动/Cron/AI 三源一致）。
 */
import { describe, expect, it } from 'bun:test';
import { CalendarMerger } from '@openliri/office/calendar/CalendarMerger';
import { EventStatus } from '@openliri/office/calendar/types';
import type { CalendarEvent } from '@openliri/office/calendar/types';
import type { AIScheduleIndex } from '@openliri/office/calendar/AIScheduleIndex';
import type { CronJobStorePort } from '@openliri/office/ports';

const RANGE = { start: '2027-06-01', end: '2027-06-10', timezone: 'UTC' };

const EVENTS: CalendarEvent[] = [
  {
    id: 'ev-budget',
    summary: '预算评审会',
    description: '讨论年度成本',
    location: 'A 会议室',
    start: '2027-06-01T09:00:00Z',
    end: '2027-06-01T10:00:00Z',
    status: EventStatus.PENDING,
    tags: ['财务'],
  },
  {
    id: 'ev-release',
    summary: '发布复盘',
    description: '版本回顾',
    location: '线上会议',
    start: '2027-06-02T09:00:00Z',
    end: '2027-06-02T10:00:00Z',
    status: EventStatus.PENDING,
  },
];

function makeMerger(): CalendarMerger {
  const store = {
    async init() {},
    async loadJobs() {
      return [
        {
          id: 'job-daily',
          name: '每日站会',
          state: 'scheduled',
          schedule: { expr: '0 9 * * *', display: '每天 09:00' },
        },
        {
          id: 'job-weekly',
          name: '周报汇总任务',
          state: 'scheduled',
          schedule: { expr: '0 10 * * 1', display: '每周一 10:00' },
        },
      ];
    },
    async close() {},
  } as unknown as CronJobStorePort;
  const aiIndex = {
    async init() {},
    async listActive() {
      return [
        {
          id: 'ai-1',
          calendarEventId: 'ev-budget',
          sessionId: 's1',
          conversationSnippet: '预算讨论片段',
          deleted: false,
          createdAt: '',
        },
        {
          id: 'ai-2',
          calendarEventId: 'ev-release',
          sessionId: 's2',
          conversationSnippet: '发布复盘片段',
          deleted: false,
          createdAt: '',
        },
      ];
    },
    async close() {},
  } as unknown as AIScheduleIndex;
  return new CalendarMerger(store, aiIndex);
}

describe('#686 CalendarMerger 关键词过滤', () => {
  it('按标题/描述/地点/Cron 名称/AI 摘要过滤三源（不区分大小写）', async () => {
    const result = await makeMerger().getMergedEvents(
      { ...RANGE, q: '预算' },
      EVENTS
    );
    expect(result.errors).toEqual([]);
    expect(result.data.calendarEvents.map((e) => e.id)).toEqual(['ev-budget']);
    expect(result.data.cronEvents).toEqual([]);
    expect(result.data.aiSchedules.map((e) => e.id)).toEqual(['ai-1']);
  });

  it('Cron 名称与手动地点可匹配；无 q 返回全部', async () => {
    const cron = await makeMerger().getMergedEvents(
      { ...RANGE, q: '周报' },
      EVENTS
    );
    expect(cron.data.calendarEvents).toEqual([]);
    expect(cron.data.cronEvents.map((e) => e.jobId)).toEqual(['job-weekly']);
    expect(cron.data.aiSchedules).toEqual([]);

    const location = await makeMerger().getMergedEvents(
      { ...RANGE, q: '线上会议' },
      EVENTS
    );
    expect(location.data.calendarEvents.map((e) => e.id)).toEqual([
      'ev-release',
    ]);

    const all = await makeMerger().getMergedEvents(RANGE, EVENTS);
    expect(all.data.calendarEvents).toHaveLength(2);
    expect(all.data.cronEvents).toHaveLength(2);
    expect(all.data.aiSchedules).toHaveLength(2);
  });
});
