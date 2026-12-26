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
 * 任务系统类型定义
 */

export enum TaskType {
  LOCAL_BASH = 'local_bash',
  LOCAL_AGENT = 'local_agent',
  REMOTE_AGENT = 'remote_agent',
  IN_PROCESS_TEAMMATE = 'in_process_teammate',
  DREAM = 'dream',
  /** 纯数据记录任务（/task、/plan 等命令；原 `WORKFLOW = 'local_workflow'` 的误命名已纠正） */
  NOTE = 'note',
  MONITOR_MCP = 'monitor_mcp',
  BACKGROUND_AGENT = 'background_agent',
  CRON = 'cron',
  DAEMON_PROCESS = 'daemon_process',
}

// 2026-10-01 D-163（`R00-001` 倒挂收口）：`TaskStatus` / `isTerminalTaskStatus` 原先**定义在
// 本文件**，但其**枚举值**被 infra（`state/task/TaskStateMachine` 构造状态转移表）与 core
// （`core/Coordinator` 等）消费 ⇒ 构成 `state`(infra) -> `tasks`(app) 等倒挂。
// 现**下沉 `core/taskStatus.ts`**（core 是唯一能同时服务 core/infra/app 的基底），
// 本文件**原样转出** ⇒ 既有消费方（经 `tasks/types` / `@modules/tasks` 取值者）零改动。
// 该子路径为**零依赖叶子**且已登记门禁 `canonicalEntryKeys`（同 `core/paths`、`core/spi`）。
// 注：须"先 import 再 export"—— 纯 `export { X } from '…'` 只转出、**不引入本文件作用域**，
// 而本文件后续（`TaskState.status` 等 4 处）仍要引用 `TaskStatus`。
import { TaskStatus, isTerminalTaskStatus } from '@openliri/kernel/taskStatus';
export { TaskStatus, isTerminalTaskStatus };

export interface TaskState {
  id: string;
  type: TaskType;
  status: TaskStatus;
  description: string;
  startTime: number;
  endTime?: number;
  toolUseCount: number;
  tokenCount: number;
  outputFile: string;
  outputOffset: number;
  notified: boolean;
  error?: string;
  /** 最近工具活动（用于进度恢复） */
  toolActivities?: ToolActivity[];
  /** 额外元数据（如 TaskTool 的 owner/priority/activeForm/metadata） */
  metadata?: Record<string, unknown>;
  /** P1-1（2026-08-31）：连续失败次数（熔断计数；成功/非失败状态重置为 0） */
  consecutiveFailures?: number;
  /** P1-1（2026-08-31）：熔断原因（consecutiveFailures 达阈值自动置 BLOCKED 时记录） */
  circuitBreakReason?: string;
  /** P1-5（2026-08-31）：任务租约持有者（认领该任务的进程/worker 标识） */
  claimedBy?: string;
  /** P1-5（2026-08-31）：租约过期时间戳（到期后其他 worker 可 forceClaim 抢占） */
  leaseExpiresAt?: number;
}

export interface ToolActivity {
  toolName: string;
  input: Record<string, unknown>;
  activityDescription?: string;
  isSearch?: boolean;
  isRead?: boolean;
}

export interface AgentProgress {
  toolUseCount: number;
  tokenCount: number;
  lastActivity?: ToolActivity;
  recentActivities?: ToolActivity[];
  summary?: string;
}

export interface ProgressTracker {
  toolUseCount: number;
  latestInputTokens: number;
  cumulativeOutputTokens: number;
  recentActivities: ToolActivity[];
}

export function createProgressTracker(): ProgressTracker {
  return {
    toolUseCount: 0,
    latestInputTokens: 0,
    cumulativeOutputTokens: 0,
    recentActivities: [],
  };
}

export interface AgentDefinition {
  name: string;
  description?: string;
  model?: string;
  tools?: string[];
  systemPrompt?: string;
}

export interface BashTaskOptions {
  command: string;
  description?: string;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
}

export interface TaskContext {
  abortController?: AbortController;
  getAppState?: () => Record<string, unknown>;
  setAppState?: (
    updater: (state: Record<string, unknown>) => Record<string, unknown>
  ) => void;
}

export interface TaskEvent {
  type: 'taskRegistered' | 'stateChanged' | 'progress' | 'output' | 'taskEnded';
  taskId: string;
  state?: TaskState;
  progress?: AgentProgress;
  output?: unknown;
}

// --- 新增类型（对标 Openclaw/CC） ---

/** 任务投递状态 */
export enum TaskDeliveryStatus {
  PENDING = 'pending',
  DELIVERED = 'delivered',
  FAILED = 'failed',
  SKIPPED = 'skipped',
}

/** 投递记录 */
export interface DeliveryRecord {
  taskId: string;
  status: TaskDeliveryStatus;
  lastAttempt: number;
  attemptCount: number;
  error?: string;
}

/** 通知策略 */
export enum TaskNotifyPolicy {
  DONE_ONLY = 'done_only',
  STATE_CHANGES = 'state_changes',
  SILENT = 'silent',
}

/** 任务流同步模式 */
export type TaskFlowSyncMode = 'task_mirrored' | 'managed';

/** 任务流状态 */
export enum TaskFlowStatus {
  QUEUED = 'queued',
  RUNNING = 'running',
  WAITING = 'waiting',
  BLOCKED = 'blocked',
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
}

/** 任务流记录 */
export interface TaskFlowRecord {
  flowId: string;
  syncMode: TaskFlowSyncMode;
  ownerKey: string;
  revision: number;
  status: TaskFlowStatus;
  goal: string;
  currentStep?: string;
  blockedTaskId?: string;
  stateJson?: Record<string, unknown>;
  waitJson?: Record<string, unknown>;
  cancelRequestedAt?: number;
}

/** 任务依赖链（blocks/blockedBy） */
export interface TaskDependency {
  taskId: string;
  blocks?: string[];
  blockedBy?: string[];
}

/** 审计问题类型 */
export type AuditIssueType =
  | 'orphan_subtask'
  | 'stuck_running'
  | 'inconsistent_status'
  | 'missing_parent';

/** 审计问题 */
export interface AuditIssue {
  type: AuditIssueType;
  taskId: string;
  severity: 'error' | 'warning';
  message: string;
}

/** 审计报告 */
export interface AuditReport {
  timestamp: number;
  totalTasks: number;
  issues: AuditIssue[];
  summary: {
    orphanCount: number;
    stuckCount: number;
    inconsistentCount: number;
  };
}

/** 清理结果 */
export interface CleanupResult {
  removedCount: number;
  timedOutCount: number;
  expiredCount: number;
  recoveredCount: number;
  errors: string[];
}

/** 状态快照选项 */
export interface SnapshotOptions {
  recentThresholdMs?: number;
  expiredThresholdMs?: number;
}

/** 状态快照 */
export interface TaskStatusSnapshot {
  active: TaskState[];
  recent: TaskState[];
  expired: TaskState[];
  summary: {
    total: number;
    byStatus: Record<string, number>;
  };
}

// --- 任务优先级 ---
export enum TaskPriority {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
  URGENT = 'urgent',
}

/** 通用任务接口 */
export interface Task {
  id: string;
  name: string;
  description: string;
  type: TaskType;
  status: TaskStatus;
  priority: TaskPriority;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  duration?: number;
  metadata?: Record<string, unknown>;
}

/** 任务创建选项 */
export interface TaskCreateOptions {
  name: string;
  description: string;
  type: TaskType;
  priority?: TaskPriority;
  input?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** 任务更新选项 */
export interface TaskUpdateOptions {
  name?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  metadata?: Record<string, unknown>;
}

/** 任务查询选项 */
export interface TaskQueryOptions {
  status?: TaskStatus;
  priority?: TaskPriority;
  type?: TaskType;
  limit?: number;
  offset?: number;
  sortBy?: keyof Task;
  sortOrder?: 'asc' | 'desc';
}

/** 任务存储接口 */
export interface TaskStorage {
  create(task: Task): Promise<Task>;
  get(id: string): Promise<Task | undefined>;
  update(id: string, task: Partial<Task>): Promise<Task | undefined>;
  delete(id: string): Promise<boolean>;
  list(options?: TaskQueryOptions): Promise<Task[]>;
  count(options?: TaskQueryOptions): Promise<number>;
}

/** 任务服务接口 */
export interface TaskService {
  createTask(options: TaskCreateOptions): Promise<Task>;
  getTask(id: string): Promise<Task | undefined>;
  updateTask(id: string, options: TaskUpdateOptions): Promise<Task | undefined>;
  deleteTask(id: string): Promise<boolean>;
  listTasks(options?: TaskQueryOptions): Promise<Task[]>;
  countTasks(options?: TaskQueryOptions): Promise<number>;
  startTask(id: string): Promise<Task | undefined>;
  completeTask(
    id: string,
    output?: Record<string, unknown>
  ): Promise<Task | undefined>;
  failTask(id: string, error: string): Promise<Task | undefined>;
  cancelTask(id: string): Promise<Task | undefined>;
}

/** 任务执行器接口 */
export interface TaskExecutor {
  execute(task: Task): Promise<Task>;
  canExecute(task: Task): boolean;
}

/** 任务队列接口 */
export interface TaskQueue {
  enqueue(task: Task): Promise<void>;
  dequeue(): Promise<Task | undefined>;
  size(): Promise<number>;
  clear(): Promise<void>;
}

// --- 后台任务类型（原 BackgroundTaskManager 迁移） ---

/** 后台任务状态（与 BackgroundTaskManager 兼容） */
export type BackgroundTaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted';

/** 后台任务信息 */
export interface BackgroundTaskInfo {
  taskId: string;
  agentName: string;
  agentType: string;
  description: string;
  status: BackgroundTaskStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  progressMessage?: string;
  result?: string;
  error?: string;
  tokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  durationMs?: number;
  /** 任务类型，用于类型分组显示 */
  taskType?: string;
  /** 归属用户 Key，用于 CLI 展示 */
  ownerKey?: string;
  /** 会话 Key，用于 CLI 展示 */
  sessionKey?: string;
}

/** 后台任务事件 */
export interface BackgroundTaskEvent {
  type: 'created' | 'started' | 'progress' | 'completed' | 'failed' | 'aborted';
  taskId?: string;
  task?: BackgroundTaskInfo;
  message?: string;
  error?: string;
}
