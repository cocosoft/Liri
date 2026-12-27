/**
 * A6-1-2b：calendar 域领域服务（@openliri/office/calendar/api/calendarApiService）单测
 */
import { describe, expect, it } from 'bun:test';
import {
  addCalendarEvent,
  batchUpdateCalendarStatus,
  checkCalendarOverdue,
  deleteCalendarEvent,
  exportCalendarIcs,
  getMergedCalendarEvents,
  listCalendarEvents,
  updateCalendarEvent,
  updateCalendarEventStatus,
  type CalendarApiDeps,
  type CalendarMergerLike,
  type CalendarToolLike,
} from '@openliri/office/calendar/api/calendarApiService';
import { EventStatus } from '@openliri/office/calendar/types';
import type {
  CalendarAddArgs,
  CalendarEvent,
} from '@openliri/office/calendar/types';
import type { CronJobStorePort } from '@openliri/office/ports';

function evt(
  id: string,
  start: string,
  end: string,
  summary = '会议',
  description = ''
): CalendarEvent {
  return {
    id,
    summary,
    start,
    end,
    description,
    status: EventStatus.PENDING,
  };
}

function makeFakeTool(events: CalendarEvent[]) {
  const calls: {
    added: CalendarAddArgs[];
    updated: Array<{ id: string; updates: Partial<CalendarEvent> }>;
    deleted: string[];
    statusUpdates: Array<{ id: string; status: EventStatus }>;
    batch: Array<{ ids: string[]; status: EventStatus }>;
    exported: string[];
  } = {
    added: [],
    updated: [],
    deleted: [],
    statusUpdates: [],
    batch: [],
    exported: [],
  };
  const tool: CalendarToolLike = {
    async list() {
      return events;
    },
    async add(args) {
      calls.added.push(args);
      return { ...evt('new-1', args.start, args.end, args.summary), ...args };
    },
    async update(id, updates) {
      calls.updated.push({ id, updates });
    },
    async delete(id) {
      calls.deleted.push(id);
    },
    async updateStatus(id, status) {
      calls.statusUpdates.push({ id, status });
      return { ...evt(id, '2026-01-01', '2026-01-01'), status };
    },
    async batchUpdateStatus(ids, status) {
      calls.batch.push({ ids, status });
      return ids.length;
    },
    async checkOverdue() {
      return ['a', 'b'];
    },
    async export(id) {
      calls.exported.push(id);
      return `/tmp/${id}.ics`;
    },
  };
  return { tool, calls };
}

const fakeStore = {} as CronJobStorePort;

describe('A6-1-2b calendarApiService', () => {
  it('listCalendarEvents：from/to/q 过滤并按 start 升序', async () => {
    const events = [
      evt('b', '2026-01-02T10:00:00Z', '2026-01-02T11:00:00Z', '周会'),
      evt('a', '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z', '评审', '重要'),
      evt('c', '2026-01-05T10:00:00Z', '2026-01-05T11:00:00Z', '复盘'),
    ];
    const { tool } = makeFakeTool(events);
    const deps: Partial<CalendarApiDeps> = { createCalendarTool: () => tool };

    const all = await listCalendarEvents({}, deps);
    expect(all.map((e) => e.id)).toEqual(['a', 'b', 'c']);

    const ranged = await listCalendarEvents(
      { from: '2026-01-02T00:00:00Z', to: '2026-01-05T09:00:00Z' },
      deps
    );
    expect(ranged.map((e) => e.id)).toEqual(['b']);

    const dateOnly = await listCalendarEvents(
      { from: '2026-01-02', to: '2026-01-02' },
      deps
    );
    expect(dateOnly.map((e) => e.id)).toEqual(['b']);

    const searched = await listCalendarEvents({ q: '重要' }, deps);
    expect(searched.map((e) => e.id)).toEqual(['a']);
  });

  it('listCalendarEvents：q 不区分大小写并匹配地点', async () => {
    const events = [
      evt(
        'english',
        '2026-01-01T10:00:00Z',
        '2026-01-01T11:00:00Z',
        'Review Meeting'
      ),
      {
        ...evt(
          'location',
          '2026-01-02T10:00:00Z',
          '2026-01-02T11:00:00Z',
          '周会'
        ),
        location: 'Room A',
      },
    ];
    const { tool } = makeFakeTool(events);
    const deps: Partial<CalendarApiDeps> = { createCalendarTool: () => tool };

    expect(
      (await listCalendarEvents({ q: 'review' }, deps)).map((e) => e.id)
    ).toEqual(['english']);
    expect(
      (await listCalendarEvents({ q: 'ROOM' }, deps)).map((e) => e.id)
    ).toEqual(['location']);
  });

  it('addCalendarEvent：缺 summary ⇒ 400 语义；成功时透传 reminder/reminderMinutes', async () => {
    const { tool, calls } = makeFakeTool([]);
    const deps = { createCalendarTool: () => tool };

    const invalid = await addCalendarEvent({}, deps);
    expect(invalid).toEqual({
      ok: false,
      reason: 'missing-summary',
      message: '日程标题不能为空',
    });
    expect(await addCalendarEvent({ summary: '   ' }, deps)).toEqual({
      ok: false,
      reason: 'missing-summary',
      message: '日程标题不能为空',
    });

    const ok = await addCalendarEvent(
      {
        summary: '评审会',
        start: '2026-01-01T10:00:00Z',
        end: '2026-01-01T11:00:00Z',
        description: 'desc',
        minutesBefore: 30,
      },
      deps
    );
    expect(ok.ok).toBe(true);
    expect(calls.added.length).toBe(1);
    expect(calls.added[0]).toMatchObject({
      summary: '评审会',
      reminder: { minutesBefore: 30, method: 'push' },
      reminderMinutes: [30],
    });

    // 缺省 start 走当前时间、end 为空串
    await addCalendarEvent({ summary: '默认时间' }, deps);
    expect(calls.added[1]!.start.length).toBeGreaterThan(0);
    expect(calls.added[1]!.end).toBe('');

    // 显式 reminderMinutes 数组（含空数组=不提醒）优先于默认；不走 minutesBefore
    await addCalendarEvent(
      { summary: '不提醒', start: '2026-01-01T10:00:00Z', reminderMinutes: [] },
      deps
    );
    expect(calls.added[2]).toMatchObject({ reminderMinutes: [] });
    expect(calls.added[2]!.reminder).toBeUndefined();

    await addCalendarEvent(
      {
        summary: '多提醒',
        start: '2026-01-01T10:00:00Z',
        reminderMinutes: [60, '15', -3, 'bad'],
      },
      deps
    );
    expect(calls.added[3]!.reminderMinutes).toEqual([60, 15]);

    // 非法 status 拒绝且不写盘
    const invalidStatus = await addCalendarEvent(
      {
        summary: '非法状态',
        start: '2026-01-01T10:00:00Z',
        status: 'bogus',
      },
      deps
    );
    expect(invalidStatus).toEqual({
      ok: false,
      reason: 'invalid-status',
      message: '无效的状态值：bogus',
    });
    expect(calls.added).toHaveLength(4);

    // 时间范围校验：end < start / 非法时间 ⇒ invalid-time，不调用工具
    expect(
      await addCalendarEvent(
        {
          summary: '时间倒挂',
          start: '2026-01-01T10:00:00Z',
          end: '2026-01-01T09:00:00Z',
        },
        deps
      )
    ).toEqual({
      ok: false,
      reason: 'invalid-time',
      message: '结束时间不能早于开始时间',
    });
    expect(
      await addCalendarEvent({ summary: '非法时间', start: 'not-a-date' }, deps)
    ).toEqual({
      ok: false,
      reason: 'invalid-time',
      message: '日程时间格式无效',
    });
    expect(calls.added).toHaveLength(4);
  });

  it('update / delete / export 透传参数', async () => {
    const { tool, calls } = makeFakeTool([]);
    const deps = { createCalendarTool: () => tool };
    await updateCalendarEvent('id-1', { summary: '改' }, deps);
    expect(calls.updated).toEqual([{ id: 'id-1', updates: { summary: '改' } }]);

    expect(await updateCalendarEvent('id-1', { summary: '   ' }, deps)).toEqual(
      {
        ok: false,
        reason: 'missing-summary',
        message: '日程标题不能为空',
      }
    );
    expect(calls.updated).toHaveLength(1);

    // 非法 status 拒绝且不调用 update；合法 status 透传
    expect(
      await updateCalendarEvent('id-1', { status: 'bogus' }, deps)
    ).toEqual({
      ok: false,
      reason: 'invalid-status',
      message: '无效的状态值：bogus',
    });
    expect(calls.updated).toHaveLength(1);
    expect(
      await updateCalendarEvent('id-1', { status: EventStatus.COMPLETED }, deps)
    ).toEqual({ ok: true });
    expect(calls.updated).toHaveLength(2);
    expect(calls.updated[1]!.updates.status).toBe(EventStatus.COMPLETED);
    await deleteCalendarEvent('id-1', deps);
    expect(calls.deleted).toEqual(['id-1']);
    await expect(exportCalendarIcs('id-1', deps)).resolves.toBe(
      '/tmp/id-1.ics'
    );
  });

  it('updateCalendarEventStatus：缺 status / 非法状态 / 成功更新', async () => {
    const { tool, calls } = makeFakeTool([]);
    const deps = { createCalendarTool: () => tool };

    expect(await updateCalendarEventStatus('a', {}, deps)).toEqual({
      ok: false,
      reason: 'missing-status',
      message: '缺少 status 参数',
    });
    expect(
      await updateCalendarEventStatus('a', { status: 'nope' }, deps)
    ).toEqual({
      ok: false,
      reason: 'invalid-status',
      message: '无效的状态值：nope',
    });

    const ok = await updateCalendarEventStatus(
      'a',
      { status: EventStatus.COMPLETED },
      deps
    );
    expect(ok.ok).toBe(true);
    expect(calls.statusUpdates).toEqual([
      { id: 'a', status: EventStatus.COMPLETED },
    ]);
  });

  it('batchUpdateCalendarStatus：缺参 ⇒ 400 语义；成功返回 updated/total', async () => {
    const { tool, calls } = makeFakeTool([]);
    const deps = { createCalendarTool: () => tool };

    expect(await batchUpdateCalendarStatus({ ids: ['a'] }, deps)).toEqual({
      ok: false,
      reason: 'missing-params',
      message: '缺少 ids 数组或 status 参数',
    });
    const ok = await batchUpdateCalendarStatus(
      { ids: ['a', 'b'], status: EventStatus.CANCELLED },
      deps
    );
    expect(ok).toEqual({ ok: true, updated: 2, total: 2 });
    expect(calls.batch).toEqual([
      { ids: ['a', 'b'], status: EventStatus.CANCELLED },
    ]);

    // 非法 status 批量接口同样拒绝，不调用工具
    expect(
      await batchUpdateCalendarStatus({ ids: ['a'], status: 'bogus' }, deps)
    ).toEqual({
      ok: false,
      reason: 'invalid-status',
      message: '无效的状态值：bogus',
    });
    expect(calls.batch).toHaveLength(1);
  });

  it('checkCalendarOverdue 返回被标记的 id 列表', async () => {
    const { tool } = makeFakeTool([]);
    await expect(
      checkCalendarOverdue({ createCalendarTool: () => tool })
    ).resolves.toEqual(['a', 'b']);
  });

  it('getMergedCalendarEvents：手动日程源失败降级为 errors[calendar]，仍查询 Cron/AI', async () => {
    const baseTool = makeFakeTool([]).tool;
    const failingTool: CalendarToolLike = {
      ...baseTool,
      async list() {
        throw new Error('calendar dir broken');
      },
    };
    let gotEvents: CalendarEvent[] | null = null;
    const merger: CalendarMergerLike = {
      async init() {},
      async getMergedEvents(_range, events) {
        gotEvents = events;
        return {
          data: { calendarEvents: events, cronEvents: [], aiSchedules: [] },
          errors: [
            { source: 'ai', code: 'AI_INDEX_ERROR', message: 'ai fail' },
          ],
          timestamp: 't',
        };
      },
      async close() {},
    };
    const result = await getMergedCalendarEvents(
      { start: '2026-01-01', end: '2026-01-02' },
      {
        createCalendarTool: () => failingTool,
        createCronJobStore: () => fakeStore,
        createMerger: () => merger,
      }
    );
    expect(gotEvents).toEqual([]);
    expect(result).toMatchObject({
      errors: [
        {
          source: 'calendar',
          code: 'CALENDAR_LOAD_ERROR',
          message: '手动日程数据加载失败，请稍后重试',
        },
        { source: 'ai', code: 'AI_INDEX_ERROR', message: 'ai fail' },
      ],
    });
  });

  it('getMergedCalendarEvents：注入 CronJobStore 端口；异常时仍关闭连接', async () => {
    const { tool } = makeFakeTool([evt('a', '2026-01-01', '2026-01-01')]);
    let closed = 0;
    let gotEvents: CalendarEvent[] = [];
    const merger: CalendarMergerLike = {
      async init() {},
      async getMergedEvents(range, events) {
        gotEvents = events;
        return { range, events };
      },
      async close() {
        closed++;
      },
    };

    const result = await getMergedCalendarEvents(
      { start: '2026-01-01', end: '2026-01-02' },
      {
        createCalendarTool: () => tool,
        createCronJobStore: () => fakeStore,
        createMerger: () => merger,
      }
    );
    expect(result).toEqual({
      range: { start: '2026-01-01', end: '2026-01-02' },
      events: gotEvents,
    });
    expect(closed).toBe(1);

    // 异常路径：finally 仍 close
    let closedOnErr = 0;
    const failing: CalendarMergerLike = {
      async init() {},
      async getMergedEvents() {
        throw new Error('boom');
      },
      async close() {
        closedOnErr++;
      },
    };
    await expect(
      getMergedCalendarEvents(
        { start: '2026-01-01', end: '2026-01-02' },
        {
          createCalendarTool: () => tool,
          createCronJobStore: () => fakeStore,
          createMerger: () => failing,
        }
      )
    ).rejects.toThrow('boom');
    expect(closedOnErr).toBe(1);

    // 未注入 CronJobStore 端口 ⇒ 显式失败
    await expect(
      getMergedCalendarEvents(
        { start: '2026-01-01', end: '2026-01-02' },
        { createCalendarTool: () => tool }
      )
    ).rejects.toThrow(/缺少 CronJobStore 端口注入/);
  });
});
