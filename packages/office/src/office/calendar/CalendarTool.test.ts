/**
 * CalendarTool 集成测试
 * 验证增删改查 + .ics 文件读写
 * 使用临时目录隔离测试数据
 *
 * 2026-11-06 修复：此前设的是 `PYAPP_HOME`（**已弃用别名，`resolvePyappHome()` 不读**）
 * ⇒ 用例实际把 `测试会议 / 旧标题 / 待删除 / Alice 生日聚会` 等 fixture 写进**生产**日历目录
 * `~/.pyapp/office/calendars/`，随后被运行中的应用当作真实日程消费（生成 source_triggers /
 * workitems / pending_proactive_pushes / 通知）。现改用契约键 `LIRI_HOME`
 *（`productEnvKey('HOME')`，见 `packages/kernel/src/core/productIdentity.ts`）。
 */

import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EventStatus } from './types';
import {
  CalendarEvents,
  getCalendarEventBus,
  type CalendarEventUpdatedPayload,
} from './CalendarEventBus';

const testHome = path.join(os.tmpdir(), 'pyapp-cal-test-' + Date.now());
const HOME_KEY = 'LIRI_HOME';
let originalHome: string | undefined;

beforeEach(() => {
  if (fs.existsSync(testHome)) fs.rmSync(testHome, { recursive: true });
  fs.mkdirSync(testHome, { recursive: true });
  originalHome = process.env[HOME_KEY];
  process.env[HOME_KEY] = testHome;
});

afterEach(() => {
  if (fs.existsSync(testHome)) fs.rmSync(testHome, { recursive: true });
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('CalendarTool', () => {
  test('add + list 往返', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '测试会议',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });

    expect(event.summary).toBe('测试会议');
    expect(event.id).toStartWith('event-');

    const events = await cal.list();
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.some((e) => e.summary === '测试会议')).toBe(true);
  });

  test('带时区偏移的 ISO 时间导出后按同一瞬间 UTC 读回', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();
    const event = await cal.add({
      summary: '跨时区会议',
      start: '2026-07-20T09:00:00-05:00',
      end: '2026-07-20T10:00:00-05:00',
    });

    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.start).toBe('2026-07-20T14:00:00Z');
    expect(listed?.end).toBe('2026-07-20T15:00:00Z');
  });

  test('update 修改日程', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '旧标题',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });

    await cal.update(event.id, { summary: '新标题' });

    const events = await cal.list();
    const updated = events.find((e) => e.id === event.id);
    expect(updated?.summary).toBe('新标题');
  });

  test('add/update 拒绝纯空白标题并归一化首尾空格', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    await expect(
      cal.add({
        summary: '   ',
        start: '2026-07-20T09:00:00Z',
        end: '2026-07-20T10:00:00Z',
      })
    ).rejects.toThrow('日程标题不能为空');

    const event = await cal.add({
      summary: '  首尾空格  ',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });
    expect(event.summary).toBe('首尾空格');
    expect((await cal.list()).find((e) => e.id === event.id)?.summary).toBe(
      '首尾空格'
    );

    await expect(
      cal.update(event.id, { summary: '   ' })
    ).rejects.toThrow('日程标题不能为空');
    expect((await cal.list()).find((e) => e.id === event.id)?.summary).toBe(
      '首尾空格'
    );
  });

  test('delete 删除日程', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '待删除',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });

    await cal.delete(event.id);

    const events = await cal.list();
    expect(events.find((e) => e.id === event.id)).toBeUndefined();
  });

  test('delete 不存在的日程抛 NOT_FOUND', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();
    await expect(cal.delete('no-such-event')).rejects.toThrow(/不存在/);
  });

  test('search 搜索日程', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    await cal.add({
      summary: 'Alice 生日聚会',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      description: '记得买蛋糕和气球',
    });

    const r1 = await cal.search('生日');
    expect(r1.length).toBeGreaterThanOrEqual(1);

    const r2 = await cal.search('不存在的关键词');
    expect(r2.length).toBe(0);
  });

  test('add + list 往返保留 reminderMinutes', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '提醒往返',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      reminderMinutes: [30, 1440],
    });

    expect(event.reminderMinutes).toEqual([30, 1440]);
    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.reminderMinutes).toEqual([30, 1440]);
  });

  test('仅传 reminder 时派生 reminderMinutes', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: 'reminder 派生',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      reminder: { minutesBefore: 45, method: 'push' },
    });

    expect(event.reminderMinutes).toEqual([45]);
    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.reminderMinutes).toEqual([45]);
  });

  test('reminderMinutes: [] 显式不提醒，add + list 往返保持空数组', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '不提醒日程',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      reminderMinutes: [],
    });

    expect(event.reminderMinutes).toEqual([]);
    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.reminderMinutes).toEqual([]);
  });

  test('add/update 拒绝非法时间与结束早于开始', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    await expect(
      cal.add({
        summary: 'bad-time',
        start: 'not-a-date',
        end: '2026-07-20T10:00:00Z',
      })
    ).rejects.toThrow('日程时间格式无效');
    await expect(
      cal.add({
        summary: 'bad-range',
        start: '2026-07-20T10:00:00Z',
        end: '2026-07-20T09:00:00Z',
      })
    ).rejects.toThrow('结束时间不能早于开始时间');
    // 校验失败不落盘
    expect(
      (await cal.list()).some((e) => e.summary === 'bad-range')
    ).toBe(false);

    const event = await cal.add({
      summary: 'ok-range',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });
    await expect(
      cal.update(event.id, { start: '2026-07-20T11:00:00Z' })
    ).rejects.toThrow('结束时间不能早于开始时间');
    // 失败更新不改动原事件
    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.start).toBe('2026-07-20T09:00:00Z');
  });

  test('含逗号/分号/换行/反斜杠的文本 add + list 往返保持原值', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '会议, 讨论; 重点\n第二行',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      description: '描述\\路径, 逗号; 分号\n换行',
      location: 'A, B; C',
      tags: ['alpha', 'beta,gamma', 'x;y'],
    });

    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.summary).toBe('会议, 讨论; 重点\n第二行');
    expect(listed?.description).toBe('描述\\路径, 逗号; 分号\n换行');
    expect(listed?.location).toBe('A, B; C');
    expect(listed?.tags).toEqual(['alpha', 'beta,gamma', 'x;y']);
  });

  test('update 修改标题/时间后保留已持久化的 reminderMinutes', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    const event = await cal.add({
      summary: '改期前',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
      reminderMinutes: [30],
    });

    await cal.update(event.id, {
      summary: '改期后',
      start: '2026-07-21T09:00:00Z',
      end: '2026-07-21T10:00:00Z',
    });

    const listed = (await cal.list()).find((e) => e.id === event.id);
    expect(listed?.summary).toBe('改期后');
    expect(listed?.reminderMinutes).toEqual([30]);
  });

  test('updateStatus 发布带状态的 EVENT_UPDATED 并维护 completedAt', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();
    const event = await cal.add({
      summary: '完成态测试',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });
    const updates: CalendarEventUpdatedPayload[] = [];
    const sub = getCalendarEventBus().subscribe(
      CalendarEvents.EVENT_UPDATED,
      (payload) => {
        updates.push(payload as CalendarEventUpdatedPayload);
      }
    );
    try {
      const done = await cal.updateStatus(event.id, EventStatus.COMPLETED);
      expect(done.completedAt).toBeTruthy();
      expect(updates).toHaveLength(1);
      expect(updates[0]!.prevEvent.status).toBe(EventStatus.PENDING);
      expect(updates[0]!.newEvent.status).toBe(EventStatus.COMPLETED);

      const reopened = await cal.updateStatus(event.id, EventStatus.PENDING);
      expect(reopened.completedAt).toBeUndefined();
      expect(updates).toHaveLength(2);
      expect(updates[1]!.prevEvent.status).toBe(EventStatus.COMPLETED);
      expect(updates[1]!.newEvent.status).toBe(EventStatus.PENDING);

      const listed = (await cal.list()).find((e) => e.id === event.id);
      expect(listed?.status).toBe(EventStatus.PENDING);
      expect(listed?.completedAt).toBeUndefined();
    } finally {
      sub.unsubscribe();
    }
  });

  test('updateStatus 重复完成保留 completedAt，重新完成才刷新', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();
    const event = await cal.add({
      summary: '完成时间幂等',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });

    const first = await cal.updateStatus(event.id, EventStatus.COMPLETED);
    expect(first.completedAt).toBeTruthy();
    // .ics 持久化精确到秒（解析后不保留毫秒）
    const persisted = first.completedAt!.replace(/\.\d{3}Z$/, 'Z');
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await cal.updateStatus(event.id, EventStatus.COMPLETED);
    expect(second.completedAt).toBe(persisted);

    const pending = await cal.updateStatus(event.id, EventStatus.PENDING);
    expect(pending.completedAt).toBeUndefined();
    const third = await cal.updateStatus(event.id, EventStatus.COMPLETED);
    expect(third.completedAt).toBeTruthy();
  });

  test('update 改状态：completed 写 completedAt，切离 completed 清空', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();
    const event = await cal.add({
      summary: '编辑状态测试',
      start: '2026-07-20T09:00:00Z',
      end: '2026-07-20T10:00:00Z',
    });

    await cal.update(event.id, { status: EventStatus.COMPLETED });
    const done = (await cal.list()).find((e) => e.id === event.id);
    expect(done?.status).toBe(EventStatus.COMPLETED);
    expect(done?.completedAt).toBeTruthy();

    await cal.update(event.id, { status: EventStatus.CANCELLED });
    const cancelled = (await cal.list()).find((e) => e.id === event.id);
    expect(cancelled?.status).toBe(EventStatus.CANCELLED);
    expect(cancelled?.completedAt).toBeUndefined();
  });

  test('list 按文件系统遍历（无排序保证），handler 层应自行排序', async () => {
    const { CalendarTool } = await import('./CalendarTool');
    const cal = new CalendarTool();

    await cal.add({
      summary: 'B',
      start: '2026-08-01T00:00:00Z',
      end: '2026-08-01T01:00:00Z',
    });
    await cal.add({
      summary: 'A',
      start: '2026-07-01T00:00:00Z',
      end: '2026-07-01T01:00:00Z',
    });

    const events = await cal.list();
    // CalendarTool.list() 不保证排序，handler 层负责 sort()
    expect(events.length).toBeGreaterThanOrEqual(2);
  });
});
