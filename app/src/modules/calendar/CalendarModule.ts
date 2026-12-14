/**
 * calendar 模块主类
 * 负责日历模块生命周期、CalendarTool 集成与 ToolManager 注册
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { feature } from '@openliri/kernel';
import {
  CALENDAR_TOOL_GOVERNANCE,
  globalToolManager,
  registerRuntimeToolMeta,
} from '@modules/tools';

import { CalendarModuleStatus as Status } from '@openliri/office/calendar/types';
import type { CalendarModuleStatus } from '@openliri/office/calendar/types';
import {
  createCalendarAddTool,
  createCalendarListTool,
  createCalendarUpdateTool,
  createCalendarDeleteTool,
} from '@openliri/office/calendar/tools/CalendarToolWrap';
import { ScheduleHook } from '@openliri/office/calendar/ScheduleHook';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import { CronJobStore } from '@modules/tasks';

const logger = getLogger('calendar:lifecycle');

/** CalendarModule 单例 */
let calendarModuleInstance: CalendarModule | null = null;

export class CalendarModule {
  private status: CalendarModuleStatus = Status.UNINITIALIZED;
  private scheduleHook: ScheduleHook | null = null;
  /** 运行期元数据登记的撤销函数（与工具注册同生命周期） */
  private metaDisposers: Array<() => void> = [];

  /**
   * 获取模块单例
   */
  static getInstance(): CalendarModule {
    if (!calendarModuleInstance) {
      calendarModuleInstance = new CalendarModule();
    }
    return calendarModuleInstance;
  }

  async onLoad(): Promise<void> {
    logger.info('CalendarModule 加载中...');
  }

  async onReady(): Promise<void> {
    // A4-0：幂等守卫（框架驱动 + 手动/兜底调用不重复注册工具）
    if (this.status !== Status.UNINITIALIZED) {
      return;
    }
    if (!feature('CALENDAR_MODULE')) {
      logger.info('CALENDAR_MODULE feature flag 已关闭，跳过 calendar 模块');
      return;
    }

    try {
      // 验证 CalendarTool 可用性（预加载确保 .ics 存储目录就绪）
      const { CalendarTool } =
        await import('@openliri/office/calendar/CalendarTool');
      new CalendarTool(); // 触发 ensureStorageDir()

      // 注册日历工具到全局 ToolManager
      globalToolManager.registerTool(createCalendarAddTool());
      globalToolManager.registerTool(createCalendarListTool());
      globalToolManager.registerTool(createCalendarUpdateTool());
      globalToolManager.registerTool(createCalendarDeleteTool());

      // 2026-12-13：声明与审批同源 —— 治理表登记进运行期元数据，
      // 经 `runtimeToolRiskBridge` 供权限层解析（`calendar:list` 免问 / 写类询问 / 删除类始终询问）。
      for (const gov of CALENDAR_TOOL_GOVERNANCE) {
        this.metaDisposers.push(
          registerRuntimeToolMeta(gov.name, {
            category: gov.category ?? 'calendar',
            pack: gov.pack ?? 'calendar',
            riskClass: gov.riskClass,
            readOnly: gov.readOnly,
            destructive: gov.destructive,
          })
        );
      }

      // 初始化 ScheduleHook（事件总线 + Cron 提醒 + AI 索引）
      this.scheduleHook = new ScheduleHook(
        new CronJobStore(resolveTenantDbPath())
      );
      await this.scheduleHook.init();

      this.status = Status.READY;
      logger.info(
        'CalendarModule 就绪 — 4 个日历工具已注册，ScheduleHook 已启动'
      );
    } catch (error) {
      logger.warn('日历模块初始化失败', { error: String(error) });
      this.status = Status.DEGRADED;
    }
  }

  async onDestroy(): Promise<void> {
    logger.info('CalendarModule 销毁中...');
    for (const dispose of this.metaDisposers) dispose();
    this.metaDisposers = [];
    // N-6：注销已注册工具，避免模块重启后工具重复注册
    for (const toolName of [
      'calendar:add',
      'calendar:list',
      'calendar:update',
      'calendar:delete',
    ]) {
      try {
        globalToolManager.unregisterTool(toolName);
      } catch {
        /* 单工具注销失败不阻塞销毁 */
      }
    }
    if (this.scheduleHook) {
      await this.scheduleHook.destroy();
      this.scheduleHook = null;
    }
    this.status = Status.SHUTDOWN;
  }

  getStatus(): CalendarModuleStatus {
    return this.status;
  }

  /**
   * 获取模块能力报告（前端的 /v1/calendar/status 数据来源）
   */
  getCapabilities() {
    return {
      status: this.status,
      toolCount: 4,
    };
  }
}
