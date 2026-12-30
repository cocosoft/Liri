/**
 * CalendarMerger — 日历数据聚合控制器
 * 聚合三种数据源：手动日程、Cron 定时任务、AI 提取日程
 *
 * 功能：
 * - Cron 实例展开（根据 cron 表达式计算时间范围内的所有执行日期）
 * - 时区转换（UTC 存储 → 用户时区展示）
 * - 降级策略（单源失败返回部分数据 + errors[]，不阻塞全景）
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import { computeNextCronRunMs } from '@openliri/infra/utils/cron';
import type { CronJobStorePort } from '../ports';
import { AIScheduleIndex, type AIScheduleEvent } from './AIScheduleIndex';
import { EventStatus } from './types';
import type { CalendarEvent } from './types';
import { expandRecurringEvents } from './RecurrenceExpander';

const logger = getLogger('calendar:merger');

const MAX_OCCURRENCES = 200;

/** Cron 日历事件（前端展示用） */
export interface CronCalendarEvent {
  jobId: string;
  calendarEventId?: string;
  taskDetailUrl?: string;
  name: string;
  schedule: string;
  cronExpression: string;
  occurrences: Array<{
    date: string;
    time: string;
  }>;
  state: string;
  canRunNow: boolean;
  truncated: boolean;
}

/** 合并响应 */
export interface MergedCalendarResponse {
  data: {
    calendarEvents: CalendarEvent[];
    cronEvents: CronCalendarEvent[];
    aiSchedules: AIScheduleEvent[];
  };
  errors: Array<{
    source: 'calendar' | 'cron' | 'ai';
    code: string;
    message: string;
  }>;
  timestamp: string;
}

/** 合并查询参数 */
export interface MergedCalendarParams {
  start: string;
  end: string;
  timezone?: string;
  /** #686：关键字过滤（标题/描述/地点/Cron 名称等，不区分大小写） */
  q?: string;
}

function matchesQuery(
  fields: Array<string | undefined | null>,
  query: string
): boolean {
  if (!query) return true;
  return fields.some(
    (field) => typeof field === 'string' && field.toLowerCase().includes(query)
  );
}

/**
 * CalendarMerger
 * 聚合三种数据源，提供 getMergedEvents API
 */
export class CalendarMerger {
  private cronStore: CronJobStorePort;
  private aiIndex: AIScheduleIndex;

  constructor(cronStore: CronJobStorePort, aiIndex?: AIScheduleIndex) {
    // T25-02 补（2026-10-25）：AI 索引按**当前身份**解析库路径（本地身份下与 `resolveDbPath()` 等值）。
    // Cron 存储由 app 经 `CronJobStorePort` 注入（包内不 import `@modules/tasks`）。
    this.cronStore = cronStore;
    this.aiIndex = aiIndex ?? new AIScheduleIndex(resolveTenantDbPath());
  }

  /**
   * 初始化数据源连接
   */
  async init(): Promise<void> {
    await this.cronStore.init();
    await this.aiIndex.init();
    logger.info('CalendarMerger 已初始化');
  }

  /**
   * 获取合并的日历数据
   * @param params 查询参数（start/end 日期范围，timezone 用户时区）
   * @param calendarEvents 手动日程列表（由 handler 层提供）
   */
  async getMergedEvents(
    params: MergedCalendarParams,
    calendarEvents: CalendarEvent[]
  ): Promise<MergedCalendarResponse> {
    const errors: MergedCalendarResponse['errors'] = [];
    const timezone =
      params.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

    const rangeStartMs = this.parseRangeBoundaryMs(params.start, timezone);
    const rangeEndMs = this.parseRangeBoundaryMs(params.end, timezone);
    const query = (params.q ?? '').trim().toLowerCase();

    // 手动日程：按查询范围展开重复事件后过滤
    const expandedCalendarEvents = expandRecurringEvents(
      calendarEvents,
      rangeStartMs,
      rangeEndMs
    );
    const filteredCalendarEvents = this.filterCalendarByRange(
      expandedCalendarEvents,
      rangeStartMs,
      rangeEndMs,
      query
    );

    // 超时检测（内存中标记，不写回 .ics）
    this.applyOverdueInMemory(filteredCalendarEvents);

    // Cron 任务：加载 + 实例展开
    let cronEvents: CronCalendarEvent[] = [];
    try {
      const cronJobs = await this.cronStore.loadJobs({ enabled: true });
      cronEvents = this.expandCronJobs(
        cronJobs,
        rangeStartMs,
        rangeEndMs,
        timezone,
        query
      );
    } catch (err) {
      logger.warn('Cron 数据加载失败', { error: String(err) });
      errors.push({
        source: 'cron',
        code: 'CRON_LOAD_ERROR',
        message: '定时任务数据加载失败，请稍后重试',
      });
    }

    // AI 日程索引
    let aiSchedules: AIScheduleEvent[] = [];
    try {
      const entries = await this.aiIndex.listActive();
      aiSchedules = this.buildAIScheduleEvents(
        entries,
        calendarEvents,
        rangeStartMs,
        rangeEndMs,
        timezone,
        query
      );
    } catch (err) {
      logger.warn('AI 日程索引加载失败', { error: String(err) });
      errors.push({
        source: 'ai',
        code: 'AI_INDEX_ERROR',
        message: 'AI 日程数据加载失败，请稍后重试',
      });
    }

    return {
      data: {
        calendarEvents: filteredCalendarEvents,
        cronEvents,
        aiSchedules,
      },
      errors,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * 解析查询范围边界为 UTC 毫秒：
   * - `YYYY-MM-DD`（前端本地日期）按请求时区本地 00:00 换算；
   * - 完整 ISO 时间直接按绝对时间解析。
   */
  private parseRangeBoundaryMs(value: string, timeZone: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return new Date(value).getTime();
    }
    const [year, month, day] = value.split('-').map(Number);
    const utcGuess = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    try {
      const offsetAt = (ms: number): number => {
        const parts = this.zonedParts(new Date(ms), timeZone, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        });
        const asUtc = Date.UTC(
          Number(parts.year),
          Number(parts.month) - 1,
          Number(parts.day),
          Number(parts.hour),
          Number(parts.minute),
          Number(parts.second)
        );
        return ms - asUtc;
      };
      // 以 UTC 午夜为初值求用户时区偏移，再二次校正处理 DST 边界
      const candidate = utcGuess + offsetAt(utcGuess);
      return utcGuess + offsetAt(candidate);
    } catch {
      // 非法时区回退 UTC 解析（避免聚合接口 500）
      return utcGuess;
    }
  }

  /**
   * 按日期范围过滤手动日程
   */
  private filterCalendarByRange(
    events: CalendarEvent[],
    startMs: number,
    endMs: number,
    query = ''
  ): CalendarEvent[] {
    return events.filter((ev) => {
      const evStart = new Date(ev.start).getTime();
      const rawEnd = new Date(ev.end).getTime();
      const evEnd =
        rawEnd > evStart
          ? rawEnd
          : ev.allDay
            ? evStart + 24 * 60 * 60 * 1000
            : evStart;
      // 事件与范围有交集
      if (!(evStart < endMs && evEnd > startMs)) return false;
      return matchesQuery(
        [
          ev.summary,
          ev.description,
          ev.location,
          ev.tags?.join(' '),
          ev.attendees?.join(' '),
        ],
        query
      );
    });
  }

  /**
   * 内存中的超时检测：pending 且 end 已过 → 标记为 overdue
   * 只在内存中标记，不写回 .ics 文件
   */
  private applyOverdueInMemory(events: CalendarEvent[]): void {
    const now = new Date().toISOString();
    for (const ev of events) {
      if (ev.status === EventStatus.PENDING && ev.end < now) {
        ev.status = EventStatus.OVERDUE;
      }
    }
  }

  /**
   * Cron 实例展开：根据 cron 表达式计算时间范围内的所有执行日期
   */
  private expandCronJobs(
    jobs: any[],
    rangeStartMs: number,
    rangeEndMs: number,
    timezone: string,
    query = ''
  ): CronCalendarEvent[] {
    const startMs = rangeStartMs;
    const endMs = rangeEndMs;
    const results: CronCalendarEvent[] = [];

    for (const job of jobs) {
      const expr = job.schedule?.expr;
      if (!expr) continue;
      if (
        !matchesQuery(
          [
            job.name,
            job.description,
            job.schedule?.display,
            expr,
            job.remote,
            job.taskName,
          ],
          query
        )
      ) {
        continue;
      }

      const occurrences: Array<{ date: string; time: string }> = [];
      // computeNextCronRunMs 返回严格晚于 nowMs 的下一次触发；游标前移 1ms 以包含
      // 恰好落在查询范围起点（如月/周视图 00:00）的实例，区间仍保持 [start, end)
      let cursorMs = startMs - 1;
      let truncated = false;
      const tz = job.schedule?.tz ?? timezone;

      // 迭代计算所有执行时间
      for (let i = 0; i < MAX_OCCURRENCES + 1; i++) {
        const nextMs = computeNextCronRunMs(expr, cursorMs, tz);
        if (nextMs === undefined || nextMs >= endMs) break;

        if (i >= MAX_OCCURRENCES) {
          truncated = true;
          break;
        }

        const nextDate = new Date(nextMs);
        occurrences.push({
          date: this.formatDate(nextDate, timezone),
          time: this.formatTime(nextDate, timezone),
        });

        cursorMs = nextMs + 1; // 前进 1ms 避免重复
      }

      if (occurrences.length > 0) {
        results.push({
          jobId: job.id,
          calendarEventId: undefined, // Cron 任务可能关联日历事件，后续补充
          taskDetailUrl: `/cron?jobId=${job.id}`,
          name: job.name,
          schedule: job.schedule?.display ?? expr,
          cronExpression: expr,
          occurrences,
          state: job.state,
          canRunNow: job.state === 'scheduled' || job.state === 'paused',
          truncated,
        });
      }
    }

    return results;
  }

  /**
   * 构建 AI 日程事件列表
   */
  private buildAIScheduleEvents(
    entries: any[],
    calendarEvents: CalendarEvent[],
    startMs: number,
    endMs: number,
    timezone: string,
    query = ''
  ): AIScheduleEvent[] {
    const eventMap = new Map(calendarEvents.map((e) => [e.id, e]));
    const results: AIScheduleEvent[] = [];

    for (const entry of entries) {
      const event = eventMap.get(entry.calendarEventId);
      if (!event) continue;

      const evStart = new Date(event.start).getTime();
      if (evStart < startMs || evStart >= endMs) continue;
      if (
        !matchesQuery(
          [
            event.summary,
            event.description,
            event.location,
            entry.conversationSnippet,
          ],
          query
        )
      ) {
        continue;
      }

      results.push({
        id: entry.id,
        calendarEventId: entry.calendarEventId,
        date: this.formatDate(new Date(event.start), timezone),
        time: this.formatTime(new Date(event.start), timezone),
        summary: event.summary,
        sessionId: entry.sessionId,
        conversationSnippet: entry.conversationSnippet,
        source: 'ai',
      });
    }

    return results;
  }

  /** 按指定时区取日期时间片段（避免依赖服务器本地时区） */
  private zonedParts(
    d: Date,
    timeZone: string,
    options: Intl.DateTimeFormatOptions
  ): Record<string, string> {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      ...options,
    });
    const parts: Record<string, string> = {};
    for (const part of formatter.formatToParts(d)) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    return parts;
  }

  /** 格式化日期为 YYYY-MM-DD（按指定时区） */
  private formatDate(d: Date, timeZone: string): string {
    const parts = this.zonedParts(d, timeZone, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  /** 格式化时间为 HH:mm（按指定时区） */
  private formatTime(d: Date, timeZone: string): string {
    const parts = this.zonedParts(d, timeZone, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    return `${parts.hour}:${parts.minute}`;
  }

  /**
   * 关闭数据库连接
   * G-2 修复：同时关闭 cronStore 与 aiIndex 两个连接，防止每次请求泄漏
   */
  async close(): Promise<void> {
    await this.aiIndex.close();
    // cronStore 独立打开连接，必须显式关闭
    try {
      await this.cronStore.close();
    } catch (err) {
      logger.warn('cronStore 关闭失败', { error: String(err) });
    }
  }
}
