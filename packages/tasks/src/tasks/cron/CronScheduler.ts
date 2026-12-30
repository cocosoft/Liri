/**
 * Cron 核心调度器
 * 基于 SQLite 持久化实现跨进程安全的任务调度与执行
 */

import { createHash } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { CRON_RUNNING_JOB_STALE_MS } from '@openliri/infra/constants';
import { handleError } from '@openliri/infra/error';
import {
  getGlobalSchedulerTick,
  type SchedulerTick,
} from '@openliri/infra/system/schedulerTick';
import {
  isLoopShadowObserve,
  recordLoopShadow,
} from '@openliri/infra/system/loopShadow';
import {
  CRON_JOB_STATE,
  type CronDeliveryLimits,
  type CronJob,
  type CronJobResult,
  type CronSchedulerConfig,
  type CronSchedulerStatus,
} from './types';
import { CronJobStore } from './CronJobStore';
import {
  getCalendarEventBus,
  CalendarEvents,
} from '@openliri/office/calendar/CalendarEventBus';
import { cronRunLogEntryId, type CronRunLog } from './CronRunLog';
import type { DeliveryQueue, DeliveryQueueEntry } from './DeliveryQueue';
// 2026-10-01 D-161（`R00-001`）：cron 求值工具已整模块搬迁至 `utils/cron.ts`（infra）
import {
  computeNextCronRun,
  isValidCronExpr,
} from '@openliri/infra/utils/cron';
import { computeNextRruleRun } from './rrule';
import { SafeInterval } from '@openliri/infra/utils/SafeInterval';
import { CronTimer } from './CronTimer';
import { resolveCronStaggerMs, resolveStaggerOffsetMs } from './CronStagger';
import { CronAlertService } from './CronAlertService';
import type { SchedulerLifecycle } from '@shared/types/scheduler-lifecycle';
// P1-1 / P1-2（2026-12-03）：循环台账 + 统一失败分类/退避
import { getLoopRunStore } from '@openliri/infra/system/loopRuns';
import {
  classifyFailure,
  retryDelayForFailure,
} from '@openliri/infra/system/retry';

const logger = getLogger('tasks:cron:scheduler');

const DEFAULT_MAX_MISSED_JOBS_PER_RESTART = 5;
const DEFAULT_MAX_PARALLEL_JOBS = 5;
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000;
/** P1-8（2026-08-31）：执行期心跳续租间隔（长任务防误判卡死） */
const JOB_HEARTBEAT_INTERVAL_MS = 30_000;

/** 跳过执行（非 scheduled / 已在飞行中）的统一返回值 */
function skippedJobResult(): CronJobResult {
  return { success: true, output: '', finalResponse: '', durationMs: 0 };
}

/** 调度锁（基于文件锁） */
interface SchedulerLock {
  acquired: boolean;
  identity: string;
  acquiredAt: number;
}

/** 作业执行器函数签名 */
export type JobExecutor = (job: CronJob) => Promise<CronJobResult>;

/** 投递器函数签名 */
export type DeliveryDispatcher = (
  job: CronJob,
  result: CronJobResult
) => Promise<void>;

/** 作业开始回调（P35：观测/落 Ticket；失败不影响执行） */
export type JobStartHook = (
  job: CronJob,
  scheduledAt: number
) => void | Promise<void>;

/** 作业结束回调（P35：把同一 Ticket 推进到终态） */
export type JobEndHook = (
  job: CronJob,
  result: CronJobResult,
  scheduledAt: number
) => void | Promise<void>;

/** 调度回调 */
export interface SchedulerCallbacks {
  executeJob: JobExecutor;
  dispatchDelivery?: DeliveryDispatcher;
  /**
   * P35（2026-11-02）：作业生命周期钩子。
   *
   * `scheduledAt` = 本次**计划时刻**（`job.nextRunAt`，执行期间尚未更新）
   * ⇒ 开始/结束两处可算出同一个 Trigger/Ticket id。
   */
  onJobStart?: JobStartHook;
  onJobEnd?: JobEndHook;
}

/** 调度锁管理器 */
const lockRegistry = new Map<string, SchedulerLock>();

function acquireLock(identity: string): SchedulerLock {
  const existing = lockRegistry.get(identity);
  if (existing) {
    return { acquired: false, identity, acquiredAt: existing.acquiredAt };
  }
  const lock: SchedulerLock = {
    acquired: true,
    identity,
    acquiredAt: Date.now(),
  };
  lockRegistry.set(identity, lock);
  return lock;
}

function releaseLock(identity: string): void {
  lockRegistry.delete(identity);
}

/** Task 1-3：`new` 目标每次创建独立会话，可不受全局会话并发槽位限制 */
function isUnboundedParallelJob(job: CronJob): boolean {
  return job.target?.kind === 'new';
}

export class CronScheduler implements SchedulerLifecycle {
  private store: CronJobStore;
  private callbacks: SchedulerCallbacks;
  private config: Required<CronSchedulerConfig>;
  private running = false;
  private timer: CronTimer = new CronTimer();
  private activeJobs = 0;
  private lastTickAt = 0;
  private startTime = 0;
  private lock: SchedulerLock | null = null;
  private pendingJobs = new Set<Promise<unknown>>();
  /** 正在执行中的 job ID 集合（防止 catchUpMissedJobs 与 tick 竞跑） */
  private inFlightJobs = new Set<string>();
  /** Task 1-2：重启追赶受限后保留在待执行队列中的作业计数（观测指标） */
  private catchUpSkipped = 0;
  /** Task 1-3：tick 超容量暂缓的到期任务计数（观测指标） */
  private tickDeferred = 0;
  private deliveryQueue: DeliveryQueue | null = null;
  private deliveryStats: {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
    total: number;
  } | null = null;
  private runLog: CronRunLog | null = null;
  private alertService: CronAlertService | null = null;
  /** Task 0-2：投递重试自动驱动 + 真实任务总数缓存 */
  private retryTimer: SafeInterval | null = null;
  private totalJobs = 0;
  private pausedJobs = 0;
  private completedJobs = 0;
  private failedJobs = 0;
  /**
   * P3-1（2026-12-03）：统一 due 驱动源。
   *
   * 每次 tick 收尾驱动一次；selfWake / KnowledgeCompile 等周期扫描在此登记，
   * 不再各自持有独立周期定时器。
   */
  private readonly tickSource: SchedulerTick = getGlobalSchedulerTick();

  /** issue #2109：任务删除/清理后释放告警冷却状态 */
  forgetAlert(jobId: string): void {
    this.alertService?.resetCooldown(jobId);
    this.alertService?.forget(jobId);
  }

  /** 状态变更时通知日历模块 */
  private emitCalendarStateChange(jobId: string, newState: string): void {
    try {
      getCalendarEventBus().publish(CalendarEvents.CRON_STATE_CHANGED, {
        jobId,
        newState,
      });
    } catch {
      // 非关键路径，静默失败
    }
  }

  constructor(
    store: CronJobStore,
    callbacks: SchedulerCallbacks,
    config?: CronSchedulerConfig,
    deliveryQueue?: DeliveryQueue,
    runLog?: CronRunLog,
    alertService?: CronAlertService
  ) {
    this.store = store;
    this.callbacks = callbacks;
    this.deliveryQueue = deliveryQueue ?? null;
    this.runLog = runLog ?? null;
    this.alertService = alertService ?? null;
    this.config = {
      checkIntervalMs: config?.checkIntervalMs ?? 1000,
      maxParallelJobs: config?.maxParallelJobs ?? DEFAULT_MAX_PARALLEL_JOBS,
      jobTimeoutMs: config?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
      deliveryRetryIntervalMs: config?.deliveryRetryIntervalMs ?? 5000,
      minDeliveryIntervalMs: config?.minDeliveryIntervalMs ?? 60_000,
      newTargetMinDeliveryIntervalMs:
        config?.newTargetMinDeliveryIntervalMs ??
        config?.minDeliveryIntervalMs ??
        60_000,
      enableLock: config?.enableLock ?? true,
      lockIdentity: config?.lockIdentity ?? `cron-scheduler-${process.pid}`,
      workdir: config?.workdir ?? '',
    };
  }

  /** 启动调度器 */
  async start(): Promise<void> {
    if (this.running) {
      logger.warning('[CronScheduler] 调度器已在运行');
      return;
    }

    this.running = true;
    this.startTime = Date.now();

    if (this.config.enableLock) {
      this.lock = acquireLock(this.config.lockIdentity);
      if (!this.lock.acquired) {
        logger.warning('[CronScheduler] 锁已被其他实例持有，跳过启动');
        this.lock = null;
        this.running = false;
        this.startTime = 0;
        return;
      }
    }

    // 启动中断恢复
    await this.recoverInterruptedJobs();
    if (!this.running) return;

    // 追赶遗漏的作业
    await this.catchUpMissedJobs();
    if (!this.running) return;
    await this.refreshTotalJobs();
    if (!this.running) return;

    if (this.deliveryQueue) {
      try {
        await this.deliveryQueue.pruneFinished();
      } catch (pruneErr) {
        logger.warn('[CronScheduler] 清理投递队列历史失败', {
          error:
            pruneErr instanceof Error ? pruneErr.message : String(pruneErr),
        });
      }
      try {
        const recovered = await this.deliveryQueue.recoverStaleProcessing();
        if (recovered > 0) {
          logger.warning('[CronScheduler] 恢复超时投递占位', { recovered });
        }
      } catch (recoverErr) {
        logger.warn('[CronScheduler] 恢复超时投递占位失败', {
          error:
            recoverErr instanceof Error
              ? recoverErr.message
              : String(recoverErr),
        });
      }
      if (!this.running) return;
      this.retryTimer = new SafeInterval({
        name: 'tasks:cron:deliveryRetry',
        unref: true,
        run: () => {
          void this.processDeliveries().catch((err) => {
            handleError(err, {
              module: 'tasks:cron:scheduler',
              action: 'processDeliveries',
            });
          });
        },
      });
      this.retryTimer.start(this.config.deliveryRetryIntervalMs);
    }

    // NEW-BUG-7 fix: 给 catchUp 启动的作业一点时间到达 inFlightJobs.add，
    // 避免 timer 的第一个 tick 在 catchUp 作业 entry 之前就触发同一 job。
    await new Promise((r) => setTimeout(r, 100));
    if (!this.running) return;

    // 使用动态定时器替代固定轮询
    this.timer.start(async () => {
      try {
        await this.tick();
      } finally {
        // tick 即使抛出未捕获异常也要重算下次唤醒，避免 running 实例停摆
        if (this.running) {
          const nextMs = await this.computeNextWakeTime();
          this.timer.reschedule(nextMs);
        }
      }
    });

    logger.info('[CronScheduler] 调度器已启动（动态定时器模式）', {
      maxParallelJobs: this.config.maxParallelJobs,
    });
  }

  /** 停止调度器 */
  stop(): void {
    this.running = false;
    this.timer.stop();
    this.retryTimer?.stop();
    this.retryTimer = null;
    // NEW-BUG-6 fix: 清理 inFlightJobs，避免重启时残留 ID 阻止 catchUp
    this.inFlightJobs.clear();
    if (this.lock?.acquired) {
      releaseLock(this.config.lockIdentity);
    }
    this.lock = null;
    logger.info('[CronScheduler] 调度器已停止');
  }

  /**
   * 唤醒调度器：强制立即 tick
   * 用于新作业创建后通知调度器立即检查
   */
  wake(): void {
    if (!this.running) return;
    // 调度 100ms 后 tick，不阻塞调用者
    this.timer.reschedule(Date.now() + 100);
    logger.debug('[CronScheduler] 收到唤醒信号，即将立即 tick');
  }

  /**
   * 启动中断恢复
   * 对标 openclaw src/cron/service/ops.ts:markInterruptedStartupRun()
   */
  private async recoverInterruptedJobs(): Promise<void> {
    try {
      const now = Date.now();
      // P1-5：只恢复心跳陈旧的 running 作业，避免多进程下误重置他人在跑的作业
      const runningJobs = await this.store.findRunningJobs(
        now - CRON_RUNNING_JOB_STALE_MS
      );
      if (!this.running) return;
      if (runningJobs.length === 0) return;

      logger.warning(
        `[CronScheduler] 发现 ${runningJobs.length} 个中断作业，执行恢复`,
        {
          jobIds: runningJobs.map((j) => j.id),
        }
      );

      for (const job of runningJobs) {
        if (!this.running) break;
        try {
          // 计算运行的耗时（如果有 runningAtMs）
          const durationMs = job.runningAtMs
            ? Math.max(0, now - job.runningAtMs)
            : undefined;

          // BUG-2 fix: 单步恢复 — 直接用 WHERE state='running' 条件更新，
          // 避免 failed→scheduled 两步窗口导致作业永久丢失。
          const recovered = await this.store.atomicRecoverJob(
            job.id,
            job.consecutiveErrors ?? 0,
            job.consecutiveSkipped ?? 0,
            job.scheduleErrorCount ?? 0
          );
          if (!recovered) {
            // CAS 未命中：其他实例已接管/已恢复，跳过后续写
            continue;
          }
          // #2322：await 期间 stop 后不再写调度/终态或发事件
          if (!this.running) break;

          // 重新计算下次运行时间；无未来发生时点（once/repeat 耗尽等）收敛 completed
          const nextRun = this.computeNextRun(job);
          if (nextRun) {
            await this.store.updateNextRun(job.id, nextRun);
            if (!this.running) break;
            this.emitCalendarStateChange(job.id, 'scheduled');
          } else {
            // issue #2079：直接置 completed 也必须递增 repeat.completed
            await this.store.incrementRepeatCompleted(job.id);
            await this.store.updateJobState(job.id, 'completed');
            if (!this.running) break;
            this.emitCalendarStateChange(job.id, 'completed');
          }

          logger.info('[CronScheduler] 恢复中断作业', {
            jobId: job.id,
            name: job.name,
            durationMs,
            nextRun,
            nextState: nextRun ? 'scheduled' : 'completed',
          });
        } catch (jobErr) {
          handleError(jobErr, {
            module: 'tasks:cron:scheduler',
            action: '恢复作业失败',
            context: { jobId: job.id },
          });
        }
      }
    } catch (err) {
      handleError(err, {
        module: 'tasks:cron:scheduler',
        action: '恢复中断作业失败',
      });
    }
  }

  /**
   * 追赶遗漏的作业
   * 对标 openclaw src/cron/service/ops.ts:runMissedJobs
   */
  private async catchUpMissedJobs(): Promise<void> {
    return getOTelTracing().withSpan('task.cron.catchup', {}, async (span) => {
      try {
        const enabledJobs = await this.store.listEnabledJobs();
        if (!this.running) return;
        if (enabledJobs.length === 0) return;

        const nowMs = Date.now();
        const missed: { job: CronJob; shouldRun: boolean }[] = [];

        for (const job of enabledJobs) {
          // 2026-12-09（P0-2）：只追赶 `scheduled`。
          // `paused`/`failed` 不参与执行；历史残留的 next_run_at 顺带清空，
          // 避免拖住下次唤醒（否则定时器会以过去时间反复唤醒，形成 100ms 空转）。
          if (job.state !== 'scheduled') {
            if (job.nextRunAt) {
              await this.store.updateNextRun(job.id, null);
              // issue #2110：await 期间 stop 后不再继续改写/触发事件
              if (!this.running) return;
            }
            continue;
          }
          if (!job.nextRunAt) continue;
          const nextRunMs = new Date(job.nextRunAt).getTime();

          // 下一个运行时间在过去超过 60 秒时认为遗漏
          const missedByMs = nowMs - nextRunMs;
          if (missedByMs < 60_000) continue;

          // 一次性作业：120s 宽限期（对标 hermes）
          if (job.schedule.kind === 'once') {
            if (missedByMs < 120_000) {
              missed.push({ job, shouldRun: true });
            } else {
              // 超宽限期，标记完成；issue #2079 同步递增 repeat.completed
              await this.store.incrementRepeatCompleted(job.id);
              if (!this.running) return;
              await this.store.updateJobState(job.id, 'completed');
              if (!this.running) return;
              this.emitCalendarStateChange(job.id, 'completed');
              logger.info('[CronScheduler] 一次性作业已过期，标记完成', {
                jobId: job.id,
                name: job.name,
              });
            }
            continue;
          }

          missed.push({ job, shouldRun: true });
        }

        // Task 1-3：追赶按已提交 scheduledAt（nextRunAt）最早优先，避免晚到期任务插队
        missed.sort((a, b) => {
          const left = a.job.nextRunAt ? Date.parse(a.job.nextRunAt) : NaN;
          const right = b.job.nextRunAt ? Date.parse(b.job.nextRunAt) : NaN;
          const leftMs = Number.isFinite(left) ? left : Number.MAX_SAFE_INTEGER;
          const rightMs = Number.isFinite(right)
            ? right
            : Number.MAX_SAFE_INTEGER;
          return leftMs - rightMs;
        });

        // 限制追赶数量：同时受“单次追赶上限”和“当前并发余量”约束（P1-3）
        const capacity = Math.max(
          0,
          this.config.maxParallelJobs - this.activeJobs
        );
        const toRun: { job: CronJob; shouldRun: boolean }[] = [];
        let normalSlots = Math.min(
          DEFAULT_MAX_MISSED_JOBS_PER_RESTART,
          capacity
        );
        for (const item of missed) {
          if (!item.shouldRun) continue;
          if (toRun.length >= DEFAULT_MAX_MISSED_JOBS_PER_RESTART) break;
          if (isUnboundedParallelJob(item.job)) {
            toRun.push(item);
            continue;
          }
          if (normalSlots <= 0) continue;
          normalSlots -= 1;
          toRun.push(item);
        }

        span?.setAttribute('task.catchup_count', toRun.length);
        const runnableCount = missed.filter((item) => item.shouldRun).length;
        const deferredCount = Math.max(0, runnableCount - toRun.length);
        span?.setAttribute('task.catchup_missed_count', runnableCount);
        if (deferredCount > 0) {
          this.catchUpSkipped += deferredCount;
          span?.setAttribute('task.catchup_skipped_count', deferredCount);
          logger.warning(
            `[CronScheduler] 追赶超出上限，${deferredCount} 个作业保留在待执行队列`,
            {
              deferredCount,
              maxMissedPerRestart: DEFAULT_MAX_MISSED_JOBS_PER_RESTART,
              jobIds: missed
                .filter((item) => item.shouldRun)
                .slice(toRun.length)
                .map((m) => m.job.id),
            }
          );
        }
        if (toRun.length > 0) {
          logger.warning(`[CronScheduler] 追赶 ${toRun.length} 个遗漏作业`, {
            jobIds: toRun.map((m) => m.job.id),
          });
        }

        if (!this.running) return;
        for (const { job } of toRun) {
          // 追赶执行（异步，不等待）；异常由 launchJob 统一消费
          this.launchJob(job);
        }
      } catch (err) {
        handleError(err, {
          module: 'tasks:cron:scheduler',
          action: '追赶遗漏作业失败',
        });
      }
    });
  }

  /**
   * 计算下次唤醒时间
   * 扫描所有 enabled 作业的 nextRunAt，返回最早的那个
   */
  private async computeNextWakeTime(): Promise<number | undefined> {
    try {
      const enabledJobs = await this.store.listEnabledJobs();
      let earliest: number | undefined;
      const nowMs = Date.now();

      for (const job of enabledJobs) {
        // 2026-12-09（P1-2）：只有 scheduled 才产生唤醒时间。
        // paused/failed 的残留 next_run_at 若参与计算，会让定时器以过去时间
        // 反复唤醒（CronTimer 夹紧到 now+100ms ⇒ 100ms 空转）。
        if (job.state !== 'scheduled') continue;
        if (!job.nextRunAt) continue;
        const ms = new Date(job.nextRunAt).getTime();
        // Phase 1 / Task 1-3：已到期但尚未执行的任务（容量已满/等待排队）不参与
        // “下次唤醒时间”；否则会以过去时间反复唤醒形成 100ms 空转。
        // 容量释放时 runJob finally 会 wake()，届时再处理排队任务。
        if (
          Number.isFinite(ms) &&
          ms > nowMs &&
          (earliest === undefined || ms < earliest)
        ) {
          earliest = ms;
        }
      }

      return earliest;
    } catch (err) {
      handleError(err, {
        module: 'tasks:cron:scheduler',
        action: 'getFirstUpcomingRunMs',
      });
      return undefined;
    }
  }

  /** 执行一次调度检查 */
  async tick(): Promise<number> {
    if (!this.running) return 0;

    this.lastTickAt = Date.now();
    const nowIso = new Date().toISOString();

    return getOTelTracing().withSpan('task.cron.tick', {}, async (span) => {
      try {
        const dueJobs = await this.store.getDueJobs(nowIso);
        if (!this.running) return 0;
        span?.setAttribute('task.due_count', dueJobs.length);
        if (dueJobs.length === 0) return 0;

        // 过滤已在飞行中的 job（防止 catchUpMissedJobs 与 tick 竞跑导致重复执行）
        const freshJobs = dueJobs.filter((j) => !this.inFlightJobs.has(j.id));
        if (freshJobs.length === 0) return 0;

        let normalSlots = Math.max(
          0,
          this.config.maxParallelJobs - this.activeJobs
        );
        const toRun: CronJob[] = [];
        for (const job of freshJobs) {
          if (isUnboundedParallelJob(job)) {
            toRun.push(job);
            continue;
          }
          if (normalSlots <= 0) continue;
          normalSlots -= 1;
          toRun.push(job);
        }

        const deferredCount = freshJobs.length - toRun.length;
        if (deferredCount > 0) {
          this.tickDeferred += deferredCount;
          span?.setAttribute('task.tick_deferred_count', deferredCount);
          logger.info('[CronScheduler] tick 超容量，到期任务保留待执行', {
            deferredCount,
            maxParallelJobs: this.config.maxParallelJobs,
          });
        }
        logger.info('[CronScheduler] tick 到期作业', {
          total: dueJobs.length,
          toRun: toRun.length,
        });

        span?.setAttribute('task.launched_count', toRun.length);
        for (const job of toRun) {
          this.launchJob(job);
        }

        return toRun.length;
      } catch (error) {
        handleError(error, {
          module: 'tasks:cron:scheduler',
          action: 'tick 检查失败',
        });
        return 0;
      } finally {
        // P3-1: 每次 tick 收尾驱动统一 due 源（selfWake / KnowledgeCompile 等）
        // 不阻塞本轮调度；监听器自身的失败由 SchedulerTick 记录。
        void this.tickSource.run();
        void this.refreshTotalJobs();
      }
    });
  }

  /** Task 0-2：刷新真实任务总数（供 getStatus/状态面板展示） */
  private async refreshTotalJobs(): Promise<void> {
    try {
      const jobs = await this.store.loadJobs();
      if (Array.isArray(jobs)) {
        this.totalJobs = jobs.length;
        this.pausedJobs = jobs.filter(
          (job) => job.state === CRON_JOB_STATE.paused
        ).length;
        this.completedJobs = jobs.filter(
          (job) => job.state === CRON_JOB_STATE.completed
        ).length;
        this.failedJobs = jobs.filter(
          (job) => job.state === CRON_JOB_STATE.failed
        ).length;
      }
      if (this.deliveryQueue) {
        try {
          this.deliveryStats = await this.deliveryQueue.getStats();
        } catch (queueErr) {
          handleError(queueErr, {
            module: 'tasks:cron:scheduler',
            action: 'refreshDeliveryQueueStats',
          });
        }
      }
    } catch (err) {
      handleError(err, {
        module: 'tasks:cron:scheduler',
        action: 'refreshTotalJobs',
      });
    }
  }

  /** 统一 due 驱动源（登记周期扫描；P3-1） */
  getTickSource(): SchedulerTick {
    return this.tickSource;
  }

  /**
   * 一次作业尝试：影子模式只记录，正常模式执行（心跳 + 开始钩子 + 执行器）。
   *
   * 抽离自 `runJob`（P3-3 后分支增多 ⇒ 保持其圈复杂度可控）。
   * 调用方负责错误收敛与结果落盘；本方法只保证锁一定释放。
   */
  private async attemptJobRun(
    job: CronJob,
    startTime: number,
    cronLock: { release: () => void },
    manualScheduledAt?: number
  ): Promise<{
    result: CronJobResult;
    shadowed: boolean;
    scheduledAt?: number;
  }> {
    // P3-3：灰度期只记录不执行（不跑模型/工具、不发 Trigger、不投递）
    if (isLoopShadowObserve()) {
      await recordLoopShadow({
        at: startTime,
        loopType: 'cron',
        loopKey: job.id,
        ...(job.sessionKey ? { sessionId: job.sessionKey } : {}),
        triggerKind: 'schedule',
        detail: {
          name: job.name,
          agentId: job.agentId ?? null,
          model: job.model ?? null,
        },
      });
      cronLock.release();
      return {
        shadowed: true,
        result: {
          success: true,
          output: '[shadow] 未执行（LOOP_SHADOW=observe）',
          finalResponse: '',
          durationMs: Date.now() - startTime,
        },
      };
    }

    // P1-8（2026-08-31）：执行期心跳续租——定期更新 heartbeat_at，
    // 供中断恢复区分"刚启动"与"真正卡死"（对标 Hermes heartbeat_run_claim）
    const heartbeatTimer = new SafeInterval({
      name: `tasks:cron:jobHeartbeat:${job.id}`,
      run: () => {
        void this.store.updateHeartbeat(job.id).catch(() => {
          // 心跳写失败不阻塞执行（fire-and-forget）
        });
      },
    });
    heartbeatTimer.start(JOB_HEARTBEAT_INTERVAL_MS);

    let scheduledAt: number | undefined;
    try {
      // P35：作业开始钩子（发出 Trigger；回调失败不阻断执行）
      const parsed = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
      scheduledAt =
        manualScheduledAt ?? (Number.isFinite(parsed) ? parsed : startTime);
      try {
        await this.callbacks.onJobStart?.(job, scheduledAt);
      } catch (hookErr) {
        logger.warn('[CronScheduler] onJobStart 回调失败（继续执行）', {
          jobId: job.id,
          error: hookErr instanceof Error ? hookErr.message : String(hookErr),
        });
      }

      const executionJob =
        manualScheduledAt !== undefined
          ? {
              ...job,
              nextRunAt: new Date(manualScheduledAt).toISOString(),
            }
          : job;
      const result = await getOTelTracing().withSpan(
        'task.cron.run',
        {
          'task.id': job.id,
          'task.target': job.target?.kind ?? 'legacy',
          'task.scheduled_at': scheduledAt ?? startTime,
        },
        async (span) => {
          const executed = await this.executeWithTimeout(executionJob);
          span?.setAttribute('task.success', executed.success);
          span?.setAttribute('task.duration_ms', executed.durationMs ?? 0);
          return executed;
        }
      );
      return {
        result,
        shadowed: false,
        ...(scheduledAt ? { scheduledAt } : {}),
      };
    } finally {
      heartbeatTimer.stop();
      cronLock.release();
    }
  }

  /**
   * 启动一个后台作业（fire-and-forget）。
   *
   * 2026-12-09：`promise.finally()` 的派生 promise 若无人消费，会在 `runJob` reject 时
   * 产生进程级 unhandled rejection；此处显式 `.catch` + `void` 并清理 pending 集合。
   */
  private launchJob(job: CronJob): void {
    const jobPromise = this.runJob(job);
    this.pendingJobs.add(jobPromise);
    void jobPromise
      .catch((err) =>
        handleError(err, {
          module: 'tasks:cron:scheduler',
          action: 'runJob rejected',
          context: { jobId: job.id },
        })
      )
      .finally(() => this.pendingJobs.delete(jobPromise));
  }

  /**
   * 执行单个作业
   * 对标 hermes-agent cron/scheduler.py:run_job()
   *
   * 2026-12-09（P0-1/P0-3）：并发计数与状态写入统一由本方法收口 ——
   * - 只有 `scheduled` 作业可进入执行（paused/failed 不再被 catchUp 送进非法转移）；
   * - `activeJobs`/`inFlightJobs` 的生命周期覆盖到 `persistRunOutcome` 完成之后。
   */
  async runJob(job: CronJob): Promise<CronJobResult> {
    if (job.state !== 'scheduled') {
      logger.info('[CronScheduler] 跳过非 scheduled 作业', {
        jobId: job.id,
        state: job.state,
      });
      return skippedJobResult();
    }
    // 飞行中检查：防止 catchUpMissedJobs 与 tick 竞跑导致同一 job 被重复执行
    if (this.inFlightJobs.has(job.id)) {
      return skippedJobResult();
    }

    this.activeJobs++;
    this.inFlightJobs.add(job.id);
    let result: CronJobResult | undefined;
    try {
      result = await this.runJobInner(job);
      return result;
    } finally {
      this.activeJobs--;
      this.inFlightJobs.delete(job.id);
      // Phase 1 / Task 1-3：容量释放立即唤醒调度器，避免等待未来唤醒或 100ms 轮询
      // execution-pending（锁被占用）不触发 wake，避免持锁期间 100ms 抖动重试
      if (this.running && result?.code !== 'cron/execution-pending')
        this.wake();
    }
  }

  /**
   * Phase 0 / Task 0-1：立即执行一次（手动触发），**不修改**任务状态与 nextRunAt。
   *
   * 暂停/已完成任务也可执行；仅记录本次运行日志与投递，不参与调度状态机推进。
   */
  async runJobNow(jobId: string): Promise<CronJobResult> {
    if (this.inFlightJobs.has(jobId)) {
      return {
        success: false,
        output: '',
        finalResponse: '',
        error: '作业正在执行中',
        code: 'cron/execution-pending',
        durationMs: 0,
      };
    }
    const job = await this.store.getJob(jobId);
    if (!job) {
      throw new Error(`作业不存在: ${jobId}`);
    }
    if (
      this.activeJobs >= this.config.maxParallelJobs &&
      !isUnboundedParallelJob(job)
    ) {
      return {
        success: false,
        output: '',
        finalResponse: '',
        error: '并行作业数已达上限',
        code: 'cron/execution-pending',
        durationMs: 0,
      };
    }
    const minInterval =
      job.target?.kind === 'new'
        ? this.config.newTargetMinDeliveryIntervalMs
        : this.config.minDeliveryIntervalMs;
    if (minInterval > 0 && job.lastRunAt) {
      const lastMs = Date.parse(job.lastRunAt);
      if (Number.isFinite(lastMs) && Date.now() - lastMs < minInterval) {
        return {
          success: false,
          output: '',
          finalResponse: '',
          error: `投递间隔未到（最小 ${Math.ceil(minInterval / 1000)}s）`,
          code: 'cron/execution-pending',
          durationMs: 0,
        };
      }
    }

    this.activeJobs++;
    this.inFlightJobs.add(jobId);
    const startTime = Date.now();
    try {
      const { createCronLock } = await import('../CrossProcessLock');
      const cronLock = createCronLock(job.id);
      if (!cronLock.tryAcquire()) {
        return {
          success: false,
          output: '',
          finalResponse: '',
          error: 'Another instance is executing this job',
          code: 'cron/execution-pending',
          durationMs: Date.now() - startTime,
        };
      }
      const attempt = await this.attemptJobRun(
        job,
        startTime,
        cronLock,
        startTime
      );
      if (attempt.scheduledAt !== undefined) {
        try {
          await this.callbacks.onJobEnd?.(
            job,
            attempt.result,
            attempt.scheduledAt
          );
        } catch (hookErr) {
          logger.warn('[CronScheduler] 手动执行 onJobEnd 回调失败', {
            jobId: job.id,
            error: hookErr instanceof Error ? hookErr.message : String(hookErr),
          });
        }
      }
      await this.recordManualRun(
        job,
        attempt.result,
        startTime,
        attempt.shadowed,
        attempt.scheduledAt
      );
      return attempt.result;
    } catch (error) {
      const result: CronJobResult = {
        success: false,
        output: '',
        finalResponse: '',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      };
      handleError(error, {
        module: 'tasks:cron:scheduler',
        action: '手动执行异常',
        context: { jobId },
      });
      return result;
    } finally {
      this.activeJobs--;
      this.inFlightJobs.delete(jobId);
      // 释放并发槽后立即唤醒调度器，处理因容量不足暂缓的到期任务
      if (this.running) this.wake();
    }
  }

  /** 手动执行收尾：只写运行记录/投递，不触碰任务状态与 nextRunAt */
  private async recordManualRun(
    job: CronJob,
    result: CronJobResult,
    startTime: number,
    shadowed: boolean,
    scheduledAtMs?: number
  ): Promise<void> {
    try {
      await this.store.markJobRun(
        job.id,
        result.success,
        result.error,
        undefined,
        result.durationMs
      );
      let deliveryError: string | undefined;
      let deliveryStatus = 'skipped';
      if (!shadowed && this.callbacks.dispatchDelivery && !job.silent) {
        try {
          await this.dispatchDeliveryWithSpan(job, result);
          deliveryStatus = 'ok';
        } catch (deliveryError_) {
          deliveryError =
            deliveryError_ instanceof Error
              ? deliveryError_.message
              : String(deliveryError_);
          deliveryStatus = 'failed';
          handleError(deliveryError_, {
            module: 'tasks:cron:scheduler',
            action: '手动执行投递失败',
            context: { jobId: job.id },
          });
          // issue #2224：投递队列/错误写回失败必须隔离，不能跳过运行日志与后续收尾
          if (this.deliveryQueue) {
            try {
              await this.deliveryQueue.enqueue(
                job,
                result,
                deliveryError,
                cronRunLogEntryId(job.id, startTime)
              );
            } catch (enqueueErr) {
              handleError(enqueueErr, {
                module: 'tasks:cron:scheduler',
                action: '手动执行投递入队失败',
                context: { jobId: job.id },
              });
            }
          }
          try {
            await this.updateJobDeliveryError(job.id, deliveryError);
          } catch (updateErr) {
            handleError(updateErr, {
              module: 'tasks:cron:scheduler',
              action: '手动执行投递错误写回失败',
              context: { jobId: job.id },
            });
          }
        }
      }
      if (this.runLog) {
        const nextRunAtMs = job.nextRunAt
          ? new Date(job.nextRunAt).getTime()
          : undefined;
        await this.runLog
          .recordRun(
            job,
            result,
            startTime,
            nextRunAtMs,
            undefined,
            job.sessionKey,
            deliveryError,
            scheduledAtMs,
            deliveryStatus
          )
          .catch((logErr) => {
            logger.warning('[CronScheduler] 记录手动运行日志失败', {
              jobId: job.id,
              error: logErr instanceof Error ? logErr.message : String(logErr),
            });
          });
      }
    } catch (storeErr) {
      handleError(storeErr, {
        module: 'tasks:cron:scheduler',
        action: '手动执行结果落盘失败',
        context: { jobId: job.id },
      });
    }
  }

  /** `runJob` 的实现体（守卫、并发计数由 `runJob` 统一管理） */
  private async runJobInner(job: CronJob): Promise<CronJobResult> {
    // 记录开始运行时间并更新状态（单一状态写路径：字段级 UPDATE + CAS）
    const runningAtMs = Date.now();
    await this.store.markJobRunning(job.id, runningAtMs);
    this.emitCalendarStateChange(job.id, 'running');
    job.runningAtMs = runningAtMs;

    const startTime = runningAtMs;
    let result: CronJobResult;
    /** 本次触发所对应的计划时刻（仅在真正进入执行时赋值 ⇒ 注入拦截/抢锁失败不触发钩子） */
    let scheduledAt: number | undefined;
    /** P3-3：本次是否被影子模式拦截（只记录不执行） */
    let shadowed = false;
    /** Issue #428：落库后的下次运行时间（无下次运行 = null） */
    let nextRunAtAfter: string | null = null;

    try {
      logger.info('[CronScheduler] 开始执行作业', {
        jobId: job.id,
        name: job.name,
      });

      // P2-10：Cron 防注入扫描（P3-2 外移为独立方法；命中即返回拦截结果）
      const injected = await this.rejectOnInjectedPrompt(job, startTime);
      if (injected) return injected;

      // P3-2: 跨进程调度锁 — 防止多实例重复触发同一任务
      const { createCronLock } = await import('../CrossProcessLock');
      const cronLock = createCronLock(job.id);
      if (!cronLock.tryAcquire()) {
        logger.info('[CronScheduler] 跨进程锁未获取（其他实例正在执行）', {
          jobId: job.id,
          name: job.name,
        });
        const restored = await this.store.finishJobRun(
          job.id,
          CRON_JOB_STATE.scheduled
        );
        if (restored) {
          this.emitCalendarStateChange(job.id, 'scheduled');
        } else {
          logger.warn('[CronScheduler] 跨进程锁失败后回滚 running 未命中', {
            jobId: job.id,
          });
        }
        return {
          success: false,
          output: '',
          finalResponse: '',
          error: 'Another instance is executing this job',
          code: 'cron/execution-pending',
          durationMs: Date.now() - startTime,
        };
      }

      const attempt = await this.attemptJobRun(job, startTime, cronLock);
      result = attempt.result;
      shadowed = attempt.shadowed;
      scheduledAt = attempt.scheduledAt;
    } catch (error) {
      result = {
        success: false,
        output: '',
        finalResponse: '',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      };

      handleError(error, {
        module: 'tasks:cron:scheduler',
        action: '作业执行异常',
        context: { jobId: job.id },
      });
    }

    // P35：作业结束钩子（把同一 Ticket 推进到终态；失败不阻断结果落盘）
    if (scheduledAt !== undefined) {
      try {
        await this.callbacks.onJobEnd?.(job, result, scheduledAt);
      } catch (hookErr) {
        logger.warn('[CronScheduler] onJobEnd 回调失败（结果仍落盘）', {
          jobId: job.id,
          error: hookErr instanceof Error ? hookErr.message : String(hookErr),
        });
      }
    }

    // KB-CRON-STORE（2026-08-29）：store 写段（getJob/markJobRun/updateConsecutiveErrors/
    // updateNextRun/disableJob/incrementRepeatCompleted/completeJob）原在 try/catch 外——
    // DB 写失败 → runJob reject → tick 的 fire-and-forget 无 .catch → unhandled rejection
    // + 执行结果未落盘。整体包 try/catch：失败记录日志不抛，结果仍返回（至少已产出）。
    try {
      // P3-2（2026-11-15）：结果落库段外移为 `persistRunOutcome`（判据集中、无投递耦合）
      // 2026-12-09：运行结束状态显式收敛（repeat 达标 ⇒ completed，否则 ⇒ scheduled）
      nextRunAtAfter = await this.persistRunOutcome(job, result, scheduledAt);

      // P1-1（2026-12-03）：循环运行落 loop_runs（失败 fail-open，不阻断投递）
      void getLoopRunStore().record({
        loopType: 'cron',
        loopKey: job.id,
        ...(job.sessionKey ? { sessionId: job.sessionKey } : {}),
        // P1-1 补线（2026-12-04）：配置了执行角色的任务按角色可聚合
        ...(job.agentId ? { roleId: job.agentId } : {}),
        stopReason: shadowed
          ? 'loop_blocked'
          : result.success
            ? 'loop_completed'
            : 'loop_error',
        triggerKind: 'schedule',
        retries: result.success ? 0 : (job.consecutiveErrors ?? 0) + 1,
        startedAt: startTime,
        endedAt: Date.now(),
        metadata: {
          name: job.name,
          model: result.model ?? null,
          ...(shadowed ? { shadowed: true, reason: 'loop_shadow' } : {}),
          failureClass: result.success ? null : classifyFailure(result.error),
        },
      });

      // 投递结果（静默任务跳过通知）
      let deliveryError: string | undefined;
      let deliveryStatus = 'skipped';
      let nextRunAtMs: number | undefined;
      if (job.silent) {
        logger.info('[CronScheduler] 静默任务完成（跳过通知）', {
          jobId: job.id,
          name: job.name,
        });
      }
      if (!shadowed && this.callbacks.dispatchDelivery && !job.silent) {
        try {
          await this.dispatchDeliveryWithSpan(job, result);
          deliveryStatus = 'ok';
        } catch (deliveryError_) {
          deliveryError =
            deliveryError_ instanceof Error
              ? deliveryError_.message
              : String(deliveryError_);
          deliveryStatus = 'failed';
          handleError(deliveryError_, {
            module: 'tasks:cron:scheduler',
            action: '投递失败',
            context: { jobId: job.id },
          });
          await this.store.markJobRun(
            job.id,
            result.success,
            result.error,
            deliveryError,
            result.durationMs
          );

          // 将失败投递加入重试队列
          if (this.deliveryQueue) {
            try {
              await this.deliveryQueue.enqueue(
                job,
                result,
                deliveryError,
                cronRunLogEntryId(job.id, startTime)
              );
              logger.info('[CronScheduler] 投递已加入重试队列', {
                jobId: job.id,
              });
            } catch (queueError) {
              logger.error('[CronScheduler] 加入重试队列失败', {
                jobId: job.id,
                error:
                  queueError instanceof Error
                    ? queueError.message
                    : String(queueError),
              });
            }
          }
        }
      }

      // 记录运行日志
      if (this.runLog) {
        if (nextRunAtAfter) {
          nextRunAtMs = new Date(nextRunAtAfter).getTime();
        }
        await this.runLog
          .recordRun(
            job,
            result,
            startTime,
            nextRunAtMs,
            undefined,
            job.sessionKey,
            deliveryError,
            scheduledAt,
            deliveryStatus
          )
          .catch((logErr) => {
            logger.warning('[CronScheduler] 记录运行日志失败', {
              jobId: job.id,
              error: logErr instanceof Error ? logErr.message : String(logErr),
            });
          });
      }

      logger.info('[CronScheduler] 作业执行完毕', {
        jobId: job.id,
        success: result.success,
        durationMs: result.durationMs,
      });

      return result;
    } catch (storeErr) {
      handleError(storeErr, {
        module: 'tasks:cron:scheduler',
        action: '作业结果落盘失败（store 写）',
        context: { jobId: job.id },
      });
      // 落盘失败不吞执行结果，仍返回给调用方（结果至少已产出）
      return result;
    }
  }

  /**
   * P2-10：Cron 防注入扫描（从 `runJob` 外移，P3-2 降复杂度）。
   *
   * 命中 strict 规则 ⇒ **不执行作业**：置 `failed`、记 error 日志，并返回可直接交给调用方的
   * 拦截结果；未命中（含无 prompt）返回 `null` 表示放行。
   */
  private async rejectOnInjectedPrompt(
    job: CronJob,
    startTime: number
  ): Promise<CronJobResult | null> {
    if (!job.prompt) return null;

    const { CronInjectionScanner } =
      await import('@openliri/infra/chronos/CronInjectionScanner');
    const scanner = new CronInjectionScanner();
    const scanResult = scanner.scan(job.prompt, 'strict');
    if (scanResult.safe) {
      if (scanResult.advisories && scanResult.advisories.length > 0) {
        logger.warn('[CronScheduler] 注入扫描提示（放行，结构化隔离执行）', {
          jobId: job.id,
          name: job.name,
          advisories: scanResult.advisories
            .map((t) => `${t.name}: ${t.match}`)
            .join('; '),
        });
      }
      return null;
    }

    const threatList = scanResult.threats
      .map((t) => `${t.name}: ${t.match}`)
      .join('; ');
    logger.error('[CronScheduler] 注入检测拦截', {
      jobId: job.id,
      name: job.name,
      threats: threatList,
    });
    const error = `Cron injection blocked: ${threatList}`;
    const result: CronJobResult = {
      success: false,
      output: '',
      finalResponse: '',
      error,
      durationMs: Date.now() - startTime,
    };
    const scheduledAtMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
    await this.store.updateJobState(job.id, 'failed');
    this.emitCalendarStateChange(job.id, 'failed');
    // issue #2076：拦截结果同样落 last_error/运行日志/onJobEnd
    await this.store.markJobRun(
      job.id,
      false,
      error,
      undefined,
      result.durationMs
    );
    if (this.runLog) {
      await this.runLog
        .recordRun(
          job,
          result,
          startTime,
          undefined,
          undefined,
          job.sessionKey,
          undefined,
          Number.isFinite(scheduledAtMs) ? scheduledAtMs : undefined,
          'skipped'
        )
        .catch((logErr) => {
          logger.warning('[CronScheduler] 记录注入拦截运行日志失败', {
            jobId: job.id,
            error: logErr instanceof Error ? logErr.message : String(logErr),
          });
        });
    }
    if (Number.isFinite(scheduledAtMs)) {
      try {
        await this.callbacks.onJobEnd?.(job, result, scheduledAtMs);
      } catch (hookErr) {
        logger.warn('[CronScheduler] 注入拦截 onJobEnd 回调失败', {
          jobId: job.id,
          error: hookErr instanceof Error ? hookErr.message : String(hookErr),
        });
      }
    }
    return result;
  }

  /**
   * 执行结果落库（从 `runJob` 外移，P3-2 降复杂度）。
   *
   * 顺序即契约：**先重读 DB**（NEW-BUG-4：`recoverInterruptedJobs` 经 `atomicRecoverJob` 更新过
   * DB，内存 `job` 可能 stale）→ 写执行结果 → 成功则清零并算下次运行 / 失败则递增计数（达阈值
   * 自动禁用 + 告警）→ 最后统一递增重复计数。
   */
  private async persistRunOutcome(
    job: CronJob,
    result: CronJobResult,
    scheduledAtMs?: number
  ): Promise<string | null> {
    const freshJob = await this.store.getJob(job.id);
    // issue #2198：仅当运行期间确实编辑过（updatedAt 变化）才采用最新 schedule/repeat
    const effectiveJob =
      freshJob &&
      job.updatedAt &&
      freshJob.updatedAt &&
      freshJob.updatedAt !== job.updatedAt
        ? freshJob
        : job;
    const willComplete =
      effectiveJob.repeat.times !== null &&
      effectiveJob.repeat.completed + 1 >= effectiveJob.repeat.times;
    const nextState: 'scheduled' | 'completed' = willComplete
      ? 'completed'
      : 'scheduled';
    const prevErrorCount =
      freshJob?.consecutiveErrors ?? job.consecutiveErrors ?? 0;
    const prevSkippedCount =
      freshJob?.consecutiveSkipped ?? job.consecutiveSkipped ?? 0;
    const maxErrors =
      freshJob?.maxConsecutiveErrors ?? job.maxConsecutiveErrors ?? 10;
    let nextRunAt: string | null = null;
    let autoDisabled = false;
    const pausedDuringRun = freshJob?.state === CRON_JOB_STATE.paused;

    // 持久化执行结果
    await this.store.markJobRun(
      job.id,
      result.success,
      result.error,
      undefined,
      result.durationMs
    );

    if (result.success) {
      // 成功：重置连续错误计数与失败告警冷却
      await this.store.updateConsecutiveErrors(job.id, 0, 0, 0);
      this.alertService?.resetCooldown(job.id);

      // BUG-3 fix: 成功后计算并更新下次运行时间（was: 执行前提前更新，失败时会错过调度）
      // 运行期间已被暂停：保持 paused 且不写回 nextRunAt
      if (!pausedDuringRun) {
        const nextRun = this.computeNextRun(effectiveJob);
        if (nextRun) {
          await this.store.updateNextRun(job.id, nextRun);
          nextRunAt = nextRun;
        }
      }
    } else {
      // 失败：递增连续错误计数
      const newErrors = prevErrorCount + 1;
      await this.store.updateConsecutiveErrors(
        job.id,
        newErrors,
        prevSkippedCount,
        freshJob?.scheduleErrorCount ?? job.scheduleErrorCount ?? 0
      );

      // 达到阈值自动禁用（禁用后不再排下次运行）；运行期间已暂停则不改写状态/调度
      if (newErrors >= maxErrors) {
        if (!pausedDuringRun) {
          const reason = `连续失败 ${newErrors} 次（上限 ${maxErrors}）`;
          await this.store.disableJob(job.id, reason);
          autoDisabled = true;
          nextRunAt = null;
          this.emitCalendarStateChange(job.id, 'paused');
          logger.warning(`[CronScheduler] 作业已自动禁用: ${reason}`, {
            jobId: job.id,
            name: job.name,
          });
        }
      } else if (!pausedDuringRun) {
        // P1-2（2026-12-03）：统一失败分类 → 退避后再试（transient / rate_limit），
        // permanent 不额外退避（按原调度），避免"失败后立即被下一次 tick 重跑"。
        const retryDelay = retryDelayForFailure(
          result.error,
          newErrors,
          classifyFailure(result.error)
        );
        if (retryDelay !== null) {
          const retryAt = new Date(Date.now() + retryDelay).toISOString();
          await this.store.updateNextRun(job.id, retryAt);
          nextRunAt = retryAt;
        } else {
          const nextRun = this.computeNextRun(effectiveJob);
          if (nextRun) {
            await this.store.updateNextRun(job.id, nextRun);
            nextRunAt = nextRun;
          } else {
            nextRunAt = null;
          }
        }
      }

      // 失败告警（独立于自动禁用，提前触发）
      if (this.alertService) {
        this.alertService.check(
          { ...effectiveJob, maxConsecutiveErrors: maxErrors },
          newErrors,
          prevSkippedCount
        );
      }
    }

    // 更新重复计数
    await this.store.incrementRepeatCompleted(job.id);

    // 2026-12-09（P0-3）：运行结束必须把 `running` 落回确定状态。
    // 原实现靠 `upsertJob` 整行覆盖“顺带”回 scheduled，状态路径不可依赖。
    // 连续失败自动禁用已原子收敛 paused，不再按 running 收尾覆盖。
    if (!autoDisabled && !pausedDuringRun) {
      await this.finalizeRunState(job.id, nextState);
    }
    // issue #2106：completed 会清空 nextRunAt，落库日志不得再记录未来退避时间
    if (nextState === 'completed') {
      nextRunAt = null;
    }
    return nextRunAt;
  }

  /**
   * 运行结束后的状态收尾（`running → scheduled/completed`）。
   * 走 `finishJobRun` 专用路径（不属于用户可见状态机）；未命中 running 说明状态
   * 已被其他写方接管（如用户暂停），只记日志、不覆盖。
   */
  private async finalizeRunState(
    jobId: string,
    nextState: 'scheduled' | 'completed'
  ): Promise<void> {
    const finished = await this.store.finishJobRun(jobId, nextState);
    if (!finished) {
      logger.warn(
        '[CronScheduler] 运行结束状态收尾未命中 running（保持现状态）',
        {
          jobId,
          nextState,
        }
      );
    }
  }

  /** 带超时的作业执行 */
  private async executeWithTimeout(job: CronJob): Promise<CronJobResult> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<CronJobResult>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(`作业执行超时 (${this.config.jobTimeoutMs}ms)`));
      }, this.config.jobTimeoutMs);
    });

    try {
      return await Promise.race([
        this.callbacks.executeJob(job),
        timeoutPromise,
      ]);
    } finally {
      // 2026-12-09（P2-1）：作业先完成时必须清理定时器，否则每次成功执行
      // 都会残留一个最长 5 分钟的 timer（拖住进程退出）。
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  /**
   * 计算下次运行时间
   * 基于 croner 库（对标 openclaw src/cron/schedule.ts）
   */
  private computeNextRun(job: CronJob): string | null {
    if (
      job.repeat.times !== null &&
      job.repeat.completed + 1 >= job.repeat.times
    ) {
      return null;
    }

    const nowMs = Date.now();

    switch (job.schedule.kind) {
      case 'once': {
        return null;
      }

      case 'interval': {
        const minutes = job.schedule.minutes || 30;
        const intervalMs = minutes * 60 * 1000;
        const anchor = job.schedule.anchorAt;
        if (
          typeof anchor === 'number' &&
          Number.isFinite(anchor) &&
          intervalMs > 0
        ) {
          // Phase 1 / Task 1-2：对齐创建时锚点，不按完成时刻漂移
          const elapsed = Math.max(0, nowMs - anchor);
          const nextIndex = Math.floor(elapsed / intervalMs) + 1;
          return new Date(anchor + nextIndex * intervalMs).toISOString();
        }
        const next = new Date(nowMs + intervalMs);
        return next.toISOString();
      }

      case 'rrule': {
        const rrule = job.schedule.rrule;
        if (!rrule) return null;
        return computeNextRruleRun(rrule, nowMs, job.schedule.tz, {
          anchorAt: job.schedule.anchorAt ?? nowMs,
          until: job.schedule.until,
        });
      }

      case 'cron': {
        const expr = job.schedule.expr;
        if (!expr) return null;
        let nextRunMs = nowMs;
        // 先计算 cron 原始下次运行时间
        const cronNextRun = computeNextCronRun(expr, nowMs, job.schedule.tz);
        if (!cronNextRun) return null;
        nextRunMs = new Date(cronNextRun).getTime();

        // 错峰执行：对整点表达式基于 jobId 哈希分配偏移
        const staggerWindowMs = resolveCronStaggerMs(
          expr,
          job.id,
          job.schedule.staggerMs as number | undefined
        );
        if (staggerWindowMs > 0) {
          const offset = resolveStaggerOffsetMs(job.id, staggerWindowMs);
          nextRunMs += offset;
        }

        return new Date(nextRunMs).toISOString();
      }

      default: {
        return null;
      }
    }
  }

  /** 标记作业为完成（使用状态守卫验证） */
  private async completeJob(jobId: string): Promise<void> {
    try {
      await this.store.updateJobState(jobId, 'completed');
      this.emitCalendarStateChange(jobId, 'completed');
      logger.info('[CronScheduler] 作业已标记完成', { jobId });
    } catch (error) {
      logger.error('[CronScheduler] 标记完成失败', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 获取调度器状态 */
  /** Task 1-3：当前投递限制（全局下限 / `new` 目标下限 / 手动冷却） */
  getDeliveryLimits(): CronDeliveryLimits {
    return {
      minDeliveryIntervalMs: this.config.minDeliveryIntervalMs,
      newTargetMinDeliveryIntervalMs:
        this.config.newTargetMinDeliveryIntervalMs,
      manualRunCooldownMs: this.config.minDeliveryIntervalMs,
    };
  }

  getStatus(): CronSchedulerStatus {
    return {
      running: this.running,
      lastTickAt: this.lastTickAt > 0 ? this.lastTickAt : undefined,
      activeJobs: this.activeJobs,
      totalJobs: this.totalJobs,
      pausedJobs: this.pausedJobs,
      completedJobs: this.completedJobs,
      failedJobs: this.failedJobs,
      // #2475：queuedJobs 表示容量延后的待执行数，不再复用运行中 pendingJobs
      queuedJobs: this.tickDeferred,
      deliveryLimits: this.getDeliveryLimits(),
      ...(this.catchUpSkipped > 0
        ? { catchUpSkipped: this.catchUpSkipped }
        : {}),
      ...(this.tickDeferred > 0 ? { tickDeferred: this.tickDeferred } : {}),
      ...(this.deliveryStats ? { deliveryQueue: this.deliveryStats } : {}),
      nextWakeAt: this.timer.getNextWakeMs() ?? undefined,
      uptimeMs: this.startTime > 0 ? Date.now() - this.startTime : 0,
      tick: this.tickSource.getStatus(),
    };
  }

  /** 等待所有正在执行的作业完成（用于测试和优雅关闭） */
  async waitForAllJobs(): Promise<void> {
    const jobs = Array.from(this.pendingJobs);
    if (jobs.length === 0) return;
    await Promise.allSettled(jobs);
  }

  /** 处理投递重试队列 */
  async processDeliveries(): Promise<number> {
    if (!this.deliveryQueue) return 0;

    let rawDbPath: unknown;
    try {
      rawDbPath =
        typeof this.deliveryQueue.getDbPath === 'function'
          ? this.deliveryQueue.getDbPath()
          : '';
    } catch {
      // @ignore-catch — 测试假队列未暴露路径时回退共享内存锁名
      rawDbPath = '';
    }
    const dbLockKey =
      typeof rawDbPath === 'string' && rawDbPath.trim() ? rawDbPath : 'memory';
    const lockHash = createHash('sha1')
      .update(dbLockKey)
      .digest('hex')
      .slice(0, 16);
    const { createCronLock } = await import('../CrossProcessLock');
    const lock = createCronLock(`delivery-retry-${lockHash}`);
    if (!lock.tryAcquire()) {
      return 0;
    }

    try {
      try {
        const recovered = await this.deliveryQueue.recoverStaleProcessing();
        if (recovered > 0) {
          logger.warning('[CronScheduler] 恢复超时投递占位', { recovered });
        }
      } catch (recoverErr) {
        logger.warn('[CronScheduler] 恢复超时投递占位失败', {
          error:
            recoverErr instanceof Error
              ? recoverErr.message
              : String(recoverErr),
        });
      }
      const processed = await this.deliveryQueue.processNext(
        async (entry: DeliveryQueueEntry) => {
          const job = await this.store.getJob(entry.jobId);
          if (!job) {
            logger.warning('[CronScheduler] 投递重试：作业已不存在', {
              jobId: entry.jobId,
            });
            return false;
          }

          if (!this.callbacks.dispatchDelivery) {
            logger.warning('[CronScheduler] 投递重试：未设置投递处理器');
            return false;
          }

          const payload = entry.payload;
          const runLogEntryId = payload.runLogEntryId;
          try {
            await this.dispatchDeliveryWithSpan(job, {
              success: payload.result.success,
              output: payload.result.output,
              finalResponse: payload.result.finalResponse,
              error: payload.result.error,
              durationMs: payload.result.durationMs,
            });
          } catch (dispatchErr) {
            const dispatchError =
              dispatchErr instanceof Error
                ? dispatchErr.message
                : String(dispatchErr);
            if (runLogEntryId && this.runLog) {
              try {
                await this.runLog.updateDeliveryStatus(
                  runLogEntryId,
                  'failed',
                  dispatchError
                );
              } catch (logErr) {
                logger.warning('[CronScheduler] 回写投递失败日志失败', {
                  jobId: entry.jobId,
                  runLogEntryId,
                  error:
                    logErr instanceof Error ? logErr.message : String(logErr),
                });
              }
            }
            await this.updateJobDeliveryError(entry.jobId, dispatchError);
            throw dispatchErr;
          }

          if (runLogEntryId && this.runLog) {
            try {
              await this.runLog.updateDeliveryStatus(runLogEntryId, 'ok');
            } catch (logErr) {
              logger.warning('[CronScheduler] 回写投递成功日志失败', {
                jobId: entry.jobId,
                runLogEntryId,
                error:
                  logErr instanceof Error ? logErr.message : String(logErr),
              });
            }
          }
          await this.updateJobDeliveryError(entry.jobId, null);

          return true;
        }
      );
      if (processed > 0) {
        try {
          await this.deliveryQueue.pruneFinished();
        } catch (pruneErr) {
          logger.warn('[CronScheduler] 清理投递队列历史失败', {
            error:
              pruneErr instanceof Error ? pruneErr.message : String(pruneErr),
          });
        }
      }
      return processed;
    } finally {
      lock.release();
    }
  }

  /** 回写任务最近投递错误（仅告警，不阻断投递/队列状态机） */
  private async updateJobDeliveryError(
    jobId: string,
    deliveryError: string | null
  ): Promise<void> {
    try {
      if (typeof this.store.updateDeliveryError === 'function') {
        await this.store.updateDeliveryError(jobId, deliveryError);
      }
    } catch (err) {
      logger.warn('[CronScheduler] 更新任务投递错误失败', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Task 3-2：投递 OTel span（不改变投递语义/错误传播） */
  private async dispatchDeliveryWithSpan(
    job: CronJob,
    result: CronJobResult
  ): Promise<void> {
    const dispatch = this.callbacks.dispatchDelivery;
    if (!dispatch) return;
    const startedAt = Date.now();
    await getOTelTracing().withSpan(
      'task.cron.delivery',
      {
        'task.id': job.id,
        'task.target': job.target?.kind ?? 'legacy',
        'task.deliver': job.deliver ?? 'local',
      },
      async (span) => {
        await dispatch(job, result);
        span?.setAttribute('task.success', result.success);
        span?.setAttribute('task.duration_ms', Date.now() - startedAt);
      }
    );
  }

  /** 获取运行状态 */
  isRunning(): boolean {
    return this.running;
  }
}
