/**
 * 全局 CronScheduler 单例
 * 保证整个进程只有一份调度器实例，HTTP handler 和守护进程共享
 */

import { CronScheduler } from './CronScheduler';
import { CronJobStore } from './CronJobStore';
import { CronRunLog } from './CronRunLog';
import { CronAlertService } from './CronAlertService';
import { runInCronOwnerScope } from '@openliri/infra/utils/cronOwnership';
import { applySelfWakeCronWire } from '../selfwake/cronBridge';
import type { CronJob, CronJobResult } from './types';
import type { SchedulerCallbacks } from './CronScheduler';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// P1-4（2026-12-03）：循环持续失败 → 结构化 attention（有归属会话时进收件箱）
import {
  inboxManager,
  type InboxSubmitInput,
} from '@openliri/service/runtime/InboxManager';

const logger = getLogger('tasks:cron:globalScheduler');

/**
 * P1-4：把「定时任务连续失败」变成一件**需要用户决定的事**。
 *
 * 无归属会话（`sessionKey` 缺失）时无处投递 ⇒ 静默跳过（告警日志仍由调用方写）。
 * `submit` 可注入：单测不必触碰真实 Inbox/SQLite，生产默认走全局 `inboxManager`。
 */
export function notifyCronFailureAttention(
  job: CronJob,
  reason: string,
  submit: (item: InboxSubmitInput, sessionId: string) => Promise<unknown> = (
    item,
    sessionId
  ) => inboxManager.submit(item, sessionId)
): void {
  if (!job.sessionKey) return;
  void submit(
    {
      sessionId: job.sessionKey,
      type: 'question',
      title: `定时任务连续失败：${job.name}`,
      message: reason,
      offlineCapable: false,
      source: 'cron',
      options: ['重试', '禁用'],
      attention: {
        question: '该定时任务连续失败，是否重试或禁用？',
        ticketId: job.id,
      },
    },
    job.sessionKey
  ).catch((err: unknown) => {
    handleError(err, {
      module: 'tasks:cron:alert',
      action: 'submitAttention',
      context: { jobId: job.id },
    });
  });
}

let instance: CronScheduler | null = null;
let store: CronJobStore | null = null;
let runLog: CronRunLog | null = null;
let activeDeliveryQueue: any = null;
let initialized = false;
let ensureInFlight: Promise<CronScheduler> | null = null;
let storeInFlight: Promise<CronJobStore> | null = null;

/** 获取或初始化调度器存储 */
async function getStore(): Promise<CronJobStore> {
  if (store) return store;
  if (storeInFlight) return storeInFlight;
  const promise = (async (): Promise<CronJobStore> => {
    const { resolveDbPath } = await import('@openliri/infra/environment');
    // #2147：init 成功后才写入模块缓存；失败关闭并允许下次重试
    const next = new CronJobStore(resolveDbPath());
    try {
      await next.init();
    } catch (err) {
      await next.close().catch(() => {});
      throw err;
    }
    store = next;
    return next;
  })();
  storeInFlight = promise;
  try {
    return await promise;
  } finally {
    if (storeInFlight === promise) storeInFlight = null;
  }
}

/** 默认的作业执行器 */
function defaultExecutor(job: CronJob): Promise<CronJobResult> {
  const output = job.prompt || `作业 "${job.name}" 执行完成（无具体指令）`;
  return Promise.resolve({
    success: true,
    output,
    finalResponse: output,
    durationMs: 0,
  });
}

/**
 * 确保全局调度器已启动（幂等）
 * 在应用启动时调用一次，后续调用无副作用
 */
function readCronPositiveNumber(envKey: string, fallback: number): number {
  try {
    // 惰性 require 避免 config barrel 在模块加载期形成 tasks 循环依赖
    const { configManager } =
      require('@openliri/infra/config') as typeof import('@openliri/infra/config');
    const raw = configManager.env(envKey);
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    // @ignore-catch — config 未启用/读取失败时回退默认调度配置
    return fallback;
  }
}

export async function ensureGlobalCronSchedulerStarted(
  callbacks?: Partial<SchedulerCallbacks>,
  deliveryQueue?: any
): Promise<CronScheduler> {
  if (instance) {
    // #2149：已有调度器时，额外传入且未被使用的 DeliveryQueue 立即关闭避免泄漏
    if (
      deliveryQueue &&
      deliveryQueue !== activeDeliveryQueue &&
      typeof deliveryQueue.close === 'function'
    ) {
      try {
        await deliveryQueue.close();
      } catch {
        // ignore close failure
      }
    }
    return instance;
  }
  if (ensureInFlight) {
    // issue #2072：并发 ensure 共享同一次启动，额外传入的 DeliveryQueue 关闭避免泄漏
    const existing = await ensureInFlight;
    if (
      deliveryQueue &&
      deliveryQueue !== activeDeliveryQueue &&
      typeof deliveryQueue.close === 'function'
    ) {
      try {
        await deliveryQueue.close();
      } catch {
        // ignore close failure
      }
    }
    return existing;
  }
  const run = (async (): Promise<CronScheduler> => {
    const s = await getStore();

    // 使用与 CronJobStore 相同的 db 路径
    const { resolveDbPath } = await import('@openliri/infra/environment');
    const rl = new CronRunLog(resolveDbPath());
    try {
      await rl.init();
    } catch (initErr) {
      // #2147：runLog 初始化失败时关闭已打开的 store/runLog 并清理状态，允许重试
      await rl.close().catch(() => {});
      await s.close().catch(() => {});
      store = null;
      throw initErr;
    }
    runLog = rl;

    // P1-4（2026-12-03）：告警不只写日志 —— 有归属会话时提交结构化 attention，
    // 让用户能看到「哪个任务连续失败、要不要重试/禁用」。
    const alertService = new CronAlertService((job, reason, count) => {
      logger.warn('Cron 告警', {
        jobName: job.name,
        reason,
        consecutiveErrors: count,
      });
      notifyCronFailureAttention(job, reason);
    });

    const minDeliveryIntervalMs = readCronPositiveNumber(
      'CRON_MIN_DELIVERY_INTERVAL_MS',
      60_000
    );
    const schedulerConfig = {
      checkIntervalMs: undefined, // CronTimer 自己管理
      maxParallelJobs: readCronPositiveNumber('CRON_MAX_PARALLEL_JOBS', 3),
      jobTimeoutMs: readCronPositiveNumber('CRON_JOB_TIMEOUT_MS', 5 * 60_000),
      minDeliveryIntervalMs,
      newTargetMinDeliveryIntervalMs: readCronPositiveNumber(
        'CRON_NEW_TARGET_MIN_DELIVERY_INTERVAL_MS',
        minDeliveryIntervalMs
      ),
      enableLock: false,
    };
    const baseExecutor = callbacks?.executeJob ?? defaultExecutor;

    const scheduler = new CronScheduler(
      s,
      {
        // 多租户 P3：租户作业在**归属者身份作用域**内执行 —— 工具 cwd（P3）、存储（P1）、
        // 事件投递（P2）才都落到作业归属者名下；无归属（本地作业 / 历史数据）⇒ 原样执行。
        executeJob: (job: CronJob) =>
          runInCronOwnerScope(job, () => baseExecutor(job)),
        dispatchDelivery: callbacks?.dispatchDelivery,
        // P35：作业生命周期钩子（Trigger→Ticket 流水线；未注入 ⇒ 零行为变更）
        onJobStart: callbacks?.onJobStart,
        onJobEnd: callbacks?.onJobEnd,
      },
      schedulerConfig,
      deliveryQueue,
      rl,
      alertService
    );
    instance = scheduler;
    activeDeliveryQueue = deliveryQueue ?? null;

    try {
      await scheduler.start();
    } catch (err) {
      scheduler.stop();
      instance = null;
      if (
        activeDeliveryQueue &&
        typeof activeDeliveryQueue.close === 'function'
      ) {
        try {
          await activeDeliveryQueue.close();
        } catch {
          // ignore close failure
        }
      }
      activeDeliveryQueue = null;
      try {
        await rl.close();
      } catch (closeErr) {
        logger.warn('CronRunLog 关闭失败（启动清理）', {
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
      runLog = null;
      try {
        await s.close();
      } catch (closeErr) {
        logger.warn('CronJobStore 关闭失败（启动清理）', {
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
      store = null;
      throw err;
    }
    initialized = true;
    // A（2026-11-19 真机根因）：CG3 自唤醒的"到期扫描"挂在统一 tick 源上，而 `startCg3` 在
    // 初始化管线里执行、**早于**本调度器启动 ⇒ 彼时接线必失败且无重试 ⇒ 过期 `pending` 自唤醒
    // 永不被 `fire()`，前端「⏳ 等待中」常驻（任务早已完成也照样显示）。这里在启动成功后补接
    // （经 `selfwake/cronBridge` 注册槽，避免与 `Cg3Bootstrap` 形成静态环；幂等由接线方保证）。
    try {
      await applySelfWakeCronWire();
    } catch (err) {
      logger.warn('CG3 自唤醒接线失败（cron 本体不受影响）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return instance;
  })();
  ensureInFlight = run;
  try {
    return await run;
  } finally {
    if (ensureInFlight === run) ensureInFlight = null;
  }
}

/** 唤醒全局调度器（新作业创建后调用） */
export function wakeGlobalCronScheduler(): void {
  if (instance) {
    instance.wake();
  }
}

/** 获取全局调度器（可能为 null 如果未启动） */
export function getGlobalCronScheduler(): CronScheduler | null {
  return instance;
}

/** 已否已初始化 */
export function isGlobalCronSchedulerStarted(): boolean {
  return initialized && instance !== null;
}

/** 停止全局调度器 */
export async function stopGlobalCronScheduler(): Promise<void> {
  if (instance) {
    instance.stop();
    instance = null;
  }
  if (runLog) {
    try {
      await runLog.close();
    } catch (err) {
      logger.warn('CronRunLog 关闭失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    runLog = null;
  }
  if (store) {
    try {
      await store.close();
    } finally {
      store = null;
    }
  }
  if (activeDeliveryQueue && typeof activeDeliveryQueue.close === 'function') {
    try {
      await activeDeliveryQueue.close();
    } catch (err) {
      logger.warn('DeliveryQueue 关闭失败', { error: err });
    }
  }
  activeDeliveryQueue = null;
  initialized = false;
}
