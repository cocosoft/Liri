/**
 * ScheduleHook — 日历事件生命周期 Hook
 * 订阅 CalendarEventBus 事件，管理 Cron 提醒和 AI 日程索引
 *
 * 生命周期：
 *   calendar:event:created → 创建 Cron 提醒 + 写入 ai_schedules
 *   calendar:event:updated  → 删除旧提醒 + 按新时间重建
 *   calendar:event:deleted  → 删除 Cron 任务 + 标记 ai_schedules
 *   calendar:cron:state_changed → 通过事件总线通知前端
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import type { EventSubscription } from '@openliri/kernel/events/EventBus';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import type { CronJobStorePort } from '../ports';
import {
  getCalendarEventBus,
  CalendarEvents,
  type CalendarEventCreatedPayload,
  type CalendarEventUpdatedPayload,
  type CalendarEventDeletedPayload,
  type CronStateChangedPayload,
} from './CalendarEventBus';
import { AIScheduleIndex } from './AIScheduleIndex';
import { EventStatus } from './types';

const logger = getLogger('calendar:scheduleHook');

/**
 * 通知中心写入端口（2026-11-06）
 *
 * **为什么抽端口**：`_pushCalendarNotice` 原直接取全局单例 `notificationPersistence()`
 * ⇒ 单测调用 `onCalendarCreated` 会把 fixture 写进真实通知中心（实测 441 条）。
 * 抽出端口后测试可注入 no-op/录制实现，生产默认仍用单例。
 */
export interface CalendarNoticeSink {
  create(input: {
    category: 'notice';
    priority: 'normal';
    title: string;
    content: string;
    source: 'calendar';
    source_ref: string;
    link_to?: { type: 'session' | 'page' | 'url'; id: string; label?: string };
    expires_at?: number;
  }): Promise<unknown>;
  resolveBySourceRef(sourceRef: string): Promise<unknown>;
}

/**
 * ScheduleHook
 * 管理日历事件与 Cron 提醒之间的生命周期同步
 */
export class ScheduleHook {
  private cronStore: CronJobStorePort;
  private aiIndex: AIScheduleIndex;
  /** N-5：保存订阅对象，destroy 时统一退订，避免热重载/重复 init 后监听器叠加 */
  private unsubscribes: EventSubscription[] = [];
  /** 通知写入端口（缺省 → 懒解析全局单例，生产行为不变） */
  private readonly noticeSink?: CalendarNoticeSink;

  constructor(
    cronStore: CronJobStorePort,
    aiIndex?: AIScheduleIndex,
    noticeSink?: CalendarNoticeSink
  ) {
    // T25-02 补（2026-10-25）：AI 索引按**当前身份**解析库路径 —— 此前钉死 `resolveDbPath()`
    // ⇒ 租户请求读写的是本地库。本地身份下两者等值（`tenantScopedDataRoot` 对本地原样返回）⇒ 桌面零变更。
    // Cron 存储由 app 经 `CronJobStorePort` 注入（包内不 import `@modules/tasks`）。
    this.cronStore = cronStore;
    this.aiIndex = aiIndex ?? new AIScheduleIndex(resolveTenantDbPath());
    this.noticeSink = noticeSink;
  }

  /** 取通知写入端口（未注入 ⇒ 懒加载全局单例，避免启动期静态耦合） */
  private async _notice(): Promise<CalendarNoticeSink> {
    if (this.noticeSink) return this.noticeSink;
    const { notificationPersistence } =
      await import('@openliri/service/runtime/NotificationPersistence');
    return notificationPersistence();
  }

  /**
   * 初始化：订阅所有日历事件
   */
  async init(): Promise<void> {
    await this.cronStore.init();
    await this.aiIndex.init();

    const bus = getCalendarEventBus();

    this.unsubscribes.push(
      bus.subscribe(
        CalendarEvents.EVENT_CREATED,
        (payload: CalendarEventCreatedPayload) => {
          // N-5：回调 fire-and-forget，显式 catch 防止异步异常静默丢失
          this.onCalendarCreated(payload).catch((err) => {
            logger.error('onCalendarCreated 未捕获异常', {
              error: String(err),
              eventId: payload.event.id,
            });
          });
        }
      )
    );

    this.unsubscribes.push(
      bus.subscribe(
        CalendarEvents.EVENT_UPDATED,
        (payload: CalendarEventUpdatedPayload) => {
          this.onCalendarUpdated(payload).catch((err) => {
            logger.error('onCalendarUpdated 未捕获异常', {
              error: String(err),
              eventId: payload.newEvent.id,
            });
          });
        }
      )
    );

    this.unsubscribes.push(
      bus.subscribe(
        CalendarEvents.EVENT_DELETED,
        (payload: CalendarEventDeletedPayload) => {
          this.onCalendarDeleted(payload).catch((err) => {
            logger.error('onCalendarDeleted 未捕获异常', {
              error: String(err),
              eventId: payload.id,
            });
          });
        }
      )
    );

    this.unsubscribes.push(
      bus.subscribe(
        CalendarEvents.CRON_STATE_CHANGED,
        (payload: CronStateChangedPayload) => {
          this.onCronStateChanged(payload).catch((err) => {
            logger.error('onCronStateChanged 未捕获异常', {
              error: String(err),
              jobId: payload.jobId,
            });
          });
        }
      )
    );

    logger.info('ScheduleHook 已初始化 — 4 个事件监听器已注册');
  }

  /**
   * 日历事件创建 → 创建 Cron 提醒 + 写入 AI 索引 + 推送通知中心
   */
  async onCalendarCreated(payload: CalendarEventCreatedPayload): Promise<void> {
    const { event, sessionId, toolCallId, snippet, reminderMinutes } = payload;

    try {
      // 写入 AI 日程索引（如果有 sessionId 说明是 AI 创建的）
      if (sessionId) {
        const entryId = `ais-${event.id}`;
        try {
          await this.aiIndex.insert({
            id: entryId,
            calendarEventId: event.id,
            sessionId,
            conversationSnippet: snippet ?? event.summary,
            createdByToolCallId: toolCallId,
          });
          logger.info('AI 日程索引已写入', { eventId: event.id, sessionId });
        } catch (idxErr) {
          logger.warn('AI 日程索引写入失败', { error: String(idxErr) });
        }
      }

      // 创建 Cron 提醒任务
      const minutes = reminderMinutes ?? [15];
      const reminderCronJobIds: string[] = [];
      const skipReminders = this.isTerminalStatus(event.status);
      if (skipReminders) {
        logger.info('日程已完成/取消，跳过提醒创建', {
          eventId: event.id,
          status: event.status,
        });
      } else {
        // 提醒时间已过 ⇒ 不再建任务。补建/改期到过去时会命中：
        // `completed` 的一次性作业不会被调度器回收，且 API 把它映射为 idle，
        // 残留会永久出现在「定时任务」列表里（2026-11-03 实测 5 条）。
        const nowMs = Date.now();

        for (const minsBefore of minutes) {
          const reminderTime = new Date(
            new Date(event.start).getTime() - minsBefore * 60 * 1000
          );

          if (reminderTime.getTime() <= nowMs) {
            logger.info('跳过已过期的日程提醒', {
              eventId: event.id,
              minsBefore,
              reminderTime: reminderTime.toISOString(),
            });
            continue;
          }

          const jobId = `cal-reminder-${event.id}-${minsBefore}m`;

          try {
            await this.cronStore.upsertJob({
              id: jobId,
              name: `提醒: ${event.summary}`,
              prompt: `日程"${event.summary}"将在 ${minsBefore} 分钟后开始`,
              skills: [],
              schedule: {
                kind: 'once',
                display: `${minsBefore}分钟前提醒`,
                runAt: reminderTime.toISOString(),
              },
              repeat: { times: 1, completed: 0 },
              enabled: true,
              state: 'scheduled',
              createdAt: new Date().toISOString(),
              nextRunAt: reminderTime.toISOString(),
              deliver: 'local',
              silent: false,
            });
            reminderCronJobIds.push(jobId);
          } catch (cronErr) {
            logger.warn('Cron 提醒创建失败', {
              eventId: event.id,
              minsBefore,
              error: String(cronErr),
            });

            if (sessionId) {
              const entryId = `ais-${event.id}`;
              await this.aiIndex.setHookError(
                entryId,
                `提醒(${minsBefore}分钟前)创建失败: ${String(cronErr)}`
              );
            }
          }
        }
      }

      logger.info('日程提醒已创建', {
        eventId: event.id,
        reminderCount: reminderCronJobIds.length,
        totalRequested: skipReminders ? 0 : minutes.length,
      });

      if (!skipReminders) {
        // 桥接写入通知中心（fire-and-forget，失败不影响主流程）
        void this._pushCalendarNotice(event);
      }
    } catch (err) {
      logger.error('onCalendarCreated 处理失败', {
        error: String(err),
        eventId: event.id,
      });
    }
  }

  /**
   * 日历事件更新 → 删除旧提醒 + 按新时间重建
   */
  async onCalendarUpdated(payload: CalendarEventUpdatedPayload): Promise<void> {
    const { prevEvent, newEvent } = payload;

    try {
      const timeChanged =
        prevEvent.start !== newEvent.start || prevEvent.end !== newEvent.end;
      const summaryChanged = prevEvent.summary !== newEvent.summary;
      const reminderChanged = !this.sameReminderMinutes(
        prevEvent.reminderMinutes,
        newEvent.reminderMinutes
      );
      const descriptionChanged = prevEvent.description !== newEvent.description;
      const locationChanged = prevEvent.location !== newEvent.location;
      const statusChanged = prevEvent.status !== newEvent.status;
      const newTerminal = this.isTerminalStatus(newEvent.status);
      const prevTerminal = this.isTerminalStatus(prevEvent.status);
      const contentChanged =
        timeChanged ||
        summaryChanged ||
        reminderChanged ||
        descriptionChanged ||
        locationChanged;

      // 已完成/已取消：删除提醒且不重建（即使时间/标题同时变化）
      if (newTerminal) {
        if (statusChanged || contentChanged) {
          await this.deleteRemindersForEvent(prevEvent.id);
          // 终态不再需要通知中心未读提醒
          await this._dismissCalendarNotice(prevEvent.id);
          if (statusChanged) {
            logger.info('日程进入完成/取消状态，已移除提醒', {
              eventId: newEvent.id,
              status: newEvent.status,
            });
          }
        }
        return;
      }

      // 时间/标题/描述/地点/提醒分钟数变化，或从终态恢复活跃，重建提醒与通知
      const reactivated = statusChanged && prevTerminal;
      if (contentChanged || reactivated) {
        // 删除旧提醒并消除旧通知（新通知由 onCalendarCreated 统一创建，避免重复）
        await this.deleteRemindersForEvent(prevEvent.id);
        await this._dismissCalendarNotice(prevEvent.id);

        // 按新事件发布创建事件（让 onCalendarCreated 处理），透传提醒分钟数
        getCalendarEventBus().publish(CalendarEvents.EVENT_CREATED, {
          event: newEvent,
          reminderMinutes: newEvent.reminderMinutes,
        } as CalendarEventCreatedPayload);

        logger.info('日程变更，已重建提醒', {
          eventId: newEvent.id,
          oldStart: prevEvent.start,
          newStart: newEvent.start,
          timeChanged,
          summaryChanged,
          reminderChanged,
          descriptionChanged,
          locationChanged,
          reactivated,
        });
      }
    } catch (err) {
      logger.error('onCalendarUpdated 处理失败', {
        error: String(err),
        eventId: newEvent.id,
      });
    }
  }

  /** 终态（完成/取消）不应再触发提醒 */
  private isTerminalStatus(status?: EventStatus): boolean {
    return status === EventStatus.COMPLETED || status === EventStatus.CANCELLED;
  }

  /** 比较两个提醒分钟数数组是否等价（undefined 与 undefined 视为相同） */
  private sameReminderMinutes(
    prev: number[] | undefined,
    next: number[] | undefined
  ): boolean {
    if (!prev && !next) return true;
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((value, index) => value === next[index]);
  }

  /**
   * 日历事件删除 → 删除关联 Cron 任务 + 标记 AI 索引 + 消除通知
   */
  async onCalendarDeleted(payload: CalendarEventDeletedPayload): Promise<void> {
    const { id } = payload;

    try {
      // 删除所有关联的 Cron 提醒任务
      await this.deleteRemindersForEvent(id);

      // 标记 AI 索引为已删除
      await this.aiIndex.markDeleted(id);

      // 消除通知中心对应通知
      void this._dismissCalendarNotice(id);

      logger.info('日程已删除，关联提醒和索引已清理', { eventId: id });
    } catch (err) {
      logger.error('onCalendarDeleted 处理失败', {
        error: String(err),
        eventId: id,
      });
    }
  }

  /**
   * Cron 状态变更 → 通过事件总线通知（前端轮询拉取）
   */
  async onCronStateChanged(payload: CronStateChangedPayload): Promise<void> {
    logger.info('Cron 状态变更', {
      jobId: payload.jobId,
      newState: payload.newState,
    });
    // 事件总线自动通知订阅者，无需额外处理
  }

  /**
   * 删除指定日历事件的所有提醒 Cron 任务
   */
  private async deleteRemindersForEvent(eventId: string): Promise<void> {
    try {
      const allJobs = await this.cronStore.loadJobs({});
      // 带分隔符前缀匹配，避免 ev-1 误匹配 ev-10 等前缀相同的其它事件提醒
      const reminderPrefix = `cal-reminder-${eventId}-`;
      const reminderJobs = allJobs.filter((j) =>
        j.id.startsWith(reminderPrefix)
      );

      for (const job of reminderJobs) {
        await this.cronStore.deleteJob(job.id);
      }

      if (reminderJobs.length > 0) {
        logger.info('已删除提醒任务', { eventId, count: reminderJobs.length });
      }
    } catch (err) {
      logger.warn('删除提醒任务失败', { eventId, error: String(err) });
    }
  }

  /**
   * 销毁：退订事件 + 关闭数据库连接
   * N-5：与 CalendarMerger.close 对齐——cronStore 与 aiIndex 都要关，且退订全部监听器
   */
  async destroy(): Promise<void> {
    for (const sub of this.unsubscribes) {
      try {
        sub.unsubscribe();
      } catch {
        /* 忽略单次退订失败 */
      }
    }
    this.unsubscribes = [];

    await this.cronStore.close();
    await this.aiIndex.close();
    logger.info('ScheduleHook 已销毁（监听器已退订，数据库已关闭）');
  }

  /**
   * 向通知中心推送日程提醒（category='notice'）
   * 日程开始时自动过期，点击可跳回日历
   */
  private async _pushCalendarNotice(event: {
    id: string;
    summary: string;
    start: string;
    end: string;
    description?: string;
  }): Promise<void> {
    try {
      const notice = await this._notice();
      const startDate = new Date(event.start);
      const startTs = Math.floor(startDate.getTime() / 1000);
      // 通知跳转日期须与日历页一致（本地日期），不能用 UTC ISO slice
      const dateParam = Number.isNaN(startDate.getTime())
        ? event.start.slice(0, 10)
        : `${startDate.getFullYear()}-${String(
            startDate.getMonth() + 1
          ).padStart(2, '0')}-${String(startDate.getDate()).padStart(2, '0')}`;
      await notice.create({
        category: 'notice',
        priority: 'normal',
        title: `日程: ${event.summary}`,
        content: event.description || `${event.start} 开始`,
        source: 'calendar',
        source_ref: event.id,
        link_to: {
          type: 'page',
          id: `/office/calendar?date=${dateParam}`,
          label: '查看日历',
        },
        expires_at: startTs,
      });
    } catch {
      /* 通知写入失败不影响日历主流程 */
    }
  }

  /**
   * 消除通知中心中对应日程的通知
   */
  private async _dismissCalendarNotice(eventId: string): Promise<void> {
    try {
      const notice = await this._notice();
      await notice.resolveBySourceRef(eventId);
    } catch {
      /* 通知消除失败不影响日历主流程 */
    }
  }
}
