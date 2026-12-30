/**
 * 日历工具 — CalendarTool
 * 日程管理 + .ics 存储 + Chronos reminder
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolvePyappHome, isPathWithin } from '@openliri/infra/environment';
// C1（2026-10-09）：event id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { getLogger } from '@openliri/infra/monitoring';
import { ICalParser } from './ICalParser';
import { getCalendarEventBus, CalendarEvents } from './CalendarEventBus';
import { CalendarError } from './CalendarError';
import { assertValidEventTimes } from './timeRange';

import { EventStatus } from './types';
import type { CalendarEvent, CalendarAddArgs } from './types';

const logger = getLogger('calendar:tool');

/** 日历存储目录 */
function getCalendarDir(): string {
  return path.join(resolvePyappHome(), 'office', 'calendars');
}

/** BUG-3 事件 ID 白名单：仅允许字母数字中划线，防止路径遍历 */
const EVENT_ID_WHITELIST = /^[A-Za-z0-9_-]+$/;

/**
 * CalendarTool
 * 日程管理核心工具，注册到 ToolManager
 */
export class CalendarTool {
  private parser: ICalParser;

  constructor() {
    this.parser = new ICalParser();
    this.ensureStorageDir();
  }

  /**
   * BUG-3 解析事件文件路径：白名单校验 + 边界校验，禁止越界读写
   */
  private resolveEventPath(id: string): string {
    if (!EVENT_ID_WHITELIST.test(id)) {
      throw new CalendarError('INVALID_ID', `非法的事件 ID: ${id}`);
    }
    const base = path.resolve(getCalendarDir());
    const filePath = path.resolve(path.join(base, `${id}.ics`));
    if (!isPathWithin(base, filePath)) {
      throw new CalendarError('INVALID_ID', `事件路径越界: ${id}`);
    }
    return filePath;
  }

  /**
   * 查看日程列表
   */
  async list(): Promise<CalendarEvent[]> {
    const files = fs
      .readdirSync(getCalendarDir())
      .filter((f) => f.endsWith('.ics'));
    const events: CalendarEvent[] = [];
    for (const file of files) {
      const content = fs.readFileSync(
        path.join(getCalendarDir(), file),
        'utf-8'
      );
      events.push(...this.parser.parse(content));
    }
    return events;
  }

  /**
   * 添加日程事件
   */
  async add(args: CalendarAddArgs): Promise<CalendarEvent> {
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      throw new CalendarError('INVALID_SUMMARY', '日程标题不能为空');
    }
    // G-1 唯一 ID：时间戳 + 随机后缀，避免同毫秒并发覆盖
    const id = `event-${Date.now()}-${randomIdSuffix(6)}`;
    // D-5 end 为空时回退到 start（避免生成空 DTEND 行写坏数据）
    const end = args.end || args.start;
    assertValidEventTimes(args.start, end);
    // 兼容只传 reminder 的调用方：派生 reminderMinutes，供 .ics 持久化与 ScheduleHook 调度
    const reminderMinutes =
      args.reminderMinutes ??
      (args.reminder ? [args.reminder.minutesBefore] : undefined);
    const event: CalendarEvent = {
      id,
      summary,
      start: args.start,
      end,
      description: args.description,
      location: args.location,
      ...(args.allDay ? { allDay: true } : {}),
      ...(args.recurrence
        ? { recurrence: args.recurrence.replace(/^RRULE:/i, '').trim() }
        : {}),
      ...(args.exdates && args.exdates.length > 0
        ? { exdates: args.exdates }
        : {}),
      status: args.status ?? EventStatus.PENDING,
      statusUpdatedAt: new Date().toISOString(),
      priority: args.priority,
      tags: args.tags,
      reminderMinutes,
    };

    // 写入 .ics 文件
    const icsContent = this.parser.export([event]);
    const filePath = this.resolveEventPath(event.id);
    fs.writeFileSync(filePath, icsContent, 'utf-8');

    // 提醒统一由 ScheduleHook 按事件总线 payload 的 reminderMinutes 创建（无独立调度器）

    // 发布事件到 CalendarEventBus
    try {
      const bus = getCalendarEventBus();
      bus.publish(CalendarEvents.EVENT_CREATED, {
        event: {
          id: event.id,
          summary: event.summary,
          start: event.start,
          end: event.end,
          description: event.description,
          location: event.location,
          status: event.status,
        },
        sessionId: args.sessionId,
        toolCallId: args.toolCallId,
        snippet: args.snippet,
        reminderMinutes,
      });
    } catch (err) {
      logger.warn('事件发布失败（非阻塞）', { error: String(err) });
    }

    logger.info('日程已添加', { id: event.id, summary: event.summary });
    return event;
  }

  /**
   * 修改日程
   */
  async update(id: string, updates: Partial<CalendarEvent>): Promise<void> {
    const filePath = this.resolveEventPath(id);
    if (!fs.existsSync(filePath)) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在`);
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const events = this.parser.parse(content);

    // 找到匹配的事件并合并更新
    const idx = events.findIndex((e) => e.id === id || (e as any).uid === id);
    if (idx === -1) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在于 .ics 文件中`);
    }

    const previousEvent = events[idx];
    const summary =
      updates.summary !== undefined
        ? typeof updates.summary === 'string'
          ? updates.summary.trim()
          : ''
        : previousEvent.summary;
    if (!summary) {
      throw new CalendarError('INVALID_SUMMARY', '日程标题不能为空');
    }
    const merged: CalendarEvent = {
      ...previousEvent,
      ...updates,
      id: previousEvent.id,
      summary,
    };
    if (merged.allDay !== undefined) merged.allDay = Boolean(merged.allDay);
    if (merged.recurrence !== undefined) {
      const normalized = String(merged.recurrence)
        .replace(/^RRULE:/i, '')
        .trim();
      if (normalized) merged.recurrence = normalized;
      else delete merged.recurrence;
    }
    if (updates.status !== undefined) {
      const now = new Date().toISOString();
      merged.statusUpdatedAt = now;
      if (updates.status === EventStatus.COMPLETED) {
        if (
          previousEvent.status !== EventStatus.COMPLETED ||
          !merged.completedAt
        ) {
          merged.completedAt = now;
        }
      } else {
        delete merged.completedAt;
      }
    }
    assertValidEventTimes(merged.start, merged.end);
    events[idx] = merged;

    // 重新导出并写入
    const icsContent = this.parser.export(events);
    fs.writeFileSync(filePath, icsContent, 'utf-8');

    // 发布更新事件（携带提醒分钟数/描述/地点，供 ScheduleHook 重建提醒与刷新标题）
    try {
      getCalendarEventBus().publish(CalendarEvents.EVENT_UPDATED, {
        prevEvent: this.toUpdatedEventPayload(previousEvent),
        newEvent: this.toUpdatedEventPayload(events[idx]),
      });
    } catch (err) {
      logger.warn('更新事件发布失败（非阻塞）', { error: String(err) });
    }

    logger.info('日程已更新', { id });
  }

  /**
   * 搜索日程
   */
  async search(query: string): Promise<CalendarEvent[]> {
    const events = await this.list();
    const q = query.toLowerCase();
    return events.filter(
      (e) =>
        e.summary.toLowerCase().includes(q) ||
        (e.description || '').toLowerCase().includes(q) ||
        (e.location || '').toLowerCase().includes(q)
    );
  }

  /**
   * 删除日程
   */
  async delete(id: string): Promise<void> {
    const filePath = this.resolveEventPath(id);
    if (!fs.existsSync(filePath)) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在`);
    }
    // 删除前读取事件信息用于发布事件
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const oldEvent = this.parseEventFromContent(content, id);
      if (oldEvent) {
        getCalendarEventBus().publish(CalendarEvents.EVENT_DELETED, {
          id: oldEvent.id,
          summary: oldEvent.summary,
        });
      }
    } catch {
      /* 读取失败不影响删除 */
    }

    fs.unlinkSync(filePath);
    logger.info('日程已删除', { id });
  }

  /**
   * 更新事件状态
   * @param id 事件 ID
   * @param status 新状态
   */
  async updateStatus(id: string, status: EventStatus): Promise<CalendarEvent> {
    // 运行时枚举守卫：绕过 API 层直接调用非法状态时 fail-closed，避免写坏 .ics
    if (!(Object.values(EventStatus) as string[]).includes(status)) {
      throw new CalendarError(
        'INVALID_STATUS',
        `无效的状态值：${String(status)}`
      );
    }
    const filePath = this.resolveEventPath(id);
    if (!fs.existsSync(filePath)) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在`);
    }

    // 读取该文件中的所有事件（与 update() 保持一致）
    const content = fs.readFileSync(filePath, 'utf-8');
    const events = this.parser.parse(content);
    const idx = events.findIndex((e) => e.id === id || (e as any).uid === id);
    if (idx === -1) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在于 .ics 文件中`);
    }

    const previousEvent = events[idx];
    const now = new Date().toISOString();
    const nextEvent: CalendarEvent = {
      ...previousEvent,
      status,
      statusUpdatedAt: now,
    };
    if (status === EventStatus.COMPLETED) {
      // 已完成且已有完成时间时保留原时间（重复完成/批量完成不得篡改完成时间戳）
      nextEvent.completedAt =
        previousEvent.status === EventStatus.COMPLETED &&
        previousEvent.completedAt
          ? previousEvent.completedAt
          : now;
    } else {
      delete nextEvent.completedAt;
    }
    events[idx] = nextEvent;

    // 写回该文件中的所有事件
    const icsContent = this.parser.export(events);
    fs.writeFileSync(filePath, icsContent, 'utf-8');

    // 发布状态更新事件（供 ScheduleHook 在完成/取消时移除提醒、恢复活跃时重建）
    try {
      getCalendarEventBus().publish(CalendarEvents.EVENT_UPDATED, {
        prevEvent: this.toUpdatedEventPayload(previousEvent),
        newEvent: this.toUpdatedEventPayload(nextEvent),
      });
    } catch (err) {
      logger.warn('状态更新事件发布失败（非阻塞）', { error: String(err) });
    }

    logger.info('日程状态已更新', { id, status });
    return nextEvent;
  }

  /**
   * 批量更新事件状态
   * @param ids 事件 ID 列表
   * @param status 新状态
   */
  async batchUpdateStatus(ids: string[], status: EventStatus): Promise<number> {
    let count = 0;
    for (const id of ids) {
      try {
        await this.updateStatus(id, status);
        count++;
      } catch (err) {
        logger.warn('批量更新状态跳过', { id, error: String(err) });
      }
    }
    logger.info('批量状态更新完成', {
      total: ids.length,
      updated: count,
      status,
    });
    return count;
  }

  /**
   * 超时检测：扫描所有 pending 事件，结束时间已过的自动标记为 overdue
   * @returns 被标记为超时的事件 ID 列表
   */
  async checkOverdue(): Promise<string[]> {
    const events = await this.list();
    const now = new Date().toISOString();
    const overdueIds: string[] = [];

    for (const ev of events) {
      if (ev.status === EventStatus.PENDING && ev.end < now) {
        await this.updateStatus(ev.id, EventStatus.OVERDUE);
        overdueIds.push(ev.id);
      }
    }

    if (overdueIds.length > 0) {
      logger.info('超时检测完成', { overdueCount: overdueIds.length });
    }
    return overdueIds;
  }

  /**
   * 按状态查询事件
   */
  async listByStatus(status: EventStatus): Promise<CalendarEvent[]> {
    const events = await this.list();
    return events.filter((e) => e.status === status);
  }

  /**
   * 导出 .ics 文件
   */
  async export(id: string): Promise<string> {
    const filePath = this.resolveEventPath(id);
    if (!fs.existsSync(filePath)) {
      throw new CalendarError('NOT_FOUND', `日程 ${id} 不存在`);
    }
    return filePath;
  }

  /**
   * 事件更新总线载荷（只投影 ScheduleHook 需要的字段）
   */
  private toUpdatedEventPayload(event: CalendarEvent) {
    return {
      id: event.id,
      summary: event.summary,
      start: event.start,
      end: event.end,
      description: event.description,
      location: event.location,
      status: event.status,
      reminderMinutes: event.reminderMinutes,
    };
  }

  /**
   * 确保存储目录存在
   */
  private ensureStorageDir(): void {
    const dir = getCalendarDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * 从 .ics 内容中解析指定 ID 的事件（用于更新/删除事件发布）
   */
  private parseEventFromContent(
    content: string,
    id: string
  ): CalendarEvent | null {
    const events = this.parser.parse(content);
    return events.find((e) => e.id === id || (e as any).uid === id) ?? null;
  }
}
