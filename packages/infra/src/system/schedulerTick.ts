/**
 * SchedulerTick —— 统一 due 驱动源（P3-1，2026-12-03）
 *
 * 方案：`dev_docs/20261203/Agent与循环优化方案-20261203.md` §5 P3-1。
 *
 * 背景：cron / selfWake / KnowledgeCompile 此前各自持有周期定时器
 * （`CronTimer` / `SafeInterval`），同一个进程里存在多个 due 驱动源：
 * 观测不到「谁在驱动」，停机语义也不一致。
 *
 * 本类只做一件事：**把周期扫描登记到一个驱动的 tick 上**。
 * 驱动由 `CronScheduler` 的 tick 提供（`CronTimer` 最长 60s 必醒），
 * 让「何时检查」只有一个来源；各监听器仍各自保留自己的最小间隔，
 * 由 `minIntervalMs` 在 tick 内做门控。
 *
 * 纪律：
 * - **fail-open**：单个监听器失败只记状态与日志，不影响其它监听器与 tick；
 * - **不重入**：同一监听器上一次未结束时，本次 tick 跳过它；
 * - **可观测**：`getStatus()` 给出每个监听器的最近执行时间 / 耗时 / 错误。
 */

import { handleError } from '@openliri/kernel/errorHandler';
import { getLogger } from '@openliri/kernel/loggerFacade';

const logger = getLogger('system:schedulerTick');

export interface SchedulerTickRegisterOptions {
  /** 最小执行间隔（毫秒）。缺省 = 每次 tick 都执行 */
  minIntervalMs?: number;
}

/** 单个监听器的可观测状态（可 JSON 序列化） */
export interface SchedulerTickEntryStatus {
  name: string;
  /** 最近一次实际执行开始时间；从未执行则缺省 */
  lastRunAt?: number;
  lastDurationMs?: number;
  lastError?: string;
}

/** 统一 due 驱动源的可观测状态（可 JSON 序列化） */
export interface SchedulerTickStatus {
  /** 最近一次 tick 时间 */
  lastRunAt?: number;
  listeners: SchedulerTickEntryStatus[];
}

interface TickListener {
  name: string;
  run: () => void | Promise<void>;
  minIntervalMs: number;
  /** 下一次允许执行的时间戳（0 = 立即允许） */
  nextDueAt: number;
  running: boolean;
  lastRunAt?: number;
  lastDurationMs?: number;
  lastError?: string;
}

export class SchedulerTick {
  private readonly listeners = new Map<string, TickListener>();
  private lastRunAt?: number;

  /**
   * 登记一个周期监听器。
   *
   * @returns 注销函数（幂等）
   * @throws 名称重复（防止同一能力被重复登记导致重复执行）
   */
  register(
    name: string,
    run: () => void | Promise<void>,
    options?: SchedulerTickRegisterOptions,
  ): () => void {
    if (this.listeners.has(name)) {
      throw new Error(`SchedulerTick 监听器重名: ${name}`);
    }
    const minIntervalMs = Math.max(0, options?.minIntervalMs ?? 0);
    const listener: TickListener = {
      name,
      run,
      minIntervalMs,
      // 最小间隔从登记时刻起算：首个周期不被立即触发（与既有 period timer 语义一致）
      nextDueAt: minIntervalMs > 0 ? Date.now() + minIntervalMs : 0,
      running: false,
    };
    this.listeners.set(name, listener);
    return () => {
      if (this.listeners.get(name) === listener) {
        this.listeners.delete(name);
      }
    };
  }

  /** 当前登记的监听器数量（诊断/测试用） */
  get size(): number {
    return this.listeners.size;
  }

  /**
   * 驱动一次 tick：执行所有已到期的监听器。
   *
   * 单个监听器失败被吞掉并记录（fail-open）；返回的 Promise 在所有本轮启动的
   * 监听器结束后 resolve，便于测试断言。
   */
  async run(now: number = Date.now()): Promise<void> {
    this.lastRunAt = now;
    const started: Promise<void>[] = [];

    for (const listener of this.listeners.values()) {
      if (listener.running || listener.nextDueAt > now) continue;

      listener.running = true;
      const startedAt = Date.now();
      const task = Promise.resolve()
        .then(() => listener.run())
        .then(() => {
          listener.lastRunAt = startedAt;
          listener.lastDurationMs = Date.now() - startedAt;
          listener.lastError = undefined;
        })
        .catch(async (error: unknown) => {
          listener.lastRunAt = startedAt;
          listener.lastDurationMs = Date.now() - startedAt;
          listener.lastError = String(error);
          logger.error('SchedulerTick 监听器失败', {
            name: listener.name,
            error: String(error),
          });
          await handleError(error, {
            module: 'system:schedulerTick',
            action: listener.name,
          });
        })
        .finally(() => {
          listener.running = false;
          listener.nextDueAt = Date.now() + listener.minIntervalMs;
        });
      started.push(task);
    }

    if (started.length > 0) {
      await Promise.allSettled(started);
    }
  }

  /** 可观测状态（按登记顺序） */
  getStatus(): SchedulerTickStatus {
    return {
      ...(this.lastRunAt !== undefined ? { lastRunAt: this.lastRunAt } : {}),
      listeners: Array.from(this.listeners.values()).map((listener) => ({
        name: listener.name,
        ...(listener.lastRunAt !== undefined
          ? { lastRunAt: listener.lastRunAt }
          : {}),
        ...(listener.lastDurationMs !== undefined
          ? { lastDurationMs: listener.lastDurationMs }
          : {}),
        ...(listener.lastError !== undefined
          ? { lastError: listener.lastError }
          : {}),
      })),
    };
  }
}

let globalTick: SchedulerTick | null = null;

/**
 * 进程级统一 due 驱动源。
 *
 * 监听器可早于 cron 启动登记（登记只入表，真正的驱动来自 `CronScheduler.tick()`）。
 */
export function getGlobalSchedulerTick(): SchedulerTick {
  globalTick ??= new SchedulerTick();
  return globalTick;
}
