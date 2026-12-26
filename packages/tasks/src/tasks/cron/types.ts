/**
 * Cron 调度系统类型定义
 */

/** 调度种类 */
export type ScheduleKind = 'once' | 'interval' | 'cron' | 'rrule';

/** 解析后的调度信息 */
export interface CronSchedule {
  kind: ScheduleKind;
  display: string;
  /** 仅 kind='once' 时有效：ISO 时间戳 */
  runAt?: string;
  /** 仅 kind='interval' 时有效：间隔分钟数 */
  minutes?: number;
  /** P0-2（2026-12-26）：固定间隔锚点（毫秒时间戳），用于避免按完成时刻漂移 */
  anchorAt?: number;
  /** 仅 kind='cron' 时有效：cron 表达式 */
  expr?: string;
  /** 仅 kind='rrule' 时有效：RFC 5545 RRULE 子集文本 */
  rrule?: string;
  /** 仅 kind='rrule' 时有效：UNTIL 终止时间（ISO UTC） */
  until?: string;
  /** 时区（仅 kind='cron' 时有效），如 Asia/Shanghai */
  tz?: string;
  /** 错峰窗口（毫秒），覆盖默认整点 5 分钟窗口 */
  staggerMs?: number;
}

/** 重复策略 */
export interface CronRepeat {
  /** 总执行次数（null 表示无限） */
  times: number | null;
  /** 已完成次数 */
  completed: number;
}

/** 任务来源信息（用于 origin 交付） */
export interface CronOrigin {
  platform: string;
  chatId: string;
  chatName?: string;
  threadId?: string;
}

/** Cron 作业状态 */
export type CronJobState =
  | 'scheduled'
  | 'running'
  | 'completed'
  | 'paused'
  | 'failed';

/**
 * 状态取值单一事实源（2026-12-09，P1-3）。
 *
 * SQL / 状态目录 / 状态字面量门禁统一引用本对象，避免 `'running'` 等裸字面量
 * 在多个文件重复出现（`stateMachineCatalog` 以本文件的转移表为 `verifyRef`）。
 */
export const CRON_JOB_STATE = {
  scheduled: 'scheduled',
  running: 'running',
  completed: 'completed',
  paused: 'paused',
  failed: 'failed',
} as const satisfies Record<CronJobState, CronJobState>;

/** 运行结束可落入的状态：等待下次（scheduled）或重复达标（completed） */
export type CronRunEndState =
  | typeof CRON_JOB_STATE.scheduled
  | typeof CRON_JOB_STATE.completed;

/**
 * 合法状态转移表
 * key: 当前状态, value: 允许转移到的目标状态集合
 */
export const CRON_JOB_STATE_TRANSITIONS: Record<CronJobState, CronJobState[]> =
  {
    scheduled: ['running', 'paused', 'completed', 'failed'],
    running: ['completed', 'failed', 'paused'],
    paused: ['scheduled', 'completed', 'failed'],
    completed: [],
    failed: ['scheduled', 'paused', 'completed'],
  };

/** 判断是否为终止状态 */
export function isTerminalCronState(state: CronJobState): boolean {
  return state === 'completed';
}

/** 判断状态转移是否合法 */
export function isValidCronTransition(
  from: CronJobState,
  to: CronJobState
): boolean {
  return CRON_JOB_STATE_TRANSITIONS[from]?.includes(to) ?? false;
}

/** 验证状态转移，非法时抛出错误 */
export function validateCronTransition(
  from: CronJobState,
  to: CronJobState
): void {
  if (!isValidCronTransition(from, to)) {
    throw new Error(
      `非法状态转移: ${from} → ${to}，允许的目标: [${CRON_JOB_STATE_TRANSITIONS[from]?.join(', ') ?? '无'}]`
    );
  }
}

/** Cron 作业运行状态 */
export type CronRunStatus = 'ok' | 'failed';

/**
 * 执行目标（Phase 1 / Task 1-1）：
 * - session：复用已有会话（向会话输入队列投递 follow-up）；
 * - new_once：首次投递创建确定性会话并复用；
 * - new：每次投递新建会话。
 */
export type CronTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'new_once'; workspaceId?: string; workspacePath?: string }
  | { kind: 'new'; workspaceId?: string; workspacePath?: string };

/** Cron 作业 */
export interface CronJob {
  id: string;
  name: string;
  prompt?: string;
  skills: string[];
  skill?: string;
  schedule: CronSchedule;
  scheduleDisplay?: string;
  repeat: CronRepeat;
  enabled: boolean;
  state: CronJobState;
  pausedAt?: number;
  pausedReason?: string;
  createdAt: string;
  /** 最近一次持久化修改时间（毫秒；乐观并发 revision，Phase 2 / Task 2-1） */
  updatedAt?: number;
  nextRunAt?: string;
  runningAtMs?: number;
  /** P1-8（2026-08-31）：执行期心跳时间戳（长任务续租，防误判卡死） */
  heartbeatAt?: number;
  lastRunAt?: string;
  /** 上次运行耗时（毫秒；Task 0-2 由 CronRunLog/运行结果回写，供 UI/状态如实展示） */
  lastDurationMs?: number;
  lastStatus?: CronRunStatus;
  lastError?: string;
  lastDeliveryError?: string;
  /** 连续执行错误计数（成功时重置） */
  consecutiveErrors?: number;
  /** 连续跳过计数 */
  consecutiveSkipped?: number;
  /** 调度计算错误计数（超阈值自动禁用） */
  scheduleErrorCount?: number;
  /** 最大连续错误数（默认 10） */
  maxConsecutiveErrors?: number;
  deliver: string;
  origin?: CronOrigin;
  /** 投递目标平台 */
  enabledToolsets?: string[];
  workdir?: string;
  /** per-job 模型覆盖 */
  model?: string;
  provider?: string;
  baseUrl?: string;
  /** 数据采集脚本路径 */
  script?: string;
  /** 无 Agent 模式（脚本输出直投） */
  noAgent?: boolean;
  /**
   * P2-1（2026-12-03）：按 Agent 角色执行。
   *
   * 配置后作业经 `AgentTool` 执行（角色提示词 / 工具面 / 模型来自 agent 目录）；
   * 缺省 = 保持纯模型路径。与 `noAgent` 互斥：`noAgent` 优先（脚本直投不执行模型）。
   */
  agentId?: string;
  /** 前置任务 ID 列表 */
  contextFrom?: string[];
  /** 归属用户/Agent Key */
  ownerKey?: string;
  /** 归属会话 Key */
  sessionKey?: string;
  /** 静默模式：完成时不发送通知 */
  silent?: boolean;
  /** 执行目标（缺省 = 历史任务沿用旧执行路径；CronService 创建默认 new_once） */
  target?: CronTarget;
}

/** 调度锁 */
export interface CronLock {
  pid: number;
  identity: string;
  acquiredAt: number;
}

/** 调度器配置 */
export interface CronSchedulerConfig {
  /** 检查间隔（毫秒） */
  checkIntervalMs?: number;
  /** 最大并行作业数 */
  maxParallelJobs?: number;
  /** 任务超时时间（毫秒） */
  jobTimeoutMs?: number;
  /** 投递重试队列自动处理间隔（毫秒；默认 5000，Task 0-2） */
  deliveryRetryIntervalMs?: number;
  /** 手动立即执行最小间隔（毫秒；默认 60000，Phase 1 / Task 1-3） */
  minDeliveryIntervalMs?: number;
  /** `new` 目标最小投递间隔（毫秒；可配置高于全局下限，默认沿用 minDeliveryIntervalMs） */
  newTargetMinDeliveryIntervalMs?: number;
  /** 是否启用文件锁 */
  enableLock?: boolean;
  /** 锁身份标识 */
  lockIdentity?: string;
  /** 工作目录 */
  workdir?: string;
}

/** Task 1-3：投递限制（deliveryLimits() 暴露给 API/UI） */
export interface CronDeliveryLimits {
  minDeliveryIntervalMs: number;
  newTargetMinDeliveryIntervalMs: number;
  manualRunCooldownMs: number;
}

export const DEFAULT_CRON_DELIVERY_LIMITS: CronDeliveryLimits = {
  minDeliveryIntervalMs: 60_000,
  newTargetMinDeliveryIntervalMs: 60_000,
  manualRunCooldownMs: 60_000,
};

/** 作业执行结果 */
export interface CronJobResult {
  success: boolean;
  output: string;
  finalResponse: string;
  error?: string;
  /** Task 2-1：结构化错误码（cron/execution-pending、cron/target-archived 等） */
  code?: string;
  durationMs: number;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** 本轮实际计费（USD，来自 `UsageTracker.addCost`；写入 Ticket 的 budgetUsedUsd） */
  costUsd?: number;
}

/** 调度器接口 */
export interface ICronScheduler {
  start(): void;
  stop(): void;
  tick(): Promise<number>;
  getStatus(): CronSchedulerStatus;
}

/** 调度器状态 */
export interface CronSchedulerStatus {
  running: boolean;
  lastTickAt?: number;
  activeJobs: number;
  totalJobs: number;
  /** Phase 3：状态分布与下次唤醒（可观测） */
  pausedJobs?: number;
  completedJobs?: number;
  failedJobs?: number;
  /** Task 3-2：在飞/排队中的 promise 数与投递队列统计 */
  queuedJobs?: number;
  /** Task 1-3：当前投递限制（`/v1/cron/limits` 同源） */
  deliveryLimits?: CronDeliveryLimits;
  /** Task 1-2：重启追赶超上限后保留待执行队列的作业数（累计已跳过次数） */
  catchUpSkipped?: number;
  deliveryQueue?: {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
    total: number;
  };
  nextWakeAt?: number;
  uptimeMs: number;
  /** P3-1：统一 due 驱动源的监听器状态（可观测） */
  tick?: import('@openliri/infra/system/schedulerTick').SchedulerTickStatus;
}

/** 作业过滤器 */
export interface CronJobFilter {
  enabled?: boolean;
  state?: CronJobState;
  skill?: string;
  ids?: string[];
  ownerKey?: string;
  sessionKey?: string;
}
