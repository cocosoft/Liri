/**
 * calendar 域 HTTP API 的领域服务（A6-1-2b 归位）
 *
 * 日程查询/新增/更新/删除/导出、状态校验与批量更新、超时检测、聚合日历（手动 + Cron + AI）
 * 的业务逻辑集中在 `@openliri/office`；app 的 HTTP 外壳只保留请求解析、状态码/错误体映射。
 * CronJobStore 由 app 经 `CronJobStorePort` 注入（包内不 import `@modules/tasks`）。
 */
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { CalendarTool } from '../CalendarTool';
import { CalendarMerger } from '../CalendarMerger';
import type { CronJobStorePort } from '../../ports';
import { EventStatus } from '../types';
import type { CalendarAddArgs, CalendarEvent } from '../types';
import { expandRecurringEvents } from '../RecurrenceExpander';
import { CalendarError } from '../CalendarError';
import { assertValidEventTimes } from '../timeRange';

/** CalendarTool 最小结构（便于单测注入 fake） */
export interface CalendarToolLike {
  list(): Promise<CalendarEvent[]>;
  add(args: CalendarAddArgs): Promise<CalendarEvent>;
  update(id: string, updates: Partial<CalendarEvent>): Promise<void>;
  delete(id: string): Promise<void>;
  updateStatus(id: string, status: EventStatus): Promise<CalendarEvent>;
  batchUpdateStatus(ids: string[], status: EventStatus): Promise<number>;
  checkOverdue(): Promise<string[]>;
  export(id: string): Promise<string>;
}

export interface CalendarMergerLike {
  init(): Promise<void>;
  getMergedEvents(
    range: { start: string; end: string; timezone?: string; q?: string },
    events: CalendarEvent[]
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface CalendarApiDeps {
  createCalendarTool: () => CalendarToolLike;
  /** 聚合日历时由 app 注入（生产：`new CronJobStore(resolveTenantDbPath())`） */
  createCronJobStore?: () => CronJobStorePort;
  /** 便于单测替换聚合器；默认使用包内 CalendarMerger */
  createMerger?: (store: CronJobStorePort) => CalendarMergerLike;
}

function resolveDeps(deps?: Partial<CalendarApiDeps>): CalendarApiDeps {
  return {
    createCalendarTool: deps?.createCalendarTool ?? (() => new CalendarTool()),
    createCronJobStore: deps?.createCronJobStore,
    createMerger: deps?.createMerger ?? ((store) => new CalendarMerger(store)),
  };
}

const logger = getLogger('calendar:api');

const VALID_EVENT_STATUSES = Object.values(EventStatus) as string[];

/** status 必须是 EventStatus 枚举值（拒绝任意字符串/数字写入 .ics） */
function isValidEventStatus(value: unknown): value is EventStatus {
  return typeof value === 'string' && VALID_EVENT_STATUSES.includes(value);
}

function invalidStatusResult(value: unknown) {
  return {
    ok: false as const,
    reason: 'invalid-status' as const,
    message: `无效的状态值：${String(value)}`,
  };
}

/** 解析列表范围边界：YYYY-MM-DD 按本地日（to 含当日 23:59:59.999），其余按绝对时间 */
function parseListBoundary(value: string, endOfDay: boolean): number | null {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]) - 1;
    const day = Number(dateOnly[3]);
    const date = endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** 日程列表（支持 from / to / q 过滤并按开始时间排序） */
export async function listCalendarEvents(
  query: { from?: string; to?: string; q?: string },
  deps?: Partial<CalendarApiDeps>
): Promise<CalendarEvent[]> {
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  let events = await cal.list();
  const fromRaw = query.from || '';
  const toRaw = query.to || '';
  const q = (query.q || '').trim().toLowerCase();
  const fromMs = fromRaw ? parseListBoundary(fromRaw, false) : null;
  const toMs = toRaw ? parseListBoundary(toRaw, true) : null;
  if (
    (fromMs !== null || toMs !== null) &&
    events.some((event) => Boolean(event.recurrence))
  ) {
    events = expandRecurringEvents(
      events,
      fromMs ?? Number.NEGATIVE_INFINITY,
      toMs ?? Number.POSITIVE_INFINITY
    );
  }
  if (fromMs !== null) {
    events = events.filter(
      (event) => new Date(event.start).getTime() >= fromMs
    );
  }
  if (toMs !== null) {
    events = events.filter((event) => new Date(event.end).getTime() <= toMs);
  }
  if (q) {
    events = events.filter(
      (event) =>
        event.summary.toLowerCase().includes(q) ||
        (event.description || '').toLowerCase().includes(q) ||
        (event.location || '').toLowerCase().includes(q)
    );
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return events;
}

export type AddCalendarEventResult =
  | { ok: true; event: CalendarEvent }
  | {
      ok: false;
      reason: 'missing-summary' | 'invalid-status' | 'invalid-time';
      message: string;
    };

/** 添加日程（summary 必填；minutesBefore 同步写 reminder 与 reminderMinutes） */
export async function addCalendarEvent(
  body: Record<string, unknown>,
  deps?: Partial<CalendarApiDeps>
): Promise<AddCalendarEventResult> {
  const summary =
    typeof body['summary'] === 'string' ? body['summary'].trim() : '';
  if (!summary) {
    return {
      ok: false,
      reason: 'missing-summary',
      message: '日程标题不能为空',
    };
  }
  if (body['status'] !== undefined && !isValidEventStatus(body['status'])) {
    return invalidStatusResult(body['status']);
  }
  const start =
    typeof body['start'] === 'string'
      ? body['start']
      : new Date().toISOString();
  const end = typeof body['end'] === 'string' ? body['end'] : '';
  try {
    assertValidEventTimes(start, end || start);
  } catch (err) {
    if (err instanceof CalendarError) {
      return { ok: false, reason: 'invalid-time', message: err.message };
    }
    throw err;
  }
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  const rawMinutesBefore = body['minutesBefore'];
  const parsedMinutesBefore =
    rawMinutesBefore === undefined ||
    rawMinutesBefore === null ||
    rawMinutesBefore === ''
      ? NaN
      : Number(rawMinutesBefore);
  const minutesBefore =
    Number.isFinite(parsedMinutesBefore) && parsedMinutesBefore > 0
      ? parsedMinutesBefore
      : undefined;
  const rawReminderMinutes = body['reminderMinutes'];
  const reminderMinutes = Array.isArray(rawReminderMinutes)
    ? rawReminderMinutes
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    : minutesBefore
      ? [minutesBefore]
      : undefined;
  const recurrenceRaw =
    typeof body['recurrence'] === 'string'
      ? body['recurrence'].replace(/^RRULE:/i, '').trim()
      : undefined;
  const event = await cal.add({
    summary,
    start,
    end,
    description: body['description'] as string | undefined,
    location: body['location'] as string | undefined,
    ...(body['allDay'] === true ? { allDay: true } : {}),
    ...(recurrenceRaw ? { recurrence: recurrenceRaw } : {}),
    ...(Array.isArray(body['exdates'])
      ? { exdates: body['exdates'].map((item) => String(item)) }
      : {}),
    status: body['status'] as EventStatus | undefined,
    priority: body['priority'] as number | undefined,
    tags: body['tags'] as string[] | undefined,
    reminder: minutesBefore
      ? { minutesBefore, method: 'push' as const }
      : undefined,
    // 提醒统一由 ScheduleHook 按 reminderMinutes 创建；显式 [] 表示不提醒，
    // undefined 保留默认 [15] 分钟行为
    reminderMinutes,
  });
  return { ok: true, event };
}

export type UpdateCalendarEventResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'invalid-status' | 'missing-summary';
      message: string;
    };

/** 更新日程（若携带 status 则必须是 EventStatus 枚举值；标题不得为空白） */
export async function updateCalendarEvent(
  id: string,
  updates: Record<string, unknown>,
  deps?: Partial<CalendarApiDeps>
): Promise<UpdateCalendarEventResult> {
  if (
    updates['status'] !== undefined &&
    !isValidEventStatus(updates['status'])
  ) {
    return invalidStatusResult(updates['status']);
  }
  let normalizedUpdates = updates;
  if (updates['summary'] !== undefined) {
    const summary =
      typeof updates['summary'] === 'string' ? updates['summary'].trim() : '';
    if (!summary) {
      return {
        ok: false,
        reason: 'missing-summary',
        message: '日程标题不能为空',
      };
    }
    normalizedUpdates = { ...updates, summary };
  }
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  await cal.update(id, normalizedUpdates as Partial<CalendarEvent>);
  return { ok: true };
}

/** 删除日程 */
export async function deleteCalendarEvent(
  id: string,
  deps?: Partial<CalendarApiDeps>
): Promise<void> {
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  await cal.delete(id);
}

/** 导出 .ics 文件（返回文件路径，响应读取/下发留 app） */
export async function exportCalendarIcs(
  id: string,
  deps?: Partial<CalendarApiDeps>
): Promise<string> {
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  return cal.export(id);
}

export type UpdateCalendarStatusResult =
  | { ok: true; event: CalendarEvent }
  | { ok: false; reason: 'missing-status' | 'invalid-status'; message: string };

/** 更新单个日程状态（校验 status 必填且属于 EventStatus） */
export async function updateCalendarEventStatus(
  id: string,
  body: Record<string, unknown>,
  deps?: Partial<CalendarApiDeps>
): Promise<UpdateCalendarStatusResult> {
  if (!body['status']) {
    return {
      ok: false,
      reason: 'missing-status',
      message: '缺少 status 参数',
    };
  }
  if (!isValidEventStatus(body['status'])) {
    return invalidStatusResult(body['status']);
  }
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  const event = await cal.updateStatus(id, body['status'] as EventStatus);
  return { ok: true, event };
}

export type BatchCalendarStatusResult =
  | { ok: true; updated: number; total: number }
  | {
      ok: false;
      reason: 'missing-params' | 'invalid-status';
      message: string;
    };

/** 批量更新日程状态 */
export async function batchUpdateCalendarStatus(
  body: Record<string, unknown>,
  deps?: Partial<CalendarApiDeps>
): Promise<BatchCalendarStatusResult> {
  const ids = body['ids'];
  if (!ids || !Array.isArray(ids) || !body['status']) {
    return {
      ok: false,
      reason: 'missing-params',
      message: '缺少 ids 数组或 status 参数',
    };
  }
  if (!isValidEventStatus(body['status'])) {
    return invalidStatusResult(body['status']);
  }
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  const count = await cal.batchUpdateStatus(
    ids as string[],
    body['status'] as EventStatus
  );
  return { ok: true, updated: count, total: ids.length };
}

/** 超时检测：把过期 pending 事件标记为 overdue，返回被标记的 id 列表 */
export async function checkCalendarOverdue(
  deps?: Partial<CalendarApiDeps>
): Promise<string[]> {
  const resolved = resolveDeps(deps);
  const cal = resolved.createCalendarTool();
  return cal.checkOverdue();
}

/** 聚合日历（手动日程 + Cron 定时任务 + AI 日程）；确保异常时也关闭连接 */
export async function getMergedCalendarEvents(
  range: { start: string; end: string; timezone?: string; q?: string },
  deps?: Partial<CalendarApiDeps>
): Promise<unknown> {
  const resolved = resolveDeps(deps);
  if (!resolved.createCronJobStore) {
    throw new Error(
      'CALENDAR_MERGER_MISSING_CRON_PORT: 缺少 CronJobStore 端口注入'
    );
  }
  const cal = resolved.createCalendarTool();
  let events: CalendarEvent[] = [];
  let calendarLoadError: {
    source: 'calendar';
    code: string;
    message: string;
  } | null = null;
  try {
    events = await cal.list();
  } catch (err) {
    logger.warn('手动日程加载失败，降级为部分聚合数据', {
      error: String(err),
    });
    calendarLoadError = {
      source: 'calendar',
      code: 'CALENDAR_LOAD_ERROR',
      message: '手动日程数据加载失败，请稍后重试',
    };
  }
  const store = resolved.createCronJobStore();
  const merger = resolved.createMerger!(store);
  try {
    await merger.init();
    const result = await merger.getMergedEvents(range, events);
    if (calendarLoadError && result && typeof result === 'object') {
      const errors = (result as { errors?: unknown }).errors;
      if (Array.isArray(errors)) errors.unshift(calendarLoadError);
    }
    return result;
  } finally {
    // G-2 修复：getMergedEvents 抛错时也必须关闭 SQLite 连接，防止连接泄漏
    await merger.close();
  }
}
