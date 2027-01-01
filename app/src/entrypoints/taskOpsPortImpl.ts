/**
 * 任务运维端口实现（2026-12-27，P1-2 切片 16 自 `domainSnapshotOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/tasks` 等 app 模块；由 `CoreApiAppDeps.taskOps` 组合根
 * 门面惰性加载，CoreAPI.getTaskOpsPort() fail-closed 消费。
 */

import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
import { createCockpitOps } from './cockpitOps';
export async function createTaskOpsPort(): Promise<TaskOpsPort> {
  /** 任务状态存储：进程级共享实例（D-100；按库路径分桶） */
  const taskStore = async () => {
    const { getSharedSqliteTaskStore } =
      await import('@modules/tasks/db/sharedTaskStore');
    return getSharedSqliteTaskStore();
  };
  const tasksModule = async () => import('@modules/tasks');
  const pdcaBridge = async () => import('@modules/tasks/PdcaWorkItemBridge');
  /** 目标任务模块取用（P4；含 `getTaskGoalStore` / `isTerminalGoalStatus`） */
  const goalModule = async () => import('@modules/tasks/goal/TaskGoalStore');
  /** 目标生命周期事件模块取用（P4） */
  const goalEvents = async () => import('@modules/tasks/goal/GoalEvents');
  /** 自唤醒服务取用（P4；原 `getCg3SelfWakeService()`，可能为 `null`） */
  const selfWakeService = async () =>
    (await import('@modules/tasks/Cg3Bootstrap')).getCg3SelfWakeService();
  /** 任务注册表**单例**取用（原 handler 每处各自取值）—— 取用内聚于此（规则 21） */
  const registry = async () => (await tasksModule()).taskRegistry;
  /** 任务编排器**单例**取用（原 handler 每处 `import { taskOrchestrator }`） */
  const orchestrator = async () => (await tasksModule()).taskOrchestrator;
  /** 任务流注册表**单例**取用（原 handler 每处 `import { taskFlowRegistry }`） */
  const flowRegistry = async () =>
    (await import('@modules/tasks/TaskFlowRegistry')).taskFlowRegistry;

  return {
    // P39-b-2：驾驶舱只读聚合（`/v1/cockpit`；实现见 `cockpitOps.ts`）
    ...createCockpitOps({
      listDecisionRows: async (limit) =>
        (await taskStore()).listAuditLogByEvent('pdca_decision', limit),
    }),
    // ---- 任务状态存储 ----
    listTaskStates: async () => (await taskStore()).loadTaskStates(),
    getTaskState: async (taskId: string) =>
      (await taskStore()).getTaskState(taskId),
    saveAgentTaskState: async (state) => {
      await (await taskStore()).saveTaskState(state as never);
    },
    writeAgentTaskAuditLog: async (entry) => {
      await (await taskStore()).writeAuditLog(entry as never);
    },
    queryTaskAuditLogs: async (taskId: string) =>
      (await taskStore()).queryAuditLogs(taskId),
    updateAgentTask: async (taskId, patch) => {
      const store = await taskStore();
      const existing = await store.getTaskState(taskId);
      if (!existing) return null;
      const next = {
        ...existing,
        ...(patch.description !== undefined
          ? { description: patch.description }
          : {}),
        ...(patch.metadata !== undefined
          ? {
              metadata: {
                ...((existing.metadata as Record<string, unknown>) ?? {}),
                ...patch.metadata,
              },
            }
          : {}),
      };
      await store.saveTaskState(next as never);
      return next as never;
    },
    deleteAgentTask: async (taskId) => {
      const store = await taskStore();
      const existing = await store.getTaskState(taskId);
      if (!existing) return false;
      await store.deleteTaskState(taskId);
      return true;
    },

    // ---- 看板卡片（Phase 2 Task 2-1 外移至 kanbanTaskOpsPort.ts）----
    ...createKanbanTaskOpsPort(taskStore),

    // ---- 任务注册表（单例取用内聚于此）----
    listAllTasks: async () => (await registry()).getAllTasks(),
    getRegisteredTask: async (taskId: string) =>
      (await registry()).getTask(taskId),
    killTask: async (taskId: string) => {
      await (await registry()).kill(taskId);
    },
    removeTask: async (taskId: string) => {
      await (await registry()).remove(taskId);
    },
    recoverLostTask: async (taskId: string) => {
      if (await (await registry()).recoverLostTask(taskId)) return true;
      // Agent 任务状态持久化在 TaskStore（内存注册表无对应 BaseTask）⇒ 回落持久化恢复
      return (await taskStore()).recoverLostTask(taskId);
    },

    // ---- Cron（P2：句柄**自持会话**，生命周期由调用方管理，与改动前一致）----
    createCronJobStore: async () => {
      const { CronJobStore } = await import('@modules/tasks/cron/CronJobStore');
      // T25-02 补（2026-10-25）：按**当前身份**取库（此前钉死 `resolveDbPath()` ⇒ 租户读到本地库）。
      const { resolveTenantDbPath } =
        await import('@openliri/infra/environment');
      const store = new CronJobStore(resolveTenantDbPath());
      return {
        init: () => store.init(),
        // 下列 2 处为**边界收窄**：app 侧 CronJob 是 interface（无隐式索引签名），
        // 结构上不可直接赋给端口的"松散可变记录" ⇒ 按既有约定在 Impl 内收窄
        loadJobs: async () => (await store.loadJobs()) as never,
        getJob: async (cronId: string) =>
          ((await store.getJob(cronId)) ?? null) as never,
        upsertJob: async (
          job: Record<string, unknown> & {
            schedule?: Record<string, unknown> | undefined;
          }
        ) => {
          await store.upsertJob(job as never);
        },
        deleteJob: async (cronId: string) => {
          await store.deleteJob(cronId);
        },
        getStats: () => store.getStats(),
        listEnabledJobs: () => store.listEnabledJobs(),
        close: () => store.close(),
      };
    },
    createCronService: async () => {
      const { CronService } = await import('@modules/tasks/cron/CronService');
      const { CronJobStore } = await import('@modules/tasks/cron/CronJobStore');
      const { resolveTenantDbPath } =
        await import('@openliri/infra/environment');
      const store = new CronJobStore(resolveTenantDbPath());
      await store.init();
      const service = new CronService(store);
      return {
        create: (input: Record<string, unknown>) =>
          service.create(input as never),
        update: (id: string, patch: Record<string, unknown>) =>
          service.update(id, patch as never),
        pause: (id: string, reason?: string) => service.pause(id, reason),
        resume: (id: string) => service.resume(id),
        runNow: (id: string) => service.runNow(id),
        delete: (id: string) => service.delete(id),
        close: () => service.close(),
      };
    },
    createCronDeliveryQueue: async () => {
      const { DeliveryQueue } =
        await import('@openliri/tasks/cron/DeliveryQueue');
      const { resolveTenantDbPath } =
        await import('@openliri/infra/environment');
      const queue = new DeliveryQueue(resolveTenantDbPath());
      return {
        init: () => queue.init(),
        getStats: () => queue.getStats(),
        close: () => queue.close(),
      };
    },
    createCronRunLog: async () => {
      const { CronRunLog } = await import('@openliri/tasks/cron/CronRunLog');
      // T25-02 补（2026-10-25）：同 `createCronJobStore`，库路径随当前身份。
      const { resolveTenantDbPath } =
        await import('@openliri/infra/environment');
      const runLog = new CronRunLog(resolveTenantDbPath());
      return {
        init: () => runLog.init(),
        queryPage: (opts: {
          jobId?: string | undefined;
          limit?: number | undefined;
          offset?: number | undefined;
          status?: 'ok' | 'failed' | undefined;
        }) => runLog.queryPage(opts),
        close: () => runLog.close(),
      };
    },
    wakeCronScheduler: async () => {
      const { wakeGlobalCronScheduler } =
        await import('@openliri/tasks/cron/GlobalCronScheduler');
      wakeGlobalCronScheduler();
    },
    getCronSchedulerStatus: async () => {
      const { isGlobalCronSchedulerStarted, getGlobalCronScheduler } =
        await import('@openliri/tasks/cron/GlobalCronScheduler');
      const started = isGlobalCronSchedulerStarted();
      const scheduler = getGlobalCronScheduler();
      // 与改动前判据逐字一致：started && scheduler 时才取状态，否则 null（调用方走静态回退）
      return started && scheduler ? scheduler.getStatus() : null;
    },
    computeNextCronRun: async (expr: string, nowMs: number) => {
      const { computeNextCronRun } = await import('@openliri/infra/utils/cron');
      return computeNextCronRun(expr, nowMs);
    },

    // ---- 任务编排 / 计划（P3：单例取用内聚 —— 规则 21）----
    initTaskOrchestrator: async () => {
      await (await orchestrator()).initialize();
    },
    getPlansByWorkspace: async (workspaceId: string) =>
      (await orchestrator()).getPlansByWorkspace(workspaceId),
    getAllPlans: async () => (await orchestrator()).getAllPlans(),
    createPlan: async (params: {
      description: string;
      stepDescriptions: string[];
      sessionId: string;
      workspaceId?: string | undefined;
    }) =>
      // 原调用点第 4/5 参恒为 undefined ⇒ 端口不收，此处按**原实参**补齐
      (await orchestrator()).createPlan(
        params.description,
        params.stepDescriptions,
        params.sessionId,
        undefined,
        undefined,
        params.workspaceId
      ),
    getPlan: async (planId: string) =>
      (await orchestrator()).getPlan(planId) ?? null,
    getPlanProgress: async (planId: string) =>
      (await orchestrator()).getPlanProgress(planId),
    abortPlan: async (planId: string) =>
      (await orchestrator()).abortPlan(planId),

    // ---- 任务流注册表（P3：单例取用内聚）----
    listTaskFlows: async () => (await flowRegistry()).getAllFlows(),
    getTaskFlow: async (flowId: string) =>
      (await flowRegistry()).getFlow(flowId),
    getTaskFlowStats: async () => (await flowRegistry()).getStats(),

    // ---- PDCA（P3-b）----
    listPdcaDecisionRows: async (limit: number) => {
      const { getSharedSqliteTaskStore } =
        await import('@modules/tasks/db/sharedTaskStore');
      // 原为 `new SqliteTaskStore()` 但从未 `init()` ⇒ 该端点一直抛错（D-100）
      return (await getSharedSqliteTaskStore()).listAuditLogByEvent(
        'pdca_decision',
        limit
      );
    },
    // GAI-3（2026-10-05）：app 侧已迁 SQLite（async）⇒ 端口**直通**（去掉多余 Promise 包装）
    readPdcaCheckpoint: async (taskId: string) =>
      (await pdcaBridge()).readPdcaCheckpoint(taskId),
    writePdcaCheckpoint: async (
      taskId: string,
      patch: Record<string, unknown>
    ) => (await pdcaBridge()).writePdcaCheckpoint(taskId, patch),
    syncPdcaWorkItemStatus: async (taskId: string, phase: string) =>
      // phase 原实参为字符串字面量（无端口侧静态类型可依）⇒ 边界收窄
      (await pdcaBridge()).syncPdcaWorkItemStatus(taskId, phase as never),
    writePdcaWorkItem: async (record: Record<string, unknown>) =>
      (await pdcaBridge()).writePdcaWorkItem(record),
    getPdcaCheckpointIndex: async () =>
      (await pdcaBridge()).getPdcaCheckpointIndex(),
    getPdcaStatusSets: async () => {
      const b = await pdcaBridge();
      return {
        terminal: b.PDCA_TERMINAL_STATUSES,
        terminalPhases: b.PDCA_TERMINAL_PHASES,
        active: b.PDCA_ACTIVE_STATUSES,
        awaitingApprovalPhases: b.PDCA_AWAITING_APPROVAL_PHASES,
      };
    },
    getPdcaOrchestrator: async (taskId: string) =>
      (await tasksModule()).getOrchestrator(taskId) ?? null,
    getOrCreatePdcaOrchestrator: async (taskId: string) =>
      (await tasksModule()).getOrCreateOrchestrator(taskId),
    listPdcaOrchestrators: async () =>
      (await tasksModule()).getAllOrchestrators(),
    // 2026-11-07（真机）：审计报告落盘读取（重启后恢复的唯一入口）
    readTaskAuditReport: async (taskId: string) =>
      (await tasksModule()).readAuditReportFile(taskId),

    // ---- 自唤醒 / pitfall / PDCA 直播 / 目标（P4）----
    listPendingWakes: async (sessionId: string) => {
      const svc = await selfWakeService();
      // 与改动前 `if (!selfWake) return undefined` 等价：未启动 ⇒ null（调用方省略该字段）
      if (!svc) return null;
      return svc.getPendingBySession(sessionId);
    },
    recordPitfall: async (input: {
      description: string;
      error: string;
      source: 'verifier';
      contextSig?: string | undefined;
    }) => {
      (
        await import('@modules/tasks/pitfalls/PitfallRegistry')
      ).pitfallRegistry.record(input);
    },
    emitPdcaLiveEvent: async (
      type: 'pdca:stage:phase' | 'pdca:stage:complete' | 'pdca:stage:fail',
      core: { sessionId?: string | undefined; taskId?: string | undefined },
      data: Record<string, unknown>
    ) => {
      const { emitPdcaLiveEvent } =
        await import('@modules/tasks/PdcaLiveEvents');
      // data 为 handler 侧拼装的松散字面量（无端口侧静态类型可依）⇒ 边界收窄
      await emitPdcaLiveEvent(type, core, data as never);
    },
    getTaskGoal: async (id: string) =>
      (await goalModule()).getTaskGoalStore().get(id),
    createTaskGoal: async (params: {
      objective: string;
      sessionId?: string | undefined;
      tokenBudget?: number | undefined;
      id?: string | undefined;
    }) => (await goalModule()).getTaskGoalStore().create(params),
    listActiveTaskGoals: async (sessionId?: string | undefined) =>
      (await goalModule()).getTaskGoalStore().listActive(sessionId),
    listTaskGoalsBySession: async (sessionId: string) =>
      (await goalModule()).getTaskGoalStore().listBySession(sessionId),
    updateTaskGoalFields: async (
      id: string,
      changes: {
        objective?: string | undefined;
        tokenBudget?: number | undefined;
      },
      reason?: string | undefined
    ) =>
      // reason 原为原因码联合（无端口侧静态类型可依）⇒ 边界收窄
      (await goalModule())
        .getTaskGoalStore()
        .updateFields(id, changes, reason as never),
    isTerminalGoalStatus: async (status) =>
      (await goalModule()).isTerminalGoalStatus(status),
    markTaskGoalStatusChanged: async (
      id: string,
      to,
      reason?: string | undefined
    ) =>
      // reason 原为原因码联合（无端口侧静态类型可依）⇒ 边界收窄
      (await goalModule())
        .getTaskGoalStore()
        .markStatusChanged(id, to, reason as never),
    emitGoalStatusChanged: async (params) => {
      // reason 原为原因码联合（无端口侧静态类型可依）⇒ 边界收窄
      await (
        await goalEvents()
      ).emitGoalStatusChanged({
        ...params,
        reason: params.reason as never,
      });
    },
    emitGoalCreated: async (params: {
      goalId: string;
      objective: string;
      sessionId?: string | undefined;
      tokenBudget?: number | undefined;
    }) => {
      await (await goalEvents()).emitGoalCreated(params);
    },
    emitGoalUpdated: async (params: {
      sessionId?: string | undefined;
      goalId: string;
      changes: {
        objective?: string | undefined;
        tokenBudget?: number | undefined;
        runId?: string | undefined;
      };
      reason: string;
    }) => {
      // reason 原为原因码联合（无端口侧静态类型可依）⇒ 边界收窄
      await (
        await goalEvents()
      ).emitGoalUpdated({
        ...params,
        reason: params.reason as never,
      });
    },
  };
}

/**
 * 任务运维端口的看板卡片实现（从 `domainSnapshotOps.ts` 外移，避免单文件超过 2000 行硬限；
 * Phase 2 Task 2-1 新增 CAS 方法后触发 R04-001）。
 */
interface KanbanCardWrite {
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
}

export interface KanbanTaskStoreLike {
  loadKanbanCards(options?: { includeDeleted?: boolean }): Promise<unknown>;
  saveKanbanCard(card: KanbanCardWrite): Promise<void>;
  deleteKanbanCard(cardId: string): Promise<void>;
  updateKanbanCardColumn(
    cardId: string,
    columnId: string,
    sortOrder: number
  ): Promise<void>;
  updateKanbanCardIfRevision(
    card: KanbanCardWrite,
    expectedRevision: number
  ): Promise<boolean>;
}

export function createKanbanTaskOpsPort(
  taskStore: () => Promise<KanbanTaskStoreLike>
) {
  return {
    listKanbanCards: async (options?: { includeDeleted?: boolean }) =>
      (await taskStore()).loadKanbanCards(options),
    saveKanbanCard: async (card: KanbanCardWrite) => {
      await (await taskStore()).saveKanbanCard(card);
    },
    deleteKanbanCard: async (cardId: string) => {
      await (await taskStore()).deleteKanbanCard(cardId);
    },
    moveKanbanCard: async (
      cardId: string,
      columnId: string,
      sortOrder: number
    ) => {
      await (
        await taskStore()
      ).updateKanbanCardColumn(cardId, columnId, sortOrder);
    },
    updateKanbanCardIfRevision: async (
      card: KanbanCardWrite,
      expectedRevision: number
    ) => {
      return await (
        await taskStore()
      ).updateKanbanCardIfRevision(card, expectedRevision);
    },
  };
}
