/**
 * KnowledgeCompileScheduler - 定时编译调度器
 * 对标 cron 定时任务模式，实现知识库 raw/ 目录的自动检测与编译
 *
 * 职责：
 *   1. 定时检查 raw/ 目录是否有新文件
 *   2. 调用 KnowledgeCompiler 执行编译
 *   3. 提供手动触发和自动调度两种模式
 */
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { recordBackgroundTask } from '@openliri/infra/monitoring';
// P1-1（2026-12-03）：知识编译循环落 loop_runs（失败分类复用统一口径）
import { getLoopRunStore } from '@openliri/infra/system/loopRuns';
import { classifyFailure } from '@openliri/infra/system/retry';
import type { CompileResult } from './KnowledgeCompiler';
import { sleepMonitor, SLEEP_EVENTS } from '@openliri/kernel';
import { globalEventBus } from '@openliri/kernel/events/EventBus';
import type { EventSubscription } from '@openliri/kernel/events/EventBus';
import type { SchedulerLifecycle } from '@shared/types/scheduler-lifecycle';
// P3-1（2026-12-03）：周期扫描改由统一 due 源（CronScheduler.tick）驱动
import {
  getGlobalSchedulerTick,
  type SchedulerTick,
} from '@openliri/infra/system/schedulerTick';
import {
  isLoopShadowObserve,
  recordLoopShadow,
} from '@openliri/infra/system/loopShadow';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { TransitionRules } from '@openliri/infra/state/engine/types';

const logger = getLogger('knowledge:knowledgeCompileScheduler');

export interface SchedulerConfig {
  /** 定时检查间隔（毫秒），默认 5 分钟 */
  intervalMs: number;
  /** 文件变更后延迟编译时间（毫秒），默认 30 秒 */
  delayMs: number;
  /** 是否在启动时立即执行一次编译 */
  runOnStart: boolean;
}

const DEFAULT_CONFIG: SchedulerConfig = {
  intervalMs: 5 * 60 * 1000,
  delayMs: 30 * 1000,
  runOnStart: true,
};

/**
 * 编译调度器状态
 */
export type SchedulerState = 'idle' | 'running' | 'waiting' | 'stopped';

/** 编译调度器状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const KNOWLEDGE_SCHEDULER_TRANSITIONS: TransitionRules<SchedulerState> =
  {
    idle: ['running', 'waiting', 'stopped'],
    running: ['waiting', 'idle', 'stopped'],
    waiting: ['running', 'idle', 'stopped'],
    stopped: ['idle', 'running', 'waiting'],
  };

let knowledgeSchedulerSeq = 0;

/**
 * 定时编译调度器
 */
export class KnowledgeCompileScheduler implements SchedulerLifecycle {
  private config: SchedulerConfig;
  /** 统一 due 源上的注销句柄（null = 未启动） */
  private tickUnsubscribe: (() => void) | null = null;
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly machine: StateMachine<SchedulerState>;
  private readonly registryId: string;
  private compileFn: (force?: boolean) => Promise<CompileResult>;
  private sleepSubs: EventSubscription[] = [];
  private readonly tickSource: SchedulerTick;

  constructor(
    compileFn: (force?: boolean) => Promise<CompileResult>,
    config?: Partial<SchedulerConfig>,
    tickSource: SchedulerTick = getGlobalSchedulerTick()
  ) {
    this.compileFn = compileFn;
    const rawConfig =
      config && typeof config === 'object'
        ? (config as Partial<SchedulerConfig>)
        : {};
    const interval = Number(rawConfig.intervalMs ?? DEFAULT_CONFIG.intervalMs);
    const delay = Number(rawConfig.delayMs ?? DEFAULT_CONFIG.delayMs);
    this.config = {
      intervalMs:
        Number.isFinite(interval) && interval > 0
          ? Math.floor(interval)
          : DEFAULT_CONFIG.intervalMs,
      delayMs:
        Number.isFinite(delay) && delay >= 0
          ? Math.floor(delay)
          : DEFAULT_CONFIG.delayMs,
      runOnStart:
        typeof rawConfig.runOnStart === 'boolean'
          ? rawConfig.runOnStart
          : DEFAULT_CONFIG.runOnStart,
    };
    this.tickSource = tickSource;
    this.registryId = `knowledge:scheduler:${++knowledgeSchedulerSeq}`;
    this.machine = new StateMachine<SchedulerState>({
      initialState: 'stopped',
      rules: KNOWLEDGE_SCHEDULER_TRANSITIONS,
      contextId: this.registryId,
    });
    StateMachineRegistry.getInstance().register(
      this.registryId,
      this.machine as unknown as StateMachine<string>
    );
  }

  /** 获取状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(): StateMachine<SchedulerState> {
    const registry = StateMachineRegistry.getInstance();
    if (
      registry.find(this.registryId) !==
      (this.machine as unknown as StateMachine<string>)
    ) {
      registry.register(
        this.registryId,
        this.machine as unknown as StateMachine<string>
      );
    }
    return this.machine;
  }

  private get state(): SchedulerState {
    return this.getStateMachine().getState();
  }

  private set state(next: SchedulerState) {
    this.getStateMachine().transition(next, 'scheduler-state');
  }

  /**
   * 获取调度器当前状态
   */
  getState(): SchedulerState {
    return this.state;
  }

  /**
   * 是否处于已启动状态（`SchedulerLifecycle` 契约；T1-1）
   *
   * 判据取「已登记到统一 due 源」—— 与 `start()` 自身的「已启动则 no-op」守卫
   * 为**同一判据**。
   */
  isRunning(): boolean {
    return this.tickUnsubscribe !== null;
  }

  /**
   * 启动调度器
   */
  start(): void {
    if (this.tickUnsubscribe) {
      logger.warning('KnowledgeCompileScheduler 已经启动');
      return;
    }

    this.state = 'idle';
    logger.info('KnowledgeCompileScheduler 已启动', {
      intervalMs: this.config.intervalMs,
      runOnStart: this.config.runOnStart,
    });

    if (this.config.runOnStart) {
      this.scheduleCompile();
    }

    // 周期检查登记到统一 due 源（驱动来自 CronScheduler.tick；最长 60s 一次）
    this.tickUnsubscribe = this.tickSource.register(
      'knowledge:compile',
      () => {
        // P3-3：影子模式 —— 只记录不编译（默认关；文件变更触发不受影响）
        if (isLoopShadowObserve()) {
          void recordLoopShadow({
            at: Date.now(),
            loopType: 'knowledge_compile',
            loopKey: 'knowledge-compile',
            triggerKind: 'schedule',
            detail: { intervalMs: this.config.intervalMs },
          });
          return;
        }
        // P2 休眠检测：暂停期间跳过编译检查（避免唤醒后资源尖峰）
        const tick = sleepMonitor.detectTick(this.config.intervalMs);
        if (tick !== 'normal') {
          if (tick === 'detected') {
            logger.warn('检测到系统休眠，跳过本次编译检查（等待用户决策）');
          }
          return;
        }
        this.scheduleCompile();
      },
      { minIntervalMs: this.config.intervalMs }
    );

    // P2 休眠恢复：用户选择"继续"（resolve(true)）→ 补一次编译检查
    this.sleepSubs.push(
      globalEventBus.subscribe(SLEEP_EVENTS.RESOLVED, (data) => {
        const d = data as { runMissed?: boolean };
        if (d?.runMissed === true) {
          logger.info('系统休眠恢复，用户选择继续，补执行编译检查');
          this.scheduleCompile();
        }
      })
    );
  }

  /**
   * 停止调度器
   */
  stop(): void {
    if (this.tickUnsubscribe) {
      this.tickUnsubscribe();
      this.tickUnsubscribe = null;
    }
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    for (const sub of this.sleepSubs) {
      sub.unsubscribe();
    }
    this.sleepSubs = [];
    this.state = 'stopped';
    logger.info('KnowledgeCompileScheduler 已停止');
  }

  /**
   * 通知有文件变更，延迟后触发编译
   */
  notifyFileChanged(): void {
    if (this.state === 'stopped') return;
    if (this.state === 'running') {
      this.recordSkipped('already_running');
      return;
    }

    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
    }

    this.state = 'waiting';
    this.delayTimer = setTimeout(() => {
      this.executeCompile();
    }, this.config.delayMs);
    (this.delayTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** 记录跳过后台任务事件（R08-002：skip 必须带原因） */
  private recordSkipped(reason: string): void {
    logger.warn('定时编译跳过', { reason });
    recordBackgroundTask({
      task: 'knowledge-compile',
      phase: 'skip',
      startedAt: Date.now(),
      status: reason,
    });
  }

  /**
   * 安排一次编译（忽略当前是否正在运行）
   */
  private scheduleCompile(): void {
    if (this.state === 'running') {
      this.recordSkipped('already_running');
      return;
    }
    this.executeCompile();
  }

  /**
   * 执行编译
   */
  private async executeCompile(): Promise<void> {
    if (this.state === 'running') {
      this.recordSkipped('already_running');
      return;
    }

    this.state = 'running';
    const startedAt = Date.now();
    try {
      const result = await this.compileFn(false);
      // issue #2633：无实际编译/错误时（全量跳过）不写 background start/complete 噪声
      const hasActivity = result.compiled > 0 || result.errors.length > 0;
      if (hasActivity) {
        recordBackgroundTask({
          task: 'knowledge-compile',
          phase: 'start',
          startedAt,
        });
        recordBackgroundTask({
          task: 'knowledge-compile',
          phase: 'complete',
          startedAt,
          endedAt: Date.now(),
          durationMs: Date.now() - startedAt,
          status: `compiled:${result.compiled}, skipped:${result.skipped}, errors:${result.errors.length}`,
          metadata: {
            totalFound: result.totalFound,
            compiled: result.compiled,
            skipped: result.skipped,
            errors: result.errors.length,
          },
        });
        logger.info('定时编译完成', {
          compiled: result.compiled,
          skipped: result.skipped,
          errors: result.errors.length,
          totalFound: result.totalFound,
        });
        void getLoopRunStore().record({
          loopType: 'knowledge_compile',
          loopKey: 'knowledge-compile',
          stopReason: 'loop_completed',
          triggerKind: 'schedule',
          startedAt,
          endedAt: Date.now(),
          metadata: {
            totalFound: result.totalFound,
            compiled: result.compiled,
            skipped: result.skipped,
            errors: result.errors.length,
          },
        });
      } else {
        logger.debug('定时编译无变更（跳过扫描记录）', {
          skipped: result.skipped,
          totalFound: result.totalFound,
        });
      }
    } catch (err) {
      recordBackgroundTask({
        task: 'knowledge-compile',
        phase: 'fail',
        startedAt,
        endedAt: Date.now(),
        durationMs: Date.now() - startedAt,
        status: err instanceof Error ? err.message : String(err),
      });
      void getLoopRunStore().record({
        loopType: 'knowledge_compile',
        loopKey: 'knowledge-compile',
        stopReason: 'loop_error',
        triggerKind: 'schedule',
        startedAt,
        endedAt: Date.now(),
        metadata: {
          failureClass: classifyFailure(err),
          error: err instanceof Error ? err.message : String(err),
        },
      });
      await handleError(err, {
        module: 'knowledge:scheduler',
        action: 'compile',
      });
    } finally {
      if (this.getState() !== 'stopped') {
        this.state = 'idle';
      }
    }
  }
}

export default KnowledgeCompileScheduler;
