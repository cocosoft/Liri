// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * DreamScheduler — 梦境调度器
 *
 * 组合空闲检测 + 定时触发，独立于守护进程运行。
 * 当条件满足时触发 DreamEngine 执行梦境。
 */

import { DreamIdleDetector } from './DreamIdleDetector.js';
import { DreamPersistence } from './DreamPersistence.js';
// 2026-12-01（packages 独立化 P2）：cron 纯函数与调度器契约均已下沉/在 infra / shared，
// 不再经 `@modules/tasks`（app 桶）与 `@modules/types/*`（app 命名空间）。
import { computeNextCronRunMs } from '@openliri/infra/utils/cron';
import type { DreamSchedulerConfig, DreamTriggerSource } from './types.js';
import { DEFAULT_DREAM_SCHEDULER_CONFIG } from './types.js';
import { getLogger } from '@openliri/infra/monitoring';
import type { SchedulerLifecycle } from '@shared/types/scheduler-lifecycle';
import { SCHEDULER_CHECK_INTERVAL_MS } from '@shared/types/scheduler-lifecycle';
import { SafeInterval } from '@openliri/infra/utils/SafeInterval';
const logger = getLogger('dream:dreamScheduler');

export type DreamTriggerCallback = (
  source: DreamTriggerSource
) => Promise<void>;

const DREAM_CRON_EXPRESSION = '0 2 * * *';

export class DreamScheduler implements SchedulerLifecycle {
  private idleDetector: DreamIdleDetector;
  private persistence: DreamPersistence;
  private cronTimerId: SafeInterval | null = null;
  private nextCronRunMs: number | null = null;
  /** 2026-12-26（Phase 35）：日预算跳过日志按天去重，避免每次 tick 重复打印 */
  private budgetSkipLoggedForDay: string | null = null;
  private config: DreamSchedulerConfig;
  private onTrigger: DreamTriggerCallback | null = null;
  private started = false;
  /** BUG-9：系统忙碌探针（活跃流式会话）—— 忙碌时不得判空闲 */
  private readonly isBusy?: () => boolean;

  constructor(config?: Partial<DreamSchedulerConfig>, isBusy?: () => boolean) {
    this.config = { ...DEFAULT_DREAM_SCHEDULER_CONFIG, ...config };
    this.isBusy = isBusy;
    this.idleDetector = new DreamIdleDetector(
      this.config.idleThresholdMs,
      this.config.idleCheckIntervalMs
    );
    this.persistence = new DreamPersistence();
  }

  /** 注册触发回调 */
  setTriggerCallback(callback: DreamTriggerCallback): void {
    this.onTrigger = callback;
  }

  /** 获取持久化实例 */
  getPersistence(): DreamPersistence {
    return this.persistence;
  }

  /** 获取空闲检测器（供外部更新活动时间） */
  getIdleDetector(): DreamIdleDetector {
    return this.idleDetector;
  }

  /** 启动调度器 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    await this.persistence.load();

    // 1. 启动空闲检测（BUG-9：活跃流式会话 ⇒ 视为忙碌，不计空闲）
    // #1847：预算/间隔/忙碌门禁在检测器侧静默预检，避免预算满后每 tick 刷“触发梦境”日志
    this.idleDetector.start(
      () => {
        this.tryTrigger('idle');
      },
      this.isBusy,
      () => this.canDream({ silent: true })
    );

    // 2. 启动定时触发
    if (this.config.cronTrigger) {
      this.startCronTrigger();
    }

    logger.info('[DreamScheduler] 调度器已启动');
  }

  /** 停止调度器 */
  stop(): void {
    this.started = false;
    this.idleDetector.stop();
    this.stopCronTrigger();
    logger.info('[DreamScheduler] 调度器已停止');
  }

  /** 检查调度器是否运行中 */
  isRunning(): boolean {
    return this.started;
  }

  /** 手动触发 */
  async triggerManual(): Promise<void> {
    await this.tryTrigger('manual');
  }

  /** 启动 cron 定时触发（使用 SafeInterval + cron 表达式校验替代旧的 InMemoryScheduler） */
  private startCronTrigger(): void {
    if (this.cronTimerId) return;

    const cronExp = this.config.cronTrigger || DREAM_CRON_EXPRESSION;
    this.nextCronRunMs = computeNextCronRunMs(cronExp, Date.now()) ?? null;

    this.cronTimerId = new SafeInterval({
      name: 'dream:scheduler:cron',
      // 调度器是守护进程的存活来源之一，保留保活语义（不 unref）
      unref: false,
      run: () => {
        if (this.nextCronRunMs === null) {
          this.nextCronRunMs =
            computeNextCronRunMs(cronExp, Date.now()) ?? null;
          return;
        }

        const now = Date.now();
        if (now >= this.nextCronRunMs) {
          logger.info('[DreamScheduler] cron 触发梦境');
          this.tryTrigger('cron');
          this.nextCronRunMs = computeNextCronRunMs(cronExp, now) ?? null;
        }
      },
    });
    this.cronTimerId.start(SCHEDULER_CHECK_INTERVAL_MS);

    logger.info(`[DreamScheduler] cron 触发已注册: ${cronExp}`);
  }

  /** 停止 cron 定时触发 */
  private stopCronTrigger(): void {
    this.cronTimerId?.stop();
    this.cronTimerId = null;
    this.nextCronRunMs = null;
  }

  /** 检查是否可以做梦（D1-Step1：间隔 + 忙碌 + 日预算 三重门禁） */
  private canDream(options: { silent?: boolean } = {}): boolean {
    const silent = options.silent === true;
    const lastCompletedAt = this.persistence.getLastCompletedAt();
    const elapsed = Date.now() - lastCompletedAt;
    if (elapsed < this.config.minIntervalMs) {
      if (!silent) {
        logger.info(
          `[DreamScheduler] 距上次梦境仅 ${Math.round(elapsed / 60_000)}min，跳过（需 >= ${this.config.minIntervalMs / 60_000}min）`
        );
      }
      return false;
    }

    // D1-Step1：忙碌门禁（agent 正在执行时跳过，避免资源争抢）
    if (this.config.busyCheck?.()) {
      if (!silent) logger.info('[DreamScheduler] agent 忙碌中，跳过梦境触发');
      return false;
    }

    // D1-Step1：日预算门禁（对齐 PilotDeck dailyBudget）
    const maxDaily = this.config.maxDailyRuns ?? 0;
    if (maxDaily > 0) {
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayCount = this.persistence
        .getAllRecords()
        .filter(
          (r: { startedAt: number }) =>
            new Date(r.startedAt).toISOString().slice(0, 10) === todayKey
        ).length;
      if (todayCount >= maxDaily) {
        // 静默预检只返回结果，不消费“按天去重”的日志标记
        if (!silent && this.budgetSkipLoggedForDay !== todayKey) {
          this.budgetSkipLoggedForDay = todayKey;
          logger.info(
            `[DreamScheduler] 今日已运行 ${todayCount}/${maxDaily} 次，达到日预算上限，跳过`
          );
        }
        return false;
      }
      this.budgetSkipLoggedForDay = null;
    }

    return true;
  }

  /** 触发梦境 */
  private async tryTrigger(source: DreamTriggerSource): Promise<void> {
    if (!this.canDream()) return;
    if (!this.onTrigger) {
      logger.warn('[DreamScheduler] 未注册触发回调');
      return;
    }
    logger.info(`[DreamScheduler] 触发梦境（来源: ${source}）`);
    await this.onTrigger(source);
  }
}
