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
 * 任务运维 —— **服务层端口**（C1「口径 C」：`tasks` 域 **P1**；2026-09-30 台账 D-98）
 *
 * **范围（P1 = 4 文件 / 12 处）**：`agent1-handlers.ts` · `agent2-handlers.ts` ·
 * `kanban-handlers.ts`（任务状态存储的 `new` + `init` + 单次业务动作）·
 * `task-handlers.ts`（任务注册表单例）。
 * P2（`cron-handlers`）· P3（`plan-flow-handlers` + `pdca-handlers`）·
 * P4（`inbox` / `research` / `sessionWaitFields` / `goal-routes`）见 spec §3.12。
 * **四阶段共用同一端口**（规则 19：同域分阶段共用同一入口 `getTaskOpsPort()`，不新增入口）。
 *
 * ⚠️ 端口**禁止引用 app 类型**（`R00-001` 连类型导入也计）：
 * - 返回 app 对象处用 `unknown`；仅**调用方实际读字段**者给**最小投影 DTO**；
 * - 参数**照原调用点实参**定（规则 12）。
 *
 * ⚠️ **实例生命周期内聚实现侧**（规则 20）：原调用点均为「`new` + `init()` + 单次动作」，
 * 且**均未调用 `close()`** ⇒ 端口只暴露**一次业务动作**，并**保持不关闭**（与改动前行为逐字一致）。
 * 该「未关闭」本身是**预存问题**（每条请求新建 sqlite 连接不复用），已单独登记台账，**不在本批修复**。
 */

/**
 * 任务状态投影（P1；等价于 app 侧 `TaskState` 的**被消费面** ——
 * 调用方读取 `id` / `status` / `description` / `type` / `startTime` / `endTime` /
 * `toolUseCount` / `tokenCount` / `outputFile` / `error` / `metadata`）。
 */
export interface AgentTaskStateDto {
  id: string;
  /** app 侧为字符串字面量联合（原码直接与 `'completed'` / `'running'` 比较）⇒ 收宽为 `string` */
  status: string;
  description?: string | undefined;
  type?: string | undefined;
  startTime?: number | undefined;
  endTime?: number | undefined;
  toolUseCount?: number | undefined;
  tokenCount?: number | undefined;
  outputFile?: string | undefined;
  error?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

/** 任务句柄投影（P1；注册表元素的**被消费面** —— 调用方只读 `taskState`） */
export interface AgentTaskHandleDto {
  taskState: AgentTaskStateDto;
}

/** Cron 任务记录（P2；调用方需**原地修改**字段后回存 ⇒ 松散**可变**记录） */
export interface CronJobRecord {
  id?: string | undefined;
  name?: string | undefined;
  prompt?: string | undefined;
  enabled?: boolean | undefined;
  silent?: boolean | undefined;
  state?: string | undefined;
  lastRunAt?: string | undefined;
  nextRunAt?: string | undefined;
  /** 归属键（多租户 P3：创建时写当前请求身份；本地身份留空） */
  ownerKey?: string | undefined;
  /** 调度描述（原码**读/写** `schedule.expr`） */
  schedule?: Record<string, unknown> | undefined;
  /** 其余字段（`model` / `provider` / `scheduleDisplay` / `lastStatus` / …）由响应映射按需读取 ⇒ 透传 */
  [key: string]: unknown;
}

/** Cron 统计（P2；调用方只读 `total`） */
export interface CronStatsDto {
  total?: number | undefined;
  enabled?: number | undefined;
  paused?: number | undefined;
  failed?: number | undefined;
  completed?: number | undefined;
}

/**
 * Cron 任务存储句柄（P2）
 *
 * ⚠️ **调用方自持会话**（`init` → 多次操作 → `close`）—— 与 P1 的"单次动作"形态**不同**：
 * 原 `update` / `run` 站点是「读 → **原地改** → 回存」的**同一会话**，故此处给**句柄**而非原子方法。
 * 判据仍是"原调用点是否显式 `close()`"（对比规则 20：原调用点**不** close ⇒ 才内聚为原子方法）。
 */
export interface CronJobStorePort {
  init(): Promise<void>;
  loadJobs(): Promise<CronJobRecord[]>;
  /** 原 `getJob(cronId)`（app 侧返回 `undefined` ⇒ 端口归一为 `null`） */
  getJob(cronId: string): Promise<CronJobRecord | null>;
  upsertJob(job: CronJobRecord): Promise<void>;
  deleteJob(cronId: string): Promise<void>;
  getStats(): Promise<CronStatsDto>;
  /** 调用方只读各元素的 `state` */
  listEnabledJobs(): Promise<Array<{ state?: string | undefined }>>;
  close(): Promise<void>;
}

/** Cron 统一管理服务端口（Phase 0 / Task 0-1：四入口共用同一管理语义） */
export interface CronServicePort {
  create(input: Record<string, unknown>): Promise<unknown>;
  update(
    id: string,
    patch: Record<string, unknown>
  ): Promise<unknown | undefined>;
  pause(id: string, reason?: string): Promise<unknown | undefined>;
  resume(id: string): Promise<unknown | undefined>;
  runNow(id: string): Promise<unknown>;
  delete(id: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Cron 运行日志句柄（P2；同样**调用方自持会话**） */
export interface CronRunLogPort {
  init(): Promise<void>;
  queryPage(opts: {
    jobId?: string | undefined;
    jobIds?: string[] | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
    status?: 'ok' | 'failed' | undefined;
  }): Promise<unknown>;
  close(): Promise<void>;
}

/** Cron 投递重试队列句柄（P2；调用方自持会话） */
export interface CronDeliveryQueuePort {
  init(): Promise<void>;
  getStats(): Promise<{
    pending: number;
    processing: number;
    completed: number;
    failed: number;
    total: number;
  }>;
  close(): Promise<void>;
}

/** 计划步骤投影（P3；调用方读 `id` / `status` / `description` / `taskId` / `dependsOn`） */
export interface PlanStepDto {
  id: string;
  /** app 侧为字符串字面量联合（原码与 `'pending'` / `'running'` 比较）⇒ 收宽为 `string` */
  status: string;
  description?: string | undefined;
  taskId?: string | undefined;
  dependsOn?: string[] | undefined;
}

/** 计划投影（P3；调用方读 `id` / `steps`） */
export interface PlanDto {
  id: string;
  steps: PlanStepDto[];
}

/** PDCA 监控指标（P3-b；调用方读取全部 9 个数值字段） */
export interface PdcaMetricsDto {
  totalCycles: number;
  totalSteps: number;
  completedSteps: number;
  failedSteps: number;
  avgStepDurationMs: number;
  avgReviewScore: number;
  reviewPassRate: number;
  toolFailureSteps: number;
  abortRate: number;
}

/** PDCA 决策轨迹行（P3-b；调用方读取 `taskId` / `newStatus` / `detail` / `timestamp`） */
export interface PdcaDecisionRowDto {
  taskId: string;
  newStatus: string;
  /** `null` = 无明细 */
  detail: string | null;
  timestamp: number;
}

/**
 * PDCA 编排器句柄（P3-b）
 *
 * ⚠️ 生命周期由 app 侧**模块级注册表**持有（`activeOrchestrators`）⇒ 端口**不做**生命周期管理，
 * 只暴露**被消费面**（无需 `close`）。
 */
export interface PdcaOrchestratorPort {
  getStatus(): unknown;
  getMetrics(): PdcaMetricsDto;
  generateReport(): unknown;
  reviewStep(stepId: string): Promise<unknown>;
  decideStep(stepId: string, decision: string): Promise<void>;
  /**
   * ⚠️ **可选** —— app 侧编排器**无** `confirm` 方法
   * ⇒ 端口保持**可选**；`POST /v1/pdca/:taskId/confirm` 在缺失时如实回 **501**
   * （2026-10-31 起不再回 `{ok:true}` 假成功）。
   */
  confirm?(decision?: unknown): Promise<void>;
  /** 原 `runFullPdca(description, sessionId)`（返回值原调用点仅用 `.catch()`） */
  runFullPdca(description: string, sessionId: string): Promise<unknown>;
  /**
   * 原 `resumeAfterApproval(sessionId)`。
   * ⚠️ `phase` **必填** —— 原调用点把 `result.phase` 直接喂给 `span.setAttribute`（需
   * `AttributeValue`）⇒ app 侧该字段为必填字符串（字符串枚举/联合均可赋给 `string`）。
   */
  resumeAfterApproval(sessionId: string): Promise<{ phase: string }>;
  /**
   * 2026-11-08（真机 `pdca_mw771zbt`）：**续跑入口**（HTTP `POST /v1/pdca/:taskId/resume`）
   * —— escalate 的 replan / 崩溃遗留任务按检查点重建 Plan 后继续执行。
   *
   * ⚠️ **可选**：测试替身/旧实现没有该方法时，HTTP 层如实回 501（不静默成功）。
   */
  resumeFromCheckpoint?(ck: Record<string, unknown>): Promise<unknown>;
  /**
   * 2026-11-08（真机 `pdca_mw6m1mg8`）：审批通过后解除该命令的「不可执行」台账结论。
   *
   * 不解除 ⇒ 续跑第一步就被 `[BLOCKED_REPLAY]` 短路，批准永远不生效。
   * ⚠️ **可选**：旧实现/测试替身没有该方法时，调用方跳过（不影响审批本身）。
   */
  clearBlockedCommand?(command: string): number;
  /** 原 `abort()`（P4 `inbox-handlers` 审批撤销） */
  abort(): Promise<void>;
  /**
   * 2026-11-08（真机 `pdca_mw7gf70g`）：**启动期失败**后摘除死实例。
   *
   * 规划阶段抛 `PLAN_PARSE_FAILED` 时该任务不会再有终态推进；实例若留在活跃注册表，
   * `GET /v1/pdca/:id` 与 `/list` 会继续按内存态显示 `phase=plan`（假活跃）。
   * ⚠️ **可选**：测试替身/旧实现未提供时调用方跳过（不影响终态检查点的收口）。
   */
  dispose?(): void;
}

/**
 * PDCA 状态集（P3-b）
 * 原为桥接层的**模块级只读常量**（`ReadonlySet<string>`）⇒ 端口自持等价**只读集**，
 * 调用方**取一次、同步 `.has()`**（避免逐次 await）。
 */
export interface PdcaStatusSetsDto {
  /** 终态 **status** 集（桥接层 `PDCA_TERMINAL_STATUSES`） */
  terminal: ReadonlySet<string>;
  /**
   * 终态 **phase** 集（桥接层 `PDCA_TERMINAL_PHASES`）。
   *
   * 2026-11-08（判据不一致根因）：检查点**两个字段并用** —— 任一为终态即算终态。
   * 缺这一项时，调用方只能拿 `terminal` 去比 status，`status IS NULL` 的存量行
   * 就会被误判为"进行中"（真机：63 个会话的幂等键永久锁死）。
   */
  terminalPhases: ReadonlySet<string>;
  active: ReadonlySet<string>;
  awaitingApprovalPhases: ReadonlySet<string>;
}

/** 目标状态（P4；与 app 侧同构 —— 终态 = `completed` / `budget_limited` / `failed` / `cancelled`） */
export type TaskGoalStatusDto =
  | 'active'
  | 'blocked'
  | 'completed'
  | 'budget_limited'
  | 'failed'
  | 'cancelled';

/** 取消终态常量（复用 DTO 词表，避免调用方裸写状态字面量触碰状态棘轮） */
export const TASK_GOAL_STATUS_CANCELLED =
  'cancelled' as const satisfies TaskGoalStatusDto;

/** 目标实体投影（P4；调用方读 `id` / `objective` / `status` / `sessionId` / `tokenBudget`） */
export interface TaskGoalDto {
  id: string;
  objective: string;
  status: TaskGoalStatusDto;
  sessionId?: string | undefined;
  tokenBudget?: number | undefined;
  /** 存储投影实际返回的用量/连击字段（状态迁移事件载荷用；缺省不假设） */
  tokensUsed?: number | undefined;
  noProgressStreak?: number | undefined;
}

/** 自唤醒待触发条目投影（P4；调用方读 `kind` / `triggerAt` / `createdAt`） */
export interface WakeEntryDto {
  kind: string;
  triggerAt?: number | undefined;
  createdAt: number;
}

/** 投递计数（P39-b-2；`null` = 读不到 ⇒ 面板显示 —） */
export interface CockpitEffectCountsDto {
  pending: number;
  attempting: number;
  settled: number;
  failed: number;
}

/** 驾驶舱快照（P39-b-2：stage 分组 + 指标 + 投递观测） */
export interface CockpitSnapshotDto {
  generatedAt: number;
  /** 分组按展示顺序；空分组不出现（stage 键与 app 侧 `ticketStageKey()` 同源） */
  groups: Array<{
    key: string;
    label: string;
    items: Array<Record<string, unknown>>;
  }>;
  metrics: {
    total: number;
    personCount: number;
    humanInterventionRate: number;
    endedCount: number;
    /** 无已结束样本 ⇒ 缺省（面板显示 —，不按 0 计） */
    completionRate?: number | undefined;
    avgCostTokens?: number | undefined;
  };
  /** `null` = 计数读取失败（缺失不等于 0） */
  effects: CockpitEffectCountsDto | null;
  /** O1-3：失败终态 effects 健康问题摘要（读不到 ⇒ null） */
  effectProblems?: Array<{
    kind: string;
    key: string;
    attempts: number;
    lastError?: string;
    updatedAt: number;
  }> | null;
  /** O2-3：跨会话「现在需要我做什么」聚合（work_item person groups + pending Inbox） */
  attention?: Array<{
    id: string;
    source: 'work_item' | 'inbox' | 'system';
    title: string;
    stage: string;
    reason?: string;
    sessionId?: string;
    workItemId?: string;
    inboxId?: string;
    createdAt?: number;
    taskId?: string;
    attempts?: number;
    updatedAt?: number;
    sourceMessageId?: string;
    waitingOn?: string;
    actions?: Array<{ id: string; label?: string }>;
  }>;
}

/** 工作项完整历史（P39-b-2） */
export interface CockpitHistoryDto {
  workItem: Record<string, unknown>;
  assignments: Array<Record<string, unknown>>;
  executions: Array<Record<string, unknown>>;
  /** O2-3 审计链：该工作项关联的决策轨迹（缺数据 ⇒ 空数组） */
  decisions?: Array<{
    taskId: string;
    choice: string;
    detail?: unknown;
    timestamp: number;
  }>;
}

/** 接管候选（P39-b-2：只取事实；会话是否存在由 HTTP 层校验，**不新建会话**） */
export interface CockpitTakeoverCandidateDto {
  itemFound: boolean;
  sessionId?: string | undefined;
}

/** 任务运维端口（P1：12 方法；P2 追加 5；P3 追加 20；P4 追加 12 + 3 类型 —— **共 49 方法**） */
export interface TaskOpsPort {
  // ---- 任务状态存储（P1：`SqliteTaskStore`；D-100 起经共享实例内聚实现侧）----
  /** 原 `new SqliteTaskStore()` + `init()` + `loadTaskStates()` */
  listTaskStates(): Promise<AgentTaskStateDto[]>;
  /** 原 `new SqliteTaskStore()` + `init()` + `getTaskState(taskId)`（`null` = 未找到） */
  getTaskState(taskId: string): Promise<AgentTaskStateDto | null>;
  /** 落盘 Agent 任务状态（取消/终态收敛；原 SessionAgentOps 直连 sharedTaskStore） */
  saveAgentTaskState(state: AgentTaskStateDto): Promise<void>;
  /** 写 Agent 任务审计日志（取消事件） */
  writeAgentTaskAuditLog(entry: {
    taskId: string;
    eventType: string;
    oldStatus: string;
    newStatus: string;
    timestamp: number;
  }): Promise<void>;
  /** 原 `new SqliteTaskStore()` + `init()` + `queryAuditLogs(taskId)` */
  queryTaskAuditLogs(taskId: string): Promise<unknown>;
  /** 更新 Agent 任务展示字段（name/description/metadata）；未找到返回 `null` */
  updateAgentTask?(
    taskId: string,
    patch: { description?: string; metadata?: Record<string, unknown> }
  ): Promise<AgentTaskStateDto | null>;
  /** 删除 Agent 任务状态；未找到返回 `false` */
  deleteAgentTask?(taskId: string): Promise<boolean>;

  // ---- 看板卡片（P1：同一 `SqliteTaskStore`）----
  /** 原 `new SqliteTaskStore()` + `init()` + `loadKanbanCards()` */
  listKanbanCards(options?: { includeDeleted?: boolean }): Promise<unknown>;
  /** 原 `saveKanbanCard(card)`（新建 / 更新**同一入口**；参数照 app 侧签名） */
  saveKanbanCard(card: {
    id: string;
    title: string;
    description?: string | undefined;
    columnId?: string | undefined;
    assignee?: string | null | undefined;
    priority?: string | undefined;
    tags?: string[] | undefined;
    sortOrder?: number | undefined;
    blockedBy?: string[] | undefined;
    revision?: number | undefined;
    ownerAgentId?: string | null | undefined;
    ownerName?: string | null | undefined;
    writeScopes?: string[] | undefined;
    teamId?: string | null | undefined;
    deletedAt?: number | null | undefined;
  }): Promise<void>;
  /** 原 `deleteKanbanCard(cardId)`（Phase 2 起为墓碑软删除） */
  deleteKanbanCard(cardId: string): Promise<void>;
  /** 原 `updateKanbanCardColumn(cardId, columnId, sortOrder)` */
  moveKanbanCard(
    cardId: string,
    columnId: string,
    sortOrder: number
  ): Promise<void>;
  /** 按期望 revision 原子更新（CAS；Phase 2 Task 2-1） */
  updateKanbanCardIfRevision?(
    card: {
      id: string;
      title: string;
      description?: string | undefined;
      columnId?: string | undefined;
      assignee?: string | null | undefined;
      priority?: string | undefined;
      tags?: string[] | undefined;
      sortOrder?: number | undefined;
      blockedBy?: string[] | undefined;
      revision?: number | undefined;
      ownerAgentId?: string | null | undefined;
      ownerName?: string | null | undefined;
      writeScopes?: string[] | undefined;
      teamId?: string | null | undefined;
      deletedAt?: number | null | undefined;
    },
    expectedRevision: number
  ): Promise<boolean>;

  // ---- 任务注册表（P1：模块级**单例**，取用内聚实现侧 —— 规则 21）----
  /** 原 `taskRegistry.getAllTasks()`（调用方只读各元素的 `taskState`） */
  listAllTasks(): Promise<AgentTaskHandleDto[]>;
  /** 原 `taskRegistry.getTask(taskId)`（调用方**仅判真值** ⇒ `unknown`） */
  getRegisteredTask(taskId: string): Promise<unknown>;
  /** 原 `taskRegistry.kill(taskId)` */
  killTask(taskId: string): Promise<void>;
  /** 原 `taskRegistry.remove(taskId)` */
  removeTask(taskId: string): Promise<void>;
  /** 原 `taskRegistry.recoverLostTask(taskId)`（返回是否恢复成功） */
  recoverLostTask(taskId: string): Promise<boolean>;

  // ---- Cron（P2：`cron-handlers.ts`，11 处）----
  /**
   * 新建并返回 Cron 任务存储句柄（原 `new CronJobStore(resolveDbPath())`）。
   * ⚠️ `resolveDbPath()` **内聚实现侧**（实测 7 处**同参** ⇒ 可内聚，规则 12）。
   */
  createCronJobStore(): Promise<CronJobStorePort>;
  /** 新建并返回 Cron 统一管理服务（Phase 0 / Task 0-1） */
  createCronService(): Promise<CronServicePort>;
  /** 新建并返回 Cron 运行日志句柄（原 `new CronRunLog(resolveDbPath())`） */
  createCronRunLog(): Promise<CronRunLogPort>;
  /** Cron 投递重试队列（诊断/状态回退用；同样**调用方自持会话**） */
  createCronDeliveryQueue(): Promise<CronDeliveryQueuePort>;
  /** 唤醒全局调度器（原 `wakeGlobalCronScheduler()`；**调用方保留 try/catch** 以容忍"未启动"） */
  wakeCronScheduler(): Promise<void>;
  /**
   * 调度器状态（原 `isGlobalCronSchedulerStarted() && getGlobalCronScheduler()` 后取 `getStatus()`）；
   * `null` = 未启动 ⇒ 调用方走**静态回退**分支。
   */
  getCronSchedulerStatus(): Promise<unknown | null>;
  /** 计算下次运行时间（原 `computeNextCronRun(expr, nowMs)`；`null` = 无法计算） */
  computeNextCronRun(expr: string, nowMs: number): Promise<string | null>;

  // ---- 任务编排 / 计划（P3：`plan-flow-handlers.ts`；单例取用内聚 —— 规则 21）----
  /** 原 `taskOrchestrator['initialize']()` */
  initTaskOrchestrator(): Promise<void>;
  /** 原 `taskOrchestrator.getPlansByWorkspace(workspaceId)` */
  getPlansByWorkspace(workspaceId: string): Promise<PlanDto[]>;
  /** 原 `taskOrchestrator.getAllPlans()` */
  getAllPlans(): Promise<PlanDto[]>;
  /**
   * 原 `createPlan(description, steps, sessionId, undefined, undefined, workspaceId)`
   * —— 原调用点第 4/5 参**恒为 `undefined`** ⇒ 端口不收（规则 12：照原实参）。
   */
  createPlan(params: {
    description: string;
    stepDescriptions: string[];
    sessionId: string;
    workspaceId?: string | undefined;
  }): Promise<PlanDto>;
  /** 原 `taskOrchestrator.getPlan(planId)`（app 侧返回 `undefined` ⇒ 端口归一为 `null`） */
  getPlan(planId: string): Promise<PlanDto | null>;
  /** 原 `taskOrchestrator.getPlanProgress(planId)`（调用方仅 `JSON.stringify`） */
  getPlanProgress(planId: string): Promise<unknown>;
  /**
   * 中止整份计划（2026-11-08）：活跃步骤落 `cancelled`、计划落 `aborted`
   * （用户主动终止 ≠ failed）。`false` = 计划不存在。
   */
  abortPlan(planId: string): Promise<boolean>;

  // ---- 任务流注册表（P3：模块级**单例**，取用内聚 —— 规则 21）----
  /** 原 `taskFlowRegistry.getAllFlows()`（调用方仅 `JSON.stringify`） */
  listTaskFlows(): Promise<unknown>;
  /** 原 `taskFlowRegistry.getFlow(flowId)`（调用方**仅判真值** ⇒ `unknown`） */
  getTaskFlow(flowId: string): Promise<unknown>;
  /** 原 `taskFlowRegistry.getStats()`（调用方仅 `JSON.stringify`） */
  getTaskFlowStats(): Promise<unknown>;

  // ---- PDCA（P3-b：`pdca-handlers.ts`）----
  /**
   * 原 `new SqliteTaskStore()` + `listAuditLogByEvent('pdca_decision', limit)`。
   * ⚠️ 原调用点**既不 `init()` 也不 `close()`**（方法内部自 `ensureDb`）⇒ 端口**逐字保持**。
   */
  listPdcaDecisionRows(limit: number): Promise<PdcaDecisionRowDto[]>;
  /** 原 `readPdcaCheckpoint(taskId)`（`null` = 无检查点） */
  readPdcaCheckpoint(taskId: string): Promise<Record<string, unknown> | null>;
  /**
   * 原 `writePdcaCheckpoint(taskId, patch)`。
   * GAI-3（2026-10-05）：app 侧已迁 SQLite ⇒ **本就是 async**，端口**直通**（不再包 Promise）。
   */
  writePdcaCheckpoint(
    taskId: string,
    patch: Record<string, unknown>
  ): Promise<void>;
  /**
   * 原 `syncPdcaWorkItemStatus(taskId, phase)`。
   * GAI-3（2026-10-05）：app 侧**已是** async（WorkItem 迁入 SQLite）。
   */
  syncPdcaWorkItemStatus(taskId: string, phase: string): Promise<void>;
  /**
   * 原 `pdca-handlers.writeWorkItem(item)`（`handlePdcaStart` 创建关联 WorkItem）。
   * GAI-3（2026-10-05）：WorkItem 由 JSON 文件迁入 `app.db.workitems`（`syncPdcaWorkItemStatus`
   * 按同一表读取），故写入统一经端口直通桥接层。
   */
  writePdcaWorkItem(record: Record<string, unknown>): Promise<void>;
  /** 原 `getPdcaCheckpointIndex()`（带记忆索引；`Map<taskId, checkpoint>`） */
  getPdcaCheckpointIndex(): Promise<Map<string, Record<string, unknown>>>;
  /** 原三个模块级只读状态集（终态 / 活跃 / 待审批阶段） */
  getPdcaStatusSets(): Promise<PdcaStatusSetsDto>;
  /** 原 `getOrchestrator(taskId)`（app 侧返回 `undefined` ⇒ 端口归一为 `null`） */
  getPdcaOrchestrator(taskId: string): Promise<PdcaOrchestratorPort | null>;
  /** 原 `getOrCreateOrchestrator(taskId)`（不存在则创建） */
  getOrCreatePdcaOrchestrator(taskId: string): Promise<PdcaOrchestratorPort>;
  /** 原 `getAllOrchestrators()` */
  listPdcaOrchestrators(): Promise<PdcaOrchestratorPort[]>;
  /**
   * 读取落盘的审计报告（重启后恢复）。
   *
   * 2026-11-07（真机）：报告由 `persistAuditReportFile` 写入
   * `~/.pyapp/data/task-audits/{taskId}.json`（注释即写明「重启后可恢复」），但此前
   * **无读取点** ⇒ 重启后 `GET /v1/pdca/:id/audit` 只回 `{error:'Not available'}`。
   * 返回 `null` = 该任务没有落盘报告（调用方按 not_found 处理）。
   */
  readTaskAuditReport?(taskId: string): Promise<unknown | null>;

  // ---- 自唤醒 / pitfall / PDCA 直播 / 目标（P4）----
  /**
   * 原 `getCg3SelfWakeService()` 后 `getPendingBySession(sessionId)`。
   * `null` = CG3 **未启动**（原码 `if (!selfWake) return undefined`）；`[]` = 无待触发。
   */
  listPendingWakes(sessionId: string): Promise<WakeEntryDto[] | null>;
  /**
   * 原 `pitfallRegistry.record(input)`。
   * ⚠️ app 侧为**同步**函数（返回 `PitfallEntry`；原调用点未使用其返回值）⇒ 端口包一层 Promise。
   */
  recordPitfall(input: {
    description: string;
    error: string;
    source: 'verifier';
    contextSig?: string | undefined;
  }): Promise<void>;
  /**
   * 原 `emitPdcaLiveEvent(type, { sessionId, taskId }, data)`（研究模式复用 PDCA 直播通道；
   * 原调用点已 `void` 不 await ⇒ 端口异步化**无时序变更**）。
   */
  emitPdcaLiveEvent(
    type: 'pdca:stage:phase' | 'pdca:stage:complete' | 'pdca:stage:fail',
    core: { sessionId?: string | undefined; taskId?: string | undefined },
    data: Record<string, unknown>
  ): Promise<void>;

  // ---- 目标（P4：`routes/goal-routes.ts`；模块级单例取用内聚 —— 规则 21）----
  /** 原 `getTaskGoalStore().get(id)`（`null` = 不存在） */
  getTaskGoal(id: string): Promise<TaskGoalDto | null>;
  /** 原 `store.create({ objective, sessionId, tokenBudget, id })` */
  createTaskGoal(params: {
    objective: string;
    sessionId?: string | undefined;
    tokenBudget?: number | undefined;
    id?: string | undefined;
  }): Promise<TaskGoalDto>;
  /** 原 `store.listActive(sessionId)` */
  listActiveTaskGoals(sessionId?: string | undefined): Promise<TaskGoalDto[]>;
  /** 原 `store.listBySession(sessionId)` */
  listTaskGoalsBySession(sessionId: string): Promise<TaskGoalDto[]>;
  /**
   * 原 `store.updateFields(id, changes, reason)`（`null` = 目标不存在 / 已是终态）。
   * ⚠️ `reason` 原为**原因码联合**（无端口侧静态类型可依）⇒ 实现侧一处边界收窄。
   */
  updateTaskGoalFields(
    id: string,
    changes: {
      objective?: string | undefined;
      tokenBudget?: number | undefined;
    },
    reason?: string | undefined
  ): Promise<TaskGoalDto | null>;
  /** 原 `isTerminalGoalStatus(status)`（app 侧为**同步**函数） */
  isTerminalGoalStatus(status: TaskGoalStatusDto): Promise<boolean>;
  /**
   * 原 `store.markStatusChanged(id, to, reason)`（状态机 + 终态守卫 + 条件更新）。
   * 返回 false = 目标不存在 / 非法迁移 / 并发条件更新未命中。
   */
  markTaskGoalStatusChanged(
    id: string,
    to: TaskGoalStatusDto,
    reason?: string | undefined
  ): Promise<boolean>;
  /** 原 `emitGoalStatusChanged({...})`（状态迁移成对落 `goal/status_changed`） */
  emitGoalStatusChanged(params: {
    sessionId?: string | undefined;
    goalId: string;
    from: TaskGoalStatusDto;
    to: TaskGoalStatusDto;
    reason: string;
    tokensUsed: number;
    tokenBudget?: number | undefined;
    noProgressStreak?: number | undefined;
  }): Promise<void>;
  /** 原 `emitGoalCreated({ goalId, objective, sessionId, tokenBudget })` */
  emitGoalCreated(params: {
    goalId: string;
    objective: string;
    sessionId?: string | undefined;
    tokenBudget?: number | undefined;
  }): Promise<void>;
  /** 原 `emitGoalUpdated({ sessionId, goalId, changes, reason })` */
  emitGoalUpdated(params: {
    sessionId?: string | undefined;
    goalId: string;
    changes: {
      objective?: string | undefined;
      tokenBudget?: number | undefined;
      runId?: string | undefined;
    };
    reason: string;
  }): Promise<void>;

  // ---- 驾驶舱（P39-b-2：`/v1/cockpit` 只读聚合；不新建页面）----
  /** stage 分组快照 + 指标 + 投递计数（P34 事实派生） */
  getCockpitSnapshot(): Promise<CockpitSnapshotDto>;
  /** 一件工作的完整历史（工作项 + 派工 + 执行）；不存在 ⇒ `null` */
  getCockpitHistory(workItemId: string): Promise<CockpitHistoryDto | null>;
  /** 接管候选会话（最新派工优先，其次工作项行；**不校验存在、不新建**） */
  getCockpitTakeoverCandidate(
    workItemId: string
  ): Promise<CockpitTakeoverCandidateDto>;
}
