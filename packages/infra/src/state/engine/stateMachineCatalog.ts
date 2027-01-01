/**
 * 状态机**定义目录**（State Machine Catalog）—— 状态机规范管理方案 阶段 1（2026-10-12）。
 *
 * ⚠️ **与 `StateMachineRegistry` 的分工（方案订正）**：`StateMachineRegistry` 是**运行时实例**
 * 注册表（按 id 存实例 / `gc` / `find`），**不是**定义目录 ⇒ 方案 v1.0 中「把状态机接入
 * `StateMachineRegistry`」的表述属**类别错误**，已订正为「登记到**本目录**」。
 *
 * 本模块 = **只读、无副作用、零语义变更**的**定义级清单**（「全仓有哪些状态机 / 各自状态 / 谁拥有」），
 * 用于满足验收①**可枚举**。
 *
 * 依赖约束：本文件**不导入任何域模块**（避免 `core←service` 倒挂）；与源码枚举的**一致性**由
 * `tests/state/stateMachineCatalog.test.ts` 动态载入断言（防目录漂移）。
 *
 * **取证口径 `verification`**（阶段 1.3 回仓取证）：
 * - `runtime-import`：源码**导出可运行时载入**的锚点（`as const` 数组 / `export enum`）⇒ 测试**逐项比对**；
 * - `source-read`：源码只有 **TS 类型联合**或**内联字面量**（无运行时锚点）⇒ 取值经**逐行阅读**取证，
 *   测试仅断言条目存在（**如实标注，不谎称有机器校验**）。
 */

/** 语义类别：持久化态 / 瞬态（工具执行中的人在环）/ 投影（只读广播） */
export type StateMachineKind = 'persistent' | 'transient' | 'projection';

/** 取值取证方式（见文件头说明） */
export type StateMachineVerification = 'runtime-import' | 'source-read';

/** 运行时锚点（供测试动态载入比对；`kind==='runtime-import'` 时必填） */
export interface StateMachineVerifyRef {
  /** 仓库相对路径（ts 源码文件） */
  module: string;
  /** 导出名（`as const` 数组名，或 `enum` 名） */
  exportName: string;
  /** 锚点形态：数组直接比对；enum 取 `Object.values` 比对；objectKeys 取 `Object.keys` 比对（转移规则表） */
  anchor: 'array' | 'enum' | 'objectKeys';
}

/** 定义目录条目 */
export interface StateMachineEntry {
  /** 目录内唯一标识 */
  id: string;
  /** 人读名称 */
  title: string;
  /** 语义类别 */
  kind: StateMachineKind;
  /** 事实源文件（**已回仓取证**） */
  sourceFile: string;
  /** 状态取值（**逐项与源码核对**） */
  states: readonly string[];
  /** 取值取证方式 */
  verification: StateMachineVerification;
  /** 运行时锚点（可选；见 `verification`） */
  verifyRef?: StateMachineVerifyRef;
  /** 是否有集中的转移函数（单一转移事实源） */
  hasTransitionFn: boolean;
  /**
   * 责任域（**模块名**，不写个人）。2026-11-24 治理方案 R09-007 起必填。
   */
  owner: string;
  /**
   * 状态落盘方式（治理方案 R09-007 起必填）：
   * `memory` = 进程内，不跨重启；`json-file` / `sqlite` = 持久化。
   */
  persistence: 'none' | 'memory' | 'json-file' | 'sqlite';
  /**
   * 转移规则表锚点（可选）。有导出规则表的机器必须给出 —— R09-008 会载入并校验
   * 「键集合 = `states`、目标 ⊆ `states`」。手写机（转移集中在 CAS/UPDATE 函数里）可缺省，
   * 但须在 note 写明集中实现位置。
   */
  transitionRules?: { module: string; exportName: string };
  /**
   * 终态集合（治理方案 R09-007 起必填）：进入后不应再转移；无终态写 `[]`。
   */
  terminalStates: readonly string[];
  /**
   * 重启对账策略（`persistence !== 'none'` 时必填，R09-009）：
   * `none` 仅用于无恢复动作的机器（须在 note 说明理由）。
   */
  reconcile?: {
    strategy:
      | 'none'
      | 'ttl-sweep'
      | 'startup-reset'
      | 'startup-rescan'
      | 'cas-requeue'
      | 'heartbeat-rescan'
      | 'derive-on-read';
    /** 证据锚点：`文件#函数/类` */
    evidence: string;
  };
  /** 消费该状态的派生实现（可选；治理方案 R09-011 的目标登记面） */
  derivedViews?: readonly string[];
  /**
   * 转移审计声明（治理方案 R09-013 / P2-1，`persistence !== 'none'` 时必填）：
   * - `session-event`：每次转移落结构化会话事件（`event` 为事件名；`state/transition` 为通用审计）；
   * - `exempt`：**不落**会话事件，必须写明理由（无会话维度 / 已有本地审计 / 无真实写点等）。
   */
  audit?:
    | {
        mode: 'session-event';
        event: string;
        /** 发射点证据：`文件#符号`（R09-013 门禁校验文件存在且符号出现） */
        evidence?: string;
        note?: string;
      }
    | { mode: 'exempt'; reason: string };
  /** 前端对应实现（可选；治理方案 R09-012 的跨端对齐面） */
  crossEnd?: { clientFile: string; mapping: 'identical' | 'projection' };
  /** 补充说明（同名不同物 / 双事实源等） */
  note?: string;
}

/**
 * **已取证登记**（阶段 1.3 完成；2026-11-24 治理方案 P0-1 扩为 **16 台**，
 * 2026-12-09 P1-3 新增 `cronJob` ⇒ **17 台**：
 * 补齐 `stream` / `backgroundTask` 两台已接入引擎、此前只在豁免清单的机器，并为全部条目
 * 增加 `owner` / `persistence` / `terminalStates` / `reconcile` 等治理字段）。
 */
export const STATE_MACHINES: readonly StateMachineEntry[] = [
  {
    id: 'execution',
    title: '执行状态机（Execution）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/execution/types.ts',
    states: [
      'QUEUED',
      'RUNNING',
      'WAITING_USER',
      'CANCEL_REQUESTED',
      'CANCELLED',
      'COMPLETED',
      'FAILED',
      'STALE',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/execution/types.ts',
      exportName: 'EXECUTION_STATUSES',
      anchor: 'array',
    },
    hasTransitionFn: true,
    owner: 'execution',
    persistence: 'sqlite',
    transitionRules: {
      module: 'packages/service/src/execution/types.ts',
      exportName: 'EXECUTION_TRANSITIONS',
    },
    terminalStates: ['CANCELLED', 'COMPLETED', 'FAILED', 'STALE'],
    reconcile: {
      strategy: 'heartbeat-rescan',
      evidence: 'packages/service/src/execution/ExecutionManager.ts#recover',
    },
    audit: {
      mode: 'session-event',
      event: 'execution/status_changed',
      evidence: 'packages/service/src/execution/ExecutionManager.ts#emitStatus',
    },
    derivedViews: [
      'packages/service/src/execution/executionProjection.ts#projectExecutionStatus',
    ],
  },
  {
    id: 'toolCall',
    title: '工具调用状态机（ToolCall）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/execution/types.ts',
    states: ['running', 'completed', 'failed', 'unknown'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/execution/types.ts',
      exportName: 'TOOL_CALL_STATUSES',
      anchor: 'array',
    },
    hasTransitionFn: true,
    owner: 'execution',
    persistence: 'sqlite',
    terminalStates: ['completed', 'failed', 'unknown'],
    reconcile: {
      strategy: 'heartbeat-rescan',
      evidence: 'packages/service/src/execution/ExecutionManager.ts#recover',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence:
        'packages/service/src/execution/ExecutionManager.ts#auditToolCall',
    },
    crossEnd: {
      clientFile: 'client/src/stores/chat/toolOutcome.ts',
      mapping: 'projection',
    },
    note: '转移集中在 `ExecutionStore.settleToolCall` / `ExecutionManager.recover`（手写机，无规则表）—— 恢复期把副作用不可知的调用结算为 `unknown`（P0-4）。',
  },
  {
    id: 'budgetMode',
    title: '预算档位（BudgetMode）',
    kind: 'persistent',
    sourceFile: 'packages/query/src/query/dailyBudgetSnapshot.ts',
    states: ['normal', 'report_only', 'locked'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'query',
    persistence: 'json-file',
    terminalStates: [],
    reconcile: {
      strategy: 'startup-reset',
      evidence: 'packages/query/src/query/DailyBudgetManager.ts#restore',
    },
    audit: {
      mode: 'exempt',
      reason:
        '模式按当日用量**读时计算**（`_computeState`），不落盘、无独立写点；全局单机无会话维度，已有日志 + `alert:triggered` 告警出口。',
    },
    note: '**已于 2026-10-12 去重（阶段 1.3 隐患修复）**：单一事实源 = `dailyBudgetSnapshot.ts:31`（`export type`）；`DailyBudgetManager.ts` 已改为 `import type`（不再本地重声明）；前端镜像 `client/src/services/usageService.ts:113` 改名 `DailyBudgetMode`。',
  },
  {
    id: 'dedupProcess',
    title: 'dedup 消息处理态（MessageProcessingState）',
    kind: 'persistent',
    sourceFile: 'packages/channels/src/channels/dedup/types.ts',
    states: ['RECEIVED', 'ADMITTED', 'REJECTED'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'channels',
    persistence: 'sqlite',
    terminalStates: ['ADMITTED', 'REJECTED'],
    reconcile: {
      strategy: 'ttl-sweep',
      evidence: 'packages/channels/src/channels/dedup/index.ts#configureDedup',
    },
    audit: {
      mode: 'exempt',
      reason:
        '去重发生在**会话创建之前**（键 `channelId:senderId:messageId`），无 sessionId 可挂；残留由 TTL sweep 回收。',
    },
    note: '有导出数组 `MESSAGE_PROCESSING_STATES`（现定义于 `channels/dedup/types.ts`，由 `index.ts` 重导出），但该模块同时构建 DedupStore（导入即触 DB）⇒ **不在测试中动态载入**，取值经源码阅读取证。',
  },
  {
    id: 'goal',
    title: '任务目标状态（TaskGoalStatus）',
    kind: 'persistent',
    sourceFile: 'shared/types/goal-types.ts',
    states: [
      'active',
      'blocked',
      'completed',
      'budget_limited',
      'failed',
      'cancelled',
    ],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'tasks',
    persistence: 'sqlite',
    terminalStates: ['completed', 'budget_limited', 'failed', 'cancelled'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence:
        'app/src/tasks/goal/goalStartupResume.ts#resolveStartupGoalResume',
    },
    audit: {
      mode: 'session-event',
      event: 'goal/status_changed',
      evidence:
        'packages/tasks/src/tasks/goal/GoalEvents.ts#emitGoalStatusChanged',
    },
    note: '定义在 `shared/types`（`:26`），经 `app/src/types/goal.ts:17` 再导出；同目录另有**同名不同物** `goalSettlementTypes.ts:22`（批次落定结果，见 `BOUNDARY_STATE_MACHINES`）。',
  },
  {
    id: 'workflowStopReason',
    title: 'Workflow 停止原因（WorkflowStopReason）',
    kind: 'persistent',
    sourceFile: 'packages/workflow/src/workflow/types.ts',
    states: ['completed', 'cancelled', 'error'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'workflow',
    persistence: 'memory',
    terminalStates: ['completed', 'cancelled', 'error'],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/workflow/src/workflow/types.ts#WorkflowRunResult',
    },
    audit: {
      mode: 'session-event',
      event: 'assistant/workflow_run_end',
      evidence: 'packages/workflow/src/workflow/WorkflowRunEvents.ts#toRunEnd',
      note: 'run 结束事件的载荷已含 `stopReason`（`WorkflowRunEvents.ts`）。',
    },
    note: '同文件另有步骤级 `WorkflowStepOutcome`（见 workflowStepOutcome 条目，4 值不同）—— 属不同粒度，未合并。',
  },
  {
    id: 'workflowStepOutcome',
    title: 'Workflow 步骤结果（WorkflowStepOutcome）',
    kind: 'projection',
    sourceFile: 'packages/workflow/src/workflow/types.ts',
    states: ['completed', 'failed', 'cancelled', 'skipped'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'workflow',
    persistence: 'memory',
    terminalStates: ['completed', 'failed', 'cancelled', 'skipped'],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/workflow/src/workflow/types.ts#WorkflowStepOutcome',
    },
    audit: {
      mode: 'session-event',
      event: 'assistant/workflow_step_end',
      evidence: 'packages/workflow/src/workflow/WorkflowRunEvents.ts#toStepEnd',
      note: '步骤结束事件载荷携带 `outcome`（含 Phase 1 新增 `skipped`）。',
    },
    note: 'Phase 1 Task 1-1：条件不满足/上游失败/空扇出为 `skipped`；步骤结束载荷另带 `attempts`。',
  },
  {
    id: 'teamTaskStatus',
    title: '团队任务板状态（TeamTaskStatus）',
    kind: 'persistent',
    sourceFile: 'packages/tool-task/src/tool-task/KanbanTool/kanbanBoard.ts',
    states: ['pending', 'in_progress', 'completed', 'deleted'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'tool-task',
    persistence: 'sqlite',
    terminalStates: ['completed', 'deleted'],
    reconcile: {
      // 状态不独立落盘，按 column_id / deleted_at 读时派生 ⇒ 无需启动回写
      strategy: 'derive-on-read',
      evidence:
        'packages/tool-task/src/tool-task/KanbanTool/kanbanBoard.ts#deriveTeamTaskStatus',
    },
    audit: {
      mode: 'exempt',
      reason:
        '任务板状态由 column_id + deleted_at 派生，不独立持久化；变更经 kanban 工具/HTTP 广播 kanban:* 事件（当前为 SSE 广播，非会话事件）。',
    },
    note: '状态不另存第二事实源；由 `column_id`（done=completed / in_progress=in_progress / 其它=pending）与 `deleted_at`（墓碑）派生。',
  },
  {
    id: 'appState',
    title: '应用状态（AppState 4 态）',
    kind: 'persistent',
    sourceFile: 'packages/infra/src/state/app/types.ts',
    states: ['idle', 'busy', 'paused', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/infra/src/state/app/types.ts',
      exportName: 'AppState',
      anchor: 'enum',
    },
    hasTransitionFn: true,
    owner: 'app-state',
    persistence: 'json-file',
    terminalStates: [],
    reconcile: {
      strategy: 'startup-reset',
      evidence:
        'packages/infra/src/state/app/AppLifecycle.ts#restoreFromSnapshot',
    },
    audit: {
      mode: 'exempt',
      reason:
        '全局单机状态（MACHINE_ID=`app`），无会话维度；转移已由 SSE `app:state` 广播 + 快照落盘（`persistSnapshot`）。',
    },
    note: '**同名不同物**：`app/src/appState/AppState.ts:145` 另有 `interface AppState`（zustand 存储接口），勿混。',
  },
  {
    id: 'appInstall',
    title: '应用安装状态（marketplace / plugin）',
    kind: 'persistent',
    sourceFile: 'app/src/appState/AppState.ts',
    states: ['pending', 'installing', 'installed', 'failed'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'app-state',
    persistence: 'memory',
    terminalStates: ['installed', 'failed'],
    reconcile: {
      strategy: 'none',
      evidence: 'app/src/appState/AppState.ts#AppInstallStatus',
    },
    audit: {
      mode: 'exempt',
      reason:
        '无生产写入点（仅类型 + zustand 默认值），不存在可审计的转移实现。',
    },
    note: '**已于 2026-10-12 抽为命名类型（阶段 1.3 隐患修复）**：`export type AppInstallStatus`（`AppState.ts`），原 `:253`/`:259` 两处内联重复已消除。',
  },
  {
    id: 'sessionState',
    title: '会话状态机（SessionState **3 态**）',
    kind: 'persistent',
    sourceFile: 'packages/infra/src/state/session/types.ts',
    states: ['idle', 'running', 'requires_action'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/infra/src/state/session/types.ts',
      // 3 态为**类型联合**（无 enum）⇒ 运行时锚点取转移规则表的**键**（`anchor: 'objectKeys'`）
      exportName: 'SESSION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'session',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/infra/src/state/session/types.ts',
      exportName: 'SESSION_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'startup-reset',
      // 2026-11-24（P2）：原指向 `SessionStateBridge`（无事件发布方的死轨）⇒ 改为**真实**持有
      // 机器实例的唯一处（`ChatManager` 经 `SessionRuntimeState` 取/建）。
      evidence:
        'app/src/chat/manager/sessionRuntimeState.ts#SessionRuntimeState',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence:
        'packages/infra/src/state/session/SessionStateMachine.ts#SessionStateMachine',
    },
    note: '**阶段 3（2026-10-12）8 态 → 3 态收敛（用户裁定）**：旧 `SessionState` 8 态枚举与 `toSimplifiedState()` 已删除（前者零消费者、后者失输入类型）；折叠映射 = `IDLE/COMPLETED/ARCHIVED/ABORTED→idle`、`RUNNING→running`、`REQUIRES_ACTION/PAUSED/ERROR→requires_action`。**无终态**（`idle` 可再 `start()` ⇒ 生命周期成环，`isTerminal()` 恒 `false`）。历史事实源（活）：`ChatManager`（`SessionRuntimeState` 取/建机器）· `ChatOrchestrator.sendMessage`（`start/finish`）· `streamMessagePrepare`（流式 `start`）· `streamFinalize`（`pause/finish`）。2026-11-24：原 `SessionStateBridge` 按 CD01–CD06 摘除（其订阅的生命周期事件全仓无发布方，实例从不被读取）。`packages/service/src/session/models/SessionState.ts:44` 另有**同名不同物**（类 + `SESSION_STATES` 集合），见 `BOUNDARY_STATE_MACHINES`。',
  },
  {
    id: 'task',
    title: '任务状态机（TaskStatus 7 态）',
    kind: 'persistent',
    sourceFile: 'packages/kernel/src/core/taskStatus.ts',
    states: [
      'pending',
      'running',
      'blocked',
      'completed',
      'failed',
      'killed',
      'lost',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/kernel/src/core/taskStatus.ts',
      exportName: 'TaskStatus',
      anchor: 'enum',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'sqlite',
    transitionRules: {
      module: 'packages/infra/src/state/task/TaskStateMachine.ts',
      exportName: 'TASK_TRANSITIONS',
    },
    terminalStates: ['completed', 'failed', 'killed', 'lost'],
    reconcile: {
      strategy: 'startup-reset',
      evidence:
        'packages/tasks/src/tasks/TaskRegistry.ts#recoverRunningTasksAfterRestart',
    },
    audit: {
      mode: 'exempt',
      reason:
        '`TaskState` 无 sessionId（仅可选 `metadata.sessionKey`，生产未写入）；转移已落 TaskRegistry 本地审计（`task_audit` 表 + `audit.jsonl`，含 from/to/reason）。',
    },
    note: '**同名不同物**：`app/src/components/TaskListV2.tsx:9` 另有 6 态 UI 词汇表（含 `ALL_TASK_STATUSES`），见 `BOUNDARY_STATE_MACHINES`。',
  },
  {
    id: 'toolExecutionTransient',
    title: '工具执行瞬态（requires_approval / awaiting_approval）',
    kind: 'transient',
    sourceFile: 'packages/infra/src/utils/toolContract/ToolResult.ts',
    states: ['requires_approval', 'awaiting_approval'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'execution',
    persistence: 'memory',
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/utils/toolContract/ToolResult.ts#ToolExecutionStatus',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence:
        'app/src/chat/services/toolApprovalOutcome.ts#resolveToolApprovalOutcome',
    },
    note: '按方案阶段 2.3 裁断：**工具执行瞬态**，**不进** `ToolCallStatus` 持久化枚举。**已于 2026-10-12 消除裸字面量（阶段 1.3 隐患修复）**：`awaiting_approval` 唯一事实源 = `ToolExecutionService.ts` 的 `TRANSIENT_AWAITING_APPROVAL` 常量（原 2 处裸字面量已替换）；`requires_approval` 唯一事实源 = `ToolExecutionStatus.REQUIRES_APPROVAL`（`ToolResult.ts:12`，原比较处的裸字符串已替换）。',
  },
  {
    id: 'stepVerdict',
    title: 'PDCA 步骤结论标记（StepVerdict 4 值）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/stepVerdict.ts',
    states: ['step_done', 'step_blocked', 'step_partial', 'step_unverified'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/stepVerdict.ts',
      exportName: 'STEP_VERDICTS',
      anchor: 'array',
    },
    hasTransitionFn: false,
    owner: 'tasks',
    // 无独立状态存储：verdict 是步骤产出的解析标记，随计划落盘；无恢复动作 ⇒ none
    persistence: 'none',
    terminalStates: [
      'step_done',
      'step_blocked',
      'step_partial',
      'step_unverified',
    ],
    note: '2026-11-02 新增：编排步骤的**目标达成判定**（与 `PlanStep.status` 正交 —— 前者是"目标是否达成"，后者是"执行到哪一步"）。来源是步骤产出末行的结构化标记，**不对自然语言做关键词匹配**（CS02）。`step_unverified` = 未提供标记，既有计划沿用 completed 口径但**不计入"执行完成"播报**。取值带 `step_` 前缀：`done/blocked/partial` 是跨域通用词，直接登记会把 dream/sandbox/compaction 等既有出现点一并划入词汇表。',
  },
  {
    id: 'selfWake',
    title: '自唤醒状态机（SelfWake）',
    kind: 'persistent',
    sourceFile: 'packages/tasks/src/tasks/selfwake/types.ts',
    states: ['pending', 'due', 'firing', 'fired', 'failed', 'expired'],
    verification: 'source-read',
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'json-file',
    terminalStates: ['fired', 'failed', 'expired'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence:
        'packages/tasks/src/tasks/selfwake/SelfWakeService.ts#recoverOverdueWakes',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence: 'packages/tasks/src/tasks/selfwake/WakeStore.ts#updateEntry',
    },
    note: '2026-11-24（批次 2 / A3）登记：转移实现集中在 `WakeStore`（`tryMarkFiring` / `requeueAfterFailure` / `expireStale` / `recoverStaleFiring`）。`pending|due` = 待触发（`pendingWake` 投影只认这两态）；`firing` = 单进程 CAS 中间态（防 tick 重扫与短时 timer 双续跑，崩溃后启动期复位）；`fired|failed|expired` = 终态（`gc` 按 `firedAt/failedAt/expiredAt` 裁剪）。',
  },
  {
    id: 'effectQueue',
    title: '统一 effects 队列条目状态（4 值）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/effects/types.ts',
    states: [
      'effect_pending',
      'effect_attempting',
      'effect_settled',
      'effect_failed',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/effects/types.ts',
      exportName: 'EFFECT_STATUSES',
      anchor: 'array',
    },
    hasTransitionFn: false,
    owner: 'tasks',
    persistence: 'sqlite',
    terminalStates: ['effect_settled', 'effect_failed'],
    reconcile: {
      strategy: 'ttl-sweep',
      evidence: 'app/src/tasks/effects/EffectQueue.ts#claimOne',
    },
    audit: {
      mode: 'exempt',
      reason:
        '队列表**无 session 列**（`payload` 仅可选 `channelSessionId`，非一等维度）；转移由陈旧窗口重领（`claimOne`）恢复，属队列机械态而非业务状态。',
    },
    note: 'P38（2026-11-02）：`effect_pending → effect_attempting → effect_settled | effect_failed`。`effect_attempting` 只在原子领取后出现（崩溃后由陈旧窗口重领，`restored=1` 标记"可能已发出"）；`later` **不是状态**（只前移 due，回 pending）；连续失败达每类上限（`reply` 8，其余 `FAILURES_BEFORE_ERROR`=3）才进入 failed。取值带 `effect_` 前缀：`pending/settled/failed` 是跨域通用词，直接登记会把 chat/query/utils 既有 `settled` 出现点一并划入词汇表（与 P33 的 `step_` 同款教训）。',
  },
  {
    id: 'inboxApproval',
    title: '收件箱审批状态机（InboxItemStatus）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/runtime/InboxManager.ts',
    states: ['pending', 'processing', 'replied', 'expired', 'dismissed'],
    verification: 'source-read',
    hasTransitionFn: true,
    owner: 'inbox',
    persistence: 'sqlite',
    terminalStates: ['replied', 'expired', 'dismissed'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence:
        'packages/service/src/runtime/inboxApproval.ts#reconcileStuckApprovalSessions',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence:
        'packages/service/src/runtime/inbox/stateAudit.ts#auditInboxStatusChange',
    },
    note: '2026-11-24（P0-2 补登记，P0-1 遗漏）：`pending → processing`（CAS 抢锁）→ `replied | expired | dismissed`；`processing` 超时 10min 由过期扫描回收，落地失败回滚 `pending`（批次 1 / A1）。状态用**单数常量**（`INBOX_STATUS_*`）而非 `*_STATUSES` 数组 ⇒ 不被 R09-006 捕获，属"只漏报"盲区。',
  },
  {
    id: 'plan',
    title: '计划生命周期（Plan.status）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/TaskOrchestrator.ts',
    states: ['pending', 'running', 'completed', 'failed', 'aborted'],
    verification: 'source-read',
    hasTransitionFn: false,
    owner: 'tasks',
    persistence: 'sqlite',
    terminalStates: ['completed', 'failed', 'aborted'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence:
        'app/src/tasks/plan/planStartupResume.ts#resolveStartupPlanResume',
    },
    audit: {
      mode: 'session-event',
      event: 'state/transition',
      evidence: 'app/src/tasks/plan/planStatusAudit.ts#auditPlanStatusChange',
    },
    note: '2026-11-24（P0-2 补登记）：`status` 为类型联合（`TaskOrchestrator.ts:163`），另有两个**正交子态**：`paused`（`running` 的等待审批子态，布尔）与 `acceptance`（`pending/accepted/rejected`，见 `pending-acceptance-state-machine.md`）—— 均不并入本状态集，避免词义混叠。',
  },
  {
    id: 'stream',
    title: '流生命周期状态机（StreamState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/streaming/types.ts',
    states: ['idle', 'streaming', 'paused', 'completed', 'error', 'cancelled'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/streaming/types.ts',
      exportName: 'StreamState',
      anchor: 'enum',
    },
    hasTransitionFn: true,
    owner: 'streaming',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/streaming/StreamStateMachine.ts',
      exportName: 'STREAM_TRANSITIONS',
    },
    terminalStates: ['completed', 'error', 'cancelled'],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/service/src/streaming/Stream.ts#Stream',
    },
    audit: {
      mode: 'exempt',
      reason:
        '`Stream` 实例不持有 sessionId（service 流式管道，宿主按 streamId 关联）；转移经引擎 `onStateChange` 可订阅，宿主侧已有流式事件兜底。',
    },
    note: '2026-11-24（P0-1）从豁免升级为登记：引擎实例由 `Stream` 创建（`Stream.ts:59,247`），进程内状态、不跨重启 ⇒ 无启动对账。**已知漂移**：`types.ts:282-293` 的 `StreamStateTransition` 类型联合缺 `ERROR→STREAMING`，而规则表允许 —— 由 R09-008（P0-2）校验规则表自洽并推动对齐。',
  },
  {
    id: 'backgroundTask',
    title: '后台任务状态机（BackgroundTaskState）',
    kind: 'persistent',
    sourceFile:
      'packages/infra/src/state/background/BackgroundTaskStateMachine.ts',
    states: ['idle', 'running', 'skipped', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/infra/src/state/background/BackgroundTaskStateMachine.ts',
      exportName: 'BackgroundTaskState',
      anchor: 'enum',
    },
    hasTransitionFn: true,
    owner: 'background-tasks',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/infra/src/state/background/BackgroundTaskStateMachine.ts',
      exportName: 'BACKGROUND_TASK_TRANSITIONS',
    },
    // 规则表允许 completed/failed 再回 running/idle（下一轮）⇒ 出度非 0，按引擎口径**无终态**
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/state/background/BackgroundTaskStateMachine.ts#getBackgroundTaskStateMachine',
    },
    audit: {
      mode: 'exempt',
      reason:
        '进程内后台任务机（DreamEngine 等经 Registry 复用），实例无会话维度；运行结果由各任务自身事件/日志记录。',
    },
    note: '2026-11-24（P0-1）从豁免升级为登记：实例经 `StateMachineRegistry` 注册（DreamEngine 等消费），进程内运行态；`skipped` 非终态（可回 `running`/`idle`）；`completed`/`failed` 也允许回到 `running`（下一轮）⇒ 按出度无终态。',
  },
  {
    id: 'cronJob',
    title: '定时任务状态机（CronJob）',
    kind: 'persistent',
    sourceFile: 'packages/tasks/src/tasks/cron/types.ts',
    states: ['scheduled', 'running', 'paused', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/tasks/src/tasks/cron/types.ts',
      exportName: 'CRON_JOB_STATE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'sqlite',
    transitionRules: {
      module: 'packages/tasks/src/tasks/cron/types.ts',
      exportName: 'CRON_JOB_STATE_TRANSITIONS',
    },
    terminalStates: ['completed'],
    reconcile: {
      strategy: 'heartbeat-rescan',
      evidence:
        'packages/tasks/src/tasks/cron/CronScheduler.ts#recoverInterruptedJobs',
    },
    audit: {
      mode: 'exempt',
      reason:
        '系统级定时任务无会话维度；状态变更经 markJobRunning / finishJobRun / updateJobState 落 SQLite 并记日志，不落会话事件。',
    },
    note: '运行结束 `running → scheduled` 走专用 `CronJobStore.finishJobRun`（不进通用转移表，避免 resumeJob 对运行中作业放行）；`completed` 为唯一终态（isTerminalCronState）。',
  },
  {
    id: 'planArtifact',
    title: '计划审阅工件状态机（PlanArtifact）',
    kind: 'persistent',
    sourceFile: 'packages/infra/src/utils/contracts/planArtifact.ts',
    states: ['pending_review', 'revision_requested', 'rejected', 'approved'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/infra/src/utils/contracts/planArtifact.ts',
      exportName: 'PLAN_ARTIFACT_STATUSES',
      anchor: 'array',
    },
    hasTransitionFn: true,
    owner: 'session',
    persistence: 'json-file',
    terminalStates: [],
    reconcile: {
      strategy: 'derive-on-read',
      evidence:
        'packages/infra/src/utils/contracts/planArtifact.ts#resolvePlanArtifactFromMetadata',
    },
    audit: {
      mode: 'session-event',
      event: 'plan/artifact',
      evidence:
        'app/src/chat/manager/facadeWiring.ts#registerPlanReviewHandler',
    },
    note: '计划产物存于会话 metadata.planArtifact；nextPlanArtifactSubmission 可重开 pending_review ⇒ 无绝对终态。转移函数：nextPlanArtifactSubmission / applyPlanArtifactApproval / requestPlanArtifactRevision / rejectPlanArtifact。',
  },
  {
    id: 'bridgeConnection',
    title: '桥接连接状态（BridgeState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/bridge/state/BridgeStateStore.ts',
    states: ['ready', 'connected', 'reconnecting', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/bridge/state/BridgeStateStore.ts',
      exportName: 'BRIDGE_STATE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'bridge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/bridge/state/BridgeStateStore.ts',
      exportName: 'BRIDGE_STATE_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/service/src/bridge/state/BridgeStateStore.ts#BridgeStateStore',
    },
    audit: {
      mode: 'exempt',
      reason:
        '进程内桥接连接态（单例无会话维度）；状态变更经 Store 订阅通知 + 状态机引擎日志记录，无持久化转移审计需求。',
    },
    note: '2027-01-02（SM-2 Connection 域迁移）：`bridgeState` 由统一 `StateMachine` 引擎驱动（id=`bridge:connection`，注册到 StateMachineRegistry），`/v1/state/all` 可见；四态均可复位/重连 ⇒ 无终态。原直接 `setState({bridgeState})` 写点（PollManager/HeartbeatManager）已收敛到 `setBridgeState`。',
  },
  {
    id: 'connectionMonitor',
    title: '前端连接监测状态（ConnectionState）',
    kind: 'persistent',
    sourceFile: 'client/src/services/connectionMonitor.ts',
    states: ['connected', 'disconnected', 'reconnecting', 'offline'],
    verification: 'source-read',
    hasTransitionFn: true,
    owner: 'client-connection',
    persistence: 'memory',
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'client/src/services/connectionMonitor.ts#connectionMonitor',
    },
    audit: {
      mode: 'exempt',
      reason:
        '前端本地连接态（跨进程无法注册后端 StateMachineRegistry，文件头注既有裁定）；转移历史由模块内 history（上限 20）与日志记录。',
    },
    note: '2027-01-02（SM-2 补登记）：前端本地轻量状态机（规则表 TRANSITIONS + isAllowedConnectionTransition）；此前 client/src 不在扫描面导致漏登。',
  },
  {
    id: 'capabilityPack',
    title: '可选能力包生命周期（CapabilityPackState）',
    kind: 'persistent',
    sourceFile: 'app/src/tools/packs/types.ts',
    states: ['unloaded', 'installed', 'enabled', 'loaded'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tools/packs/types.ts',
      exportName: 'CAPABILITY_PACK_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tools',
    persistence: 'json-file',
    transitionRules: {
      module: 'app/src/tools/packs/types.ts',
      exportName: 'CAPABILITY_PACK_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'startup-rescan',
      evidence:
        'app/src/tools/packs/CapabilityPackRegistry.ts#restorePersistedStates',
    },
    audit: {
      mode: 'exempt',
      reason:
        '能力包状态为工具面本地生命周期（无会话维度）；变更经 registry 持久化到 state JSON 并由状态机引擎日志记录，非会话级审计对象。',
    },
    note: '2027-01-02（P1 迁移）：`CapabilityPackRegistry` 的 states Map 改为 `StateMachine<CapabilityPackState>`，每 pack 注册 id=`capabilityPack:<instance>:<packId>`；持久化恢复经 `restorePersistedStates` 重放；load 失败回退 enabled。',
  },
  {
    id: 'channelSession',
    title: '通道会话状态（ChannelSessionStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/channels/src/channels/session/ChannelSessionManager.ts',
    states: ['active', 'idle', 'waiting', 'closed', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/channels/src/channels/session/ChannelSessionManager.ts',
      exportName: 'CHANNEL_SESSION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'channels',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/channels/src/channels/session/ChannelSessionManager.ts',
      exportName: 'CHANNEL_SESSION_TRANSITIONS',
    },
    terminalStates: ['closed'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/channels/src/channels/session/ChannelSessionManager.ts#ChannelSessionManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '通道会话无 LIRI 会话事件维度；变更经 ChannelEventBus 的 SESSION_UPDATED/CLOSED/TIMEOUT 事件广播并由状态机引擎日志记录。',
    },
    note: '2027-01-02（P1 迁移）：每会话一台 `StateMachine<ChannelSessionStatus>`，注册 id=`channel:session:<sessionId>`，会话回收（cleanIdle）时注销；`closed` 为终态（再迁移 fail-fast）。',
  },
  {
    id: 'voiceSession',
    title: '语音会话生命周期（VoiceSessionState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/voice/types.ts',
    states: [
      'idle',
      'connecting',
      'connected',
      'active',
      'rotating',
      'disconnected',
      'error',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/voice/types.ts',
      exportName: 'VOICE_SESSION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'voice',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/voice/types.ts',
      exportName: 'VOICE_SESSION_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/service/src/voice/VoiceSession.ts#VoiceSession',
    },
    audit: {
      mode: 'exempt',
      reason:
        '语音会话状态经 WebSocket `session.state_change` 事件推送 + 状态机引擎日志；清理时注销 Registry，无 session/transition 事件维度。',
    },
    note: '2027-01-02（P1 迁移）：`VoiceSession` 内部 `_state` 改为 `StateMachine<VoiceSessionState>`（id=`voice:session:<connectionId>`），`VoiceEventBus` 保留为通知镜像（`setState/currentState`）；清理（关闭/错误）时注销机器。',
  },
  {
    id: 'mcpTransport',
    title: 'MCP 传输连接状态（MCPClientState）',
    kind: 'persistent',
    sourceFile: 'packages/mcp/src/mcp/types/index.ts',
    states: [
      'disconnected',
      'connecting',
      'connected',
      'authenticating',
      'ready',
      'error',
      'disconnecting',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/mcp/src/mcp/transports/MCPTransport.ts',
      exportName: 'MCP_TRANSPORT_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'mcp',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/mcp/src/mcp/transports/MCPTransport.ts',
      exportName: 'MCP_TRANSPORT_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/mcp/src/mcp/transports/MCPTransport.ts#MCPTransport',
    },
    audit: {
      mode: 'exempt',
      reason:
        'MCP 传输连接态为进程内协议连接（无会话维度）；状态变更经状态机引擎日志记录，连接生命周期由传输实现管理。',
    },
    note: '2027-01-02（P1 迁移）：`_state` 与 `connected` 布尔字段改为 `StateMachine<MCPClientState>`（id=`mcp:transport:<n>`）；子类既有 `this.connected = true/false` 经受控 setter 走转移表；`isConnected()` 由状态派生。',
  },
  {
    id: 'stage',
    title: '阶段链阶段状态（StageStatus）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/stageStatus.ts',
    states: ['pending', 'running', 'awaiting_approval', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/stageStatus.ts',
      exportName: 'STAGE_STATUS_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'json-file',
    transitionRules: {
      module: 'app/src/tasks/stageStatus.ts',
      exportName: 'STAGE_STATUS_TRANSITIONS',
    },
    terminalStates: ['completed'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence: 'app/src/tasks/StageOrchestrator.ts#fromCheckpoint',
    },
    audit: {
      mode: 'exempt',
      reason:
        '阶段状态持久化于 pdca checkpoint（fromCheckpoint / 启动孤儿扫描恢复），并由 loop_runs 台账与阶段链事件记录；无 session/transition 事件维度。',
    },
    note: '2027-01-02（P1 迁移）：`StageOrchestrator` 为每阶段创建 `StateMachine<StageStatus>`（id=`stage:<instance>:<stageId>`）；所有 `.status =` 写入收敛到 `transitionStage`；状态词汇抽到 `stageStatus.ts`（轻量模块供目录/测试载入）。',
  },
  {
    id: 'dshRuntime',
    title: 'DSH 运行时监督状态（DshRuntimeStatus）',
    kind: 'persistent',
    sourceFile: 'packages/dsh-compat/src/dsh-compat/runtimeSupervisor.ts',
    states: ['stopped', 'starting', 'running', 'stopping', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/dsh-compat/src/dsh-compat/runtimeSupervisor.ts',
      exportName: 'DSH_RUNTIME_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'dsh-compat',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/dsh-compat/src/dsh-compat/runtimeSupervisor.ts',
      exportName: 'DSH_RUNTIME_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/dsh-compat/src/dsh-compat/runtimeSupervisor.ts#DshRuntimeSupervisor',
    },
    audit: {
      mode: 'exempt',
      reason:
        'DSH 运行时子进程监督态为进程内生命周期（无会话维度）；已有日志缓冲/错误原因记录与状态机引擎日志，无会话审计维度。',
    },
    note: '2027-01-02（P2 迁移）：`DshRuntimeSupervisor.status` 改为 `StateMachine<DshRuntimeStatus>`（id=`dsh:runtime:<n>`，注册 Registry）；状态 getter/setter 经受控转移。',
  },
  {
    id: 'bridgePoll',
    title: '桥接轮询状态（PollState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/bridge/managers/PollManager.ts',
    states: ['idle', 'running', 'paused', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/bridge/managers/PollManager.ts',
      exportName: 'POLL_MANAGER_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'bridge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/bridge/managers/PollManager.ts',
      exportName: 'POLL_MANAGER_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/service/src/bridge/managers/PollManager.ts#PollManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '桥接轮询态为进程内调度器本地生命周期（无会话维度）；状态变更由引擎日志记录，错误经 onError/日志观测。',
    },
    note: '2027-01-02（P2 迁移）：`PollManager.state` 改为 `StateMachine<PollState>`（id=`bridge:poll:<n>`），start/stop/pause/resume 经转移表。',
  },
  {
    id: 'bridgeHeartbeat',
    title: '桥接心跳状态（HeartbeatState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/bridge/managers/HeartbeatManager.ts',
    states: ['idle', 'running', 'paused'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/bridge/managers/HeartbeatManager.ts',
      exportName: 'HEARTBEAT_MANAGER_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'bridge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/bridge/managers/HeartbeatManager.ts',
      exportName: 'HEARTBEAT_MANAGER_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/service/src/bridge/managers/HeartbeatManager.ts#HeartbeatManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '桥接心跳态为进程内调度器本地生命周期（无会话维度）；状态变更由引擎日志记录，心跳结果经统计/onError 观测。',
    },
    note: '2027-01-02（P2 迁移）：`HeartbeatManager.state` 改为 `StateMachine<HeartbeatState>`（id=`bridge:heartbeat:<n>`）。',
  },
  {
    id: 'bridgeWebSocket',
    title: '桥接 WebSocket 客户端状态（WebSocketState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/bridge/websocket/WebSocketClient.ts',
    states: [
      'connecting',
      'connected',
      'reconnecting',
      'disconnected',
      'failed',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/bridge/websocket/WebSocketClient.ts',
      exportName: 'WEBSOCKET_STATE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'bridge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/bridge/websocket/WebSocketClient.ts',
      exportName: 'WEBSOCKET_STATE_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/service/src/bridge/websocket/WebSocketClient.ts#WebSocketClient',
    },
    audit: {
      mode: 'exempt',
      reason:
        'WebSocket 客户端连接态为进程内连接实例（无会话维度）；状态变更经 `stateChange` 事件与状态机引擎日志记录。',
    },
    note: '2027-01-02（P2 迁移）：`WebSocketClient.state` 改为 `StateMachine<WebSocketState>`（id=`bridge:websocket:<n>`）。',
  },
  {
    id: 'wakeWordEngine',
    title: '唤醒词引擎状态（WakeWordEngineStatus）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/voice/WakeWordEngine.ts',
    states: ['idle', 'listening', 'processing', 'destroyed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/voice/WakeWordEngine.ts',
      exportName: 'WAKE_WORD_ENGINE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'voice',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/voice/WakeWordEngine.ts',
      exportName: 'WAKE_WORD_ENGINE_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/service/src/voice/WakeWordEngine.ts#WakeWordEngine',
    },
    audit: {
      mode: 'exempt',
      reason:
        '唤醒词引擎为语音管线内的进程内引擎实例（无会话事件维度）；状态变更由引擎日志与唤醒回调记录。',
    },
    note: '2027-01-02（P2 迁移）：`WakeWordEngine._status` 改为 `StateMachine<WakeWordEngineStatus>`（id=`voice:wakeWord:<n>`）；处理中可被 destroy（destroyed 转移合法）。',
  },
  {
    id: 'audioPlayer',
    title: 'PCM 音频播放器状态（AudioPlayerState）',
    kind: 'persistent',
    sourceFile: 'packages/service/src/services/voice/services/audioPlayer.ts',
    states: ['idle', 'playing', 'paused', 'stopped'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/service/src/services/voice/services/audioPlayer.ts',
      exportName: 'AUDIO_PLAYER_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'voice',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/service/src/services/voice/services/audioPlayer.ts',
      exportName: 'AUDIO_PLAYER_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/service/src/services/voice/services/audioPlayer.ts#PCMAudioPlayer',
    },
    audit: {
      mode: 'exempt',
      reason:
        '音频播放器状态为进程内播放器实例生命周期（无会话维度）；状态变更经 onStateChange 回调与引擎日志记录。',
    },
    note: '2027-01-02（P2 迁移）：`PCMAudioPlayer._state` 改为 `StateMachine<AudioPlayerState>`（id=`voice:audioPlayer:<n>`）；`setState` 经转移表后回调。',
  },
  {
    id: 'knowledgeScheduler',
    title: '知识编译调度器状态（SchedulerState）',
    kind: 'persistent',
    sourceFile: 'packages/knowledge/src/knowledge/KnowledgeCompileScheduler.ts',
    states: ['idle', 'running', 'waiting', 'stopped'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/knowledge/src/knowledge/KnowledgeCompileScheduler.ts',
      exportName: 'KNOWLEDGE_SCHEDULER_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'knowledge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/knowledge/src/knowledge/KnowledgeCompileScheduler.ts',
      exportName: 'KNOWLEDGE_SCHEDULER_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/knowledge/src/knowledge/KnowledgeCompileScheduler.ts#KnowledgeCompileScheduler',
    },
    audit: {
      mode: 'exempt',
      reason:
        '知识编译调度器为后台定时任务本地状态（无会话维度）；已有 loop_runs 台账与 R08 后台任务事件（start/skip/fail/complete）记录。',
    },
    note: '2027-01-02（P2 迁移）：`KnowledgeCompileScheduler.state` 改为 `StateMachine<SchedulerState>`（id=`knowledge:scheduler:<n>`）。',
  },
  {
    id: 'embeddingCircuit',
    title: 'Embedding 熔断状态（EmbeddingCircuitState）',
    kind: 'persistent',
    sourceFile: 'app/src/ai/embedding/EmbeddingManager.ts',
    states: ['closed', 'open', 'half-open'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/ai/embedding/EmbeddingManager.ts',
      exportName: 'EMBEDDING_CIRCUIT_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'ai',
    persistence: 'memory',
    transitionRules: {
      module: 'app/src/ai/embedding/EmbeddingManager.ts',
      exportName: 'EMBEDDING_CIRCUIT_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'app/src/ai/embedding/EmbeddingManager.ts#EmbeddingManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        'Embedding 熔断态为进程内 provider 级熔断器（8min 冷却/半开探测），无会话事件维度；状态由 Cooldown 时间实时派生并经日志记录。',
    },
    note: '2027-01-02（P2 迁移）：手写熔断机（按 provider 计数/冷却）导出规则表；`getCircuitStatus` 读时派生 half-open/closed，`recordCircuitFailure/Success` 驱动迁移。',
  },
  {
    id: 'llamaServer',
    title: 'Llama 服务端状态（LlamaServerStatus）',
    kind: 'persistent',
    sourceFile: 'app/src/ai/local/llama/llamaCppSupport.ts',
    states: ['stopped', 'downloading', 'starting', 'running', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/ai/local/llama/llamaCppSupport.ts',
      exportName: 'LLAMA_SERVER_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'ai',
    persistence: 'memory',
    transitionRules: {
      module: 'app/src/ai/local/llama/llamaCppSupport.ts',
      exportName: 'LLAMA_SERVER_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence: 'app/src/ai/local/llama/llamaCppManagerCore.ts#getStatus',
    },
    audit: {
      mode: 'exempt',
      reason:
        '本地 Llama 服务端状态为进程内子进程生命周期（无会话维度）；已有 logger 记录与 restartCount/lastError 诊断快照。',
    },
    note: '2027-01-02（P2 迁移）：手写机（状态写入在 `llamaCppManagerCore.ts` 各阶段），导出规则表登记；后续可在 managerCore 改为实例 StateMachine。',
  },
  {
    id: 'settlementOutbox',
    title: '结算投递外箱状态（DeliveryState）',
    kind: 'persistent',
    sourceFile: 'app/src/chat/yield/SettlementOutbox.ts',
    states: ['pending', 'attempting', 'delivered', 'failed', 'dropped'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/chat/yield/SettlementOutbox.ts',
      exportName: 'SETTLEMENT_DELIVERY_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'chat',
    persistence: 'sqlite',
    transitionRules: {
      module: 'app/src/chat/yield/SettlementOutbox.ts',
      exportName: 'SETTLEMENT_DELIVERY_TRANSITIONS',
    },
    terminalStates: ['delivered', 'dropped'],
    reconcile: {
      strategy: 'cas-requeue',
      evidence: 'app/src/chat/yield/SettlementOutbox.ts#claimImpl',
    },
    audit: {
      mode: 'exempt',
      reason:
        '结算投递队列行状态（无 LIRI 会话事件维度）；转移经 SQL CAS 与终态守卫落库并留 last_error 审计痕迹，claim 带陈旧窗口自愈重投。',
    },
    note: '2027-01-02（P2 迁移）：SQLite 行状态机（hand-written，SQL 条件更新为唯一写入口 `writeStateImpl`）；导出规则表登记；`delivered/dropped` 终态不可改写。',
  },
  {
    id: 'workbenchExtension',
    title: 'Workbench 扩展状态（WorkbenchExtensionState）',
    kind: 'persistent',
    sourceFile: 'app/src/extension/WorkbenchExtensionHost.ts',
    states: ['installed', 'enabled', 'loaded', 'unloaded'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/extension/WorkbenchExtensionHost.ts',
      exportName: 'WORKBENCH_EXTENSION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'extension',
    persistence: 'memory',
    transitionRules: {
      module: 'app/src/extension/WorkbenchExtensionHost.ts',
      exportName: 'WORKBENCH_EXTENSION_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'app/src/extension/WorkbenchExtensionHost.ts#WorkbenchExtensionHost',
    },
    audit: {
      mode: 'exempt',
      reason:
        '扩展生命周期为工具面本地状态（无会话维度）；变更已有 WorkbenchExtensionAuditEvent 审计数组与 MCP/导航清理日志。',
    },
    note: '2027-01-02（P2 迁移）：每扩展一台 `StateMachine<WorkbenchExtensionState>`（id=`workbenchExtension:<instance>:<id>`，unload 注销）；install/update/enable/disable/load/unload 经转移表。',
  },
  {
    id: 'persistentTaskQueue',
    title: '持久任务队列状态（QueueStatus）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/PersistentTaskQueue.ts',
    states: ['queued', 'dequeued', 'running', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/PersistentTaskQueue.ts',
      exportName: 'PERSISTENT_QUEUE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'memory',
    transitionRules: {
      module: 'app/src/tasks/PersistentTaskQueue.ts',
      exportName: 'PERSISTENT_QUEUE_TRANSITIONS',
    },
    terminalStates: ['completed', 'failed'],
    reconcile: {
      strategy: 'startup-rescan',
      evidence: 'app/src/tasks/PersistentTaskQueue.ts#init',
    },
    audit: {
      mode: 'exempt',
      reason:
        '队列条目状态为进程内排队态（无会话维度）；已持久化 queue_* 审计日志到 SqliteTaskStore，启动 init 从任务态重建队列。',
    },
    note: '2027-01-02（P2 迁移）：队列条目状态机（手写，dequeue/markRunning/markCompleted 驱动）；导出规则表并登记 init 启动重扫。',
  },
  {
    id: 'ticketAssignment',
    title: '工作项派工状态（AssignmentState）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/ticketAssignmentStore.ts',
    states: ['pending', 'running', 'ended'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/ticketAssignmentStore.ts',
      exportName: 'TICKET_ASSIGNMENT_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'sqlite',
    transitionRules: {
      module: 'app/src/tasks/ticketAssignmentStore.ts',
      exportName: 'TICKET_ASSIGNMENT_TRANSITIONS',
    },
    terminalStates: ['ended'],
    reconcile: {
      strategy: 'startup-reset',
      evidence: 'app/src/tasks/ticketAssignmentStore.ts#closeOrphanRunning',
    },
    audit: {
      mode: 'exempt',
      reason:
        '派工行状态无会话事件维度（设备级 DB 表）；启动期 closeOrphanRunning 将上次崩溃残留 running 收尾为 ended+dropped 并幂等留痕。',
    },
    note: '2027-01-02（P2 迁移）：SQLite 派工行状态机（upsert/closeOrphanRunning 驱动）；导出规则表登记；`ended` 终态。',
  },
  {
    id: 'ticketReport',
    title: '工作项派工报告状态（ReportState）',
    kind: 'persistent',
    sourceFile: 'app/src/tasks/ticketAssignmentStore.ts',
    states: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'app/src/tasks/ticketAssignmentStore.ts',
      exportName: 'TICKET_REPORT_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tasks',
    persistence: 'sqlite',
    transitionRules: {
      module: 'app/src/tasks/ticketAssignmentStore.ts',
      exportName: 'TICKET_REPORT_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'startup-reset',
      evidence: 'app/src/tasks/ticketAssignmentStore.ts#closeOrphanRunning',
    },
    audit: {
      mode: 'exempt',
      reason:
        '派工报告状态为设备级 DB 行字段（无会话事件维度）；孤儿派工由 closeOrphanRunning 统一写 dropped 收尾并留痕。',
    },
    note: '2027-01-02（P2 迁移）：手写报告状态机（upsert/孤儿收尾驱动）；导出规则表登记。',
  },
  {
    id: 'devicePairing',
    title: '设备配对状态（PairingStatus）',
    kind: 'persistent',
    sourceFile: 'packages/channels/src/channels/DevicePairingService.ts',
    states: ['unpaired', 'pairing', 'paired', 'expired', 'rejected'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/channels/src/channels/DevicePairingService.ts',
      exportName: 'DEVICE_PAIRING_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'channels',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/channels/src/channels/DevicePairingService.ts',
      exportName: 'DEVICE_PAIRING_TRANSITIONS',
    },
    terminalStates: ['paired', 'expired', 'rejected'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/channels/src/channels/DevicePairingService.ts#DevicePairingService',
    },
    audit: {
      mode: 'exempt',
      reason:
        '设备配对为进程内安全配对流程（无会话事件维度）；状态经配对事件（codeGenerated/devicePaired/pairingRejected/codeExpired）观测。',
    },
    note: '2027-01-02（P2 迁移）：手写配对状态机（generatePairingCode/validatePairingCode/expireCode 驱动）；导出规则表登记。',
  },
  {
    id: 'wechatCli',
    title: '微信 CLI 生命周期状态（CliState）',
    kind: 'persistent',
    sourceFile: 'packages/channels/src/channels/wechat/cli-manager.ts',
    states: [
      'idle',
      'installing',
      'installed',
      'starting',
      'running',
      'waiting_scan',
      'logged_in',
      'error',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/channels/src/channels/wechat/cli-manager.ts',
      exportName: 'WECHAT_CLI_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'channels',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/channels/src/channels/wechat/cli-manager.ts',
      exportName: 'WECHAT_CLI_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/channels/src/channels/wechat/cli-manager.ts#WeixinCliManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '微信 CLI 进程态为通道本地生命周期（无会话事件维度）；状态经 `state` 事件与状态机引擎日志记录。',
    },
    note: '2027-01-02（P2 迁移）：`WeixinCliManager._state` 改为 `StateMachine<CliState>`（id=`wechat:cli:<n>`），既有 `_state =` 写点经受控 getter/setter。',
  },
  {
    id: 'governanceToolExecution',
    title: '治理工具执行管线状态（ToolExecutionStatus）',
    kind: 'persistent',
    sourceFile: 'packages/governance/src/governance/types/GovernanceTypes.ts',
    states: [
      'pending',
      'validating',
      'checking_permissions',
      'executing_hooks',
      'executing',
      'completed',
      'failed',
      'cancelled',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/governance/src/governance/types/GovernanceTypes.ts',
      exportName: 'GOVERNANCE_TOOL_EXECUTION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'governance',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/governance/src/governance/types/GovernanceTypes.ts',
      exportName: 'GOVERNANCE_TOOL_EXECUTION_TRANSITIONS',
    },
    terminalStates: ['completed', 'failed', 'cancelled'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/governance/src/governance/managers/GovernanceManager.ts#GovernanceManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '治理执行管线为单次工具调用的进程内阶段态（无会话事件维度）；结果经 GovernanceAuditService/GovernanceEvent 记录。',
    },
    note: '2027-01-02（P2 迁移）：手写管线状态机（GovernanceManager activeExecutions 驱动）；导出规则表登记；终态 completed/failed/cancelled。',
  },
  {
    id: 'approvalWorkflow',
    title: '企业审批工作流状态（ApprovalStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/infra/src/config/enterprise/audit/ApprovalWorkflow.ts',
    states: [
      'pending',
      'approved',
      'rejected',
      'escalated',
      'expired',
      'cancelled',
    ],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/infra/src/config/enterprise/audit/ApprovalWorkflow.ts',
      exportName: 'APPROVAL_WORKFLOW_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'infra',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/infra/src/config/enterprise/audit/ApprovalWorkflow.ts',
      exportName: 'APPROVAL_WORKFLOW_TRANSITIONS',
    },
    terminalStates: ['approved', 'rejected', 'expired', 'cancelled'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/config/enterprise/audit/ApprovalWorkflow.ts#ApprovalWorkflow',
    },
    audit: {
      mode: 'exempt',
      reason:
        '企业审批工作流为进程内审批请求状态（无会话维度）；已有审批 logger 与升级 listener 审计记录。',
    },
    note: '2027-01-02（P2 迁移）：手写审批状态机（approve/reject/escalate/cancel 驱动）；导出规则表登记。',
  },
  {
    id: 'execApproval',
    title: '企业执行审批状态（ExecApprovalStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/infra/src/config/enterprise/audit/ExecApprovalManager.ts',
    states: ['pending', 'approved', 'rejected', 'cancelled', 'timed_out'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/infra/src/config/enterprise/audit/ExecApprovalManager.ts',
      exportName: 'EXEC_APPROVAL_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'infra',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/infra/src/config/enterprise/audit/ExecApprovalManager.ts',
      exportName: 'EXEC_APPROVAL_TRANSITIONS',
    },
    terminalStates: ['approved', 'rejected', 'cancelled', 'timed_out'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/config/enterprise/audit/ExecApprovalManager.ts#ExecApprovalManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '执行审批为进程内审批请求状态（无会话维度）；已有审批 logger 与待审批统计记录。',
    },
    note: '2027-01-02（P2 迁移）：手写审批状态机（approve/reject/cancel/timeout 驱动）；导出规则表登记。',
  },
  {
    id: 'enterpriseSandbox',
    title: '企业沙箱实例状态（SandboxStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager.ts',
    states: ['creating', 'running', 'paused', 'stopped', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager.ts',
      exportName: 'SANDBOX_STATUS_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'infra',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager.ts',
      exportName: 'SANDBOX_STATUS_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager.ts#EnterpriseSandboxManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '企业沙箱实例为进程内沙箱管理对象（无会话维度）；变更经管理器日志/统计观测。',
    },
    note: '2027-01-02（P2 迁移）：手写沙箱状态机（create/start/stop 驱动）；导出规则表登记。',
  },
  {
    id: 'incident',
    title: '告警事件状态（IncidentStatus）',
    kind: 'persistent',
    sourceFile: 'packages/infra/src/monitoring/incidents/IncidentManager.ts',
    states: ['firing', 'acknowledged', 'investigating', 'resolved', 'closed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/infra/src/monitoring/incidents/IncidentManager.ts',
      exportName: 'INCIDENT_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'monitoring',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/infra/src/monitoring/incidents/IncidentManager.ts',
      exportName: 'INCIDENT_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/infra/src/monitoring/incidents/IncidentManager.ts#IncidentManager',
    },
    audit: {
      mode: 'exempt',
      reason:
        '告警事件为监控域进程内状态（无会话维度）；已有 IncidentManager 统计快照与事件日志。',
    },
    note: '2027-01-02（P2 迁移）：手写告警状态机（updateStatus/close 驱动）；导出规则表登记。',
  },
  {
    id: 'knowledgeTaskQueue',
    title: '知识任务队列状态（TaskQueue TaskStatus）',
    kind: 'persistent',
    sourceFile: 'packages/knowledge/src/knowledge/TaskQueue.ts',
    states: ['pending', 'running', 'done', 'failed', 'cancelled'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/knowledge/src/knowledge/TaskQueue.ts',
      exportName: 'KNOWLEDGE_TASK_QUEUE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'knowledge',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/knowledge/src/knowledge/TaskQueue.ts',
      exportName: 'KNOWLEDGE_TASK_QUEUE_TRANSITIONS',
    },
    terminalStates: ['done', 'failed', 'cancelled'],
    reconcile: {
      strategy: 'none',
      evidence: 'packages/knowledge/src/knowledge/TaskQueue.ts#TaskQueue',
    },
    audit: {
      mode: 'exempt',
      reason:
        '知识编译任务队列为进程内队列（无会话维度）；任务结果经 onProgress 回调与日志记录。',
    },
    note: '2027-01-02（P2 迁移）：手写队列状态机（cancel/run/done/fail 驱动）；导出规则表登记。',
  },
  {
    id: 'officeEditSession',
    title: 'Office 编辑会话状态（OfficeEditSessionStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/office-doc/src/office-doc/edit/OfficeEditSessionService.ts',
    states: ['active', 'committed', 'discarded', 'conflict'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/office-doc/src/office-doc/edit/OfficeEditSessionService.ts',
      exportName: 'OFFICE_EDIT_SESSION_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'office',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/office-doc/src/office-doc/edit/OfficeEditSessionService.ts',
      exportName: 'OFFICE_EDIT_SESSION_TRANSITIONS',
    },
    terminalStates: ['committed', 'discarded'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/office-doc/src/office-doc/edit/OfficeEditSessionService.ts#OfficeEditSessionService',
    },
    audit: {
      mode: 'exempt',
      reason:
        'Office 编辑会话为服务内会话记录（无 LIRI 会话事件维度）；冲突/提交结果随工具结果返回并记录。',
    },
    note: '2027-01-02（P2 迁移）：手写编辑会话状态机（commit/discard/conflict 驱动）；导出规则表登记。',
  },
  {
    id: 'teammate',
    title: '队友后端状态（TeammateStatus）',
    kind: 'persistent',
    sourceFile: 'packages/subagent/src/subagent/backends/TeammateBackend.ts',
    states: ['pending', 'starting', 'running', 'stopping', 'stopped', 'error'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/subagent/src/subagent/backends/TeammateBackend.ts',
      exportName: 'TEAMMATE_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'subagent',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/subagent/src/subagent/backends/TeammateBackend.ts',
      exportName: 'TEAMMATE_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/subagent/src/subagent/backends/TeammateBackend.ts#TeammateBackend',
    },
    audit: {
      mode: 'exempt',
      reason:
        '队友后端句柄为进程内执行器状态（无会话事件维度）；变更经 TeammateStatusHandler 回调通知。',
    },
    note: '2027-01-02（P2 迁移）：手写句柄状态机（start/stop/error 驱动）；导出规则表登记。',
  },
  {
    id: 'agentRun',
    title: 'Agent 运行台账状态（AgentRunStatus）',
    kind: 'persistent',
    sourceFile:
      'packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts',
    states: ['running', 'cancel_requested', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts',
      exportName: 'AGENT_RUN_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tool-agent',
    persistence: 'memory',
    transitionRules: {
      module: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts',
      exportName: 'AGENT_RUN_TRANSITIONS',
    },
    terminalStates: ['completed', 'failed'],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts#AgentRunLedger',
    },
    audit: {
      mode: 'exempt',
      reason:
        'Agent 运行台账为进程内运行态（由 AgentRunStore SQLite 台账持久化）；`canTransition` 与规则表同源，终态不可迁移。',
    },
    note: '2027-01-02（P2 迁移）：将既有 `canTransition` 收敛到导出的 `AGENT_RUN_TRANSITIONS`（同一转移表供目录 R09-008 校验）。',
  },
  {
    id: 'agentRunPersisted',
    title: 'Agent 运行持久化状态（PersistedRunStatus）',
    kind: 'persistent',
    sourceFile: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts',
    states: ['running', 'cancel_requested', 'completed', 'failed', 'unknown'],
    verification: 'runtime-import',
    verifyRef: {
      module: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts',
      exportName: 'PERSISTED_RUN_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'tool-agent',
    persistence: 'sqlite',
    transitionRules: {
      module: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts',
      exportName: 'PERSISTED_RUN_TRANSITIONS',
    },
    terminalStates: ['completed', 'failed', 'unknown'],
    reconcile: {
      strategy: 'startup-reset',
      evidence:
        'packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts#markStaleRunsUnknown',
    },
    audit: {
      mode: 'exempt',
      reason:
        'Agent 运行持久化为 SQLite 行台账（无会话事件维度）；启动期 markStaleRunsUnknown 将陈旧 running/cancel_requested 收尾为 unknown，终态冻结。',
    },
    note: '2027-01-02（P2 迁移）：SQLite 行状态机（startRun/markCancelRequested/settle/markStaleRunsUnknown 驱动）；导出规则表登记。',
  },
  {
    id: 'officeCliInstall',
    title: 'OfficeCLI 安装状态（OfficeCliInstallState · office）',
    kind: 'persistent',
    sourceFile:
      'packages/office/src/office/doc/installation/OfficeCliInstallService.ts',
    states: ['idle', 'running', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/office/src/office/doc/installation/OfficeCliInstallService.ts',
      exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'office',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/office/src/office/doc/installation/OfficeCliInstallService.ts',
      exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/office/src/office/doc/installation/OfficeCliInstallService.ts#OfficeCliInstallServiceImpl',
    },
    audit: {
      mode: 'exempt',
      reason:
        'OfficeCLI 安装服务为进程内安装任务状态（无会话维度）；进度经 GET 状态快照与日志观测。',
    },
    note: '2027-01-02（P2 迁移）：手写安装状态机（install 驱动）；导出规则表登记。与 office-doc 子包副本同构。',
  },
  {
    id: 'officeCliInstallDoc',
    title: 'OfficeCLI 安装状态（OfficeCliInstallState · office-doc）',
    kind: 'persistent',
    sourceFile:
      'packages/office-doc/src/office-doc/installation/OfficeCliInstallService.ts',
    states: ['idle', 'running', 'completed', 'failed'],
    verification: 'runtime-import',
    verifyRef: {
      module:
        'packages/office-doc/src/office-doc/installation/OfficeCliInstallService.ts',
      exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
      anchor: 'objectKeys',
    },
    hasTransitionFn: true,
    owner: 'office',
    persistence: 'memory',
    transitionRules: {
      module:
        'packages/office-doc/src/office-doc/installation/OfficeCliInstallService.ts',
      exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
    },
    terminalStates: [],
    reconcile: {
      strategy: 'none',
      evidence:
        'packages/office-doc/src/office-doc/installation/OfficeCliInstallService.ts#OfficeCliInstallServiceImpl',
    },
    audit: {
      mode: 'exempt',
      reason:
        'OfficeCLI 安装服务（office-doc 子包副本）为进程内安装任务状态（无会话维度）；进度经 GET 状态快照与日志观测。',
    },
    note: '2027-01-02（P2 迁移）：手写安装状态机（install 驱动）；导出规则表登记。',
  },
];

/**
 * **同名不同物 / 相邻词汇登记**（**有意不入 `STATE_MACHINES`**）。
 *
 * 这些"看起来像状态机"的定义属**其它域或其它层**，**严禁合并**（对齐 `MessageAttachment` 归属裁定口径）；
 * 登记它们是为了让"可枚举"不产生错觉（避免后续误并）。
 */
export const BOUNDARY_STATE_MACHINES: readonly {
  id: string;
  title: string;
  sourceFile: string;
  reason: string;
}[] = [
  {
    id: 'uiTaskStatus',
    title: 'UI 任务状态词汇表（TaskListV2）',
    sourceFile: 'app/src/components/TaskListV2.tsx',
    reason:
      '**前端 UI 词汇表**（6 态，含 `skipped`，无 `blocked/killed/lost`）≠ 状态机 `TaskStatus`（7 态）⇒ 不合并；如要统一须先将 UI 词汇表改为从 `core/taskStatus` 派生。',
  },
  {
    id: 'avatarPresence',
    title: '状态驱动虚拟人展示词汇（AvatarPresence，前端纯派生）',
    sourceFile: 'client/src/avatar/avatarContract.ts',
    reason:
      '**前端纯派生展示词汇**（10 态，主状态单一展示；无持久化、无后端状态机/转移审计）：由 AvatarSignal（会话/语音/TTS/审批/工具/视觉权威源）经 deriveAvatarState 派生；登记为边界条目以纳入状态词汇扫描面并避免与后端会话/工具状态机混同。',
  },
  {
    id: 'sessionModelClass',
    title: 'SessionState 类 + SESSION_STATES 集合（会话模型域）',
    sourceFile: 'packages/service/src/session/models/SessionState.ts',
    reason:
      '**同名不同物**（类与只读集合，非枚举）：是**状态容器**（`currentState` + history + config，可 `toJSON/fromJSON` 持久化）+ **词汇表超集**，≠ 会话状态机。**阶段 3 已处置（2026-10-12）**：裁定**保持独立**——其 8 值词汇表用于**接受既有持久化值**（P1-27：历史值 `active` 曾被拒）⇒ **只可放宽不可收紧**（收紧即行为回归）；对其头注中"对齐 8 状态枚举"的**失真表述已订正**。',
  },
  {
    id: 'goalSettlementStatus',
    title: 'GoalRunSettlement.status（批次落定结果）',
    sourceFile: 'packages/tasks/src/tasks/goal/goalSettlementTypes.ts',
    reason:
      '**不同粒度**（单次 run 的落定结果，5 值）≠ `TaskGoalStatus`（目标生命周期，6 值）⇒ 不合并。',
  },
  {
    id: 'acpApprovalClass',
    title: 'AcpApprovalClass（ACP 审批分级）',
    sourceFile: 'app/src/acp/types.ts',
    reason:
      '**协议分级词汇**（含 `requires_approval` 等同名字面量但语义为 ACP 审批策略）≠ 工具执行瞬态 ⇒ 不合并。',
  },
  {
    id: 'pluginHostChildLogLevel',
    title: '插件子进程日志级别（`PluginContext.log` 的 `error`）',
    sourceFile: 'packages/plugins/src/plugins/host/pluginHostEntry.ts',
    reason:
      '**日志级别**（`debug/info/warn/error`，随 `notify` 帧回传宿主）≠ 状态机取值；本文件无状态机（T25-08 P1）。',
  },
  {
    id: 'pluginHostNodeErrorEvent',
    title: '插件宿主内的 `error`：Node 子进程事件名 + ToolRegistry 选项值',
    sourceFile: 'packages/plugins/src/plugins/host/PluginHostSupervisor.ts',
    reason:
      "**同名不同物**：`child.once('error')` 是 Node **事件名**、`registerTool(..., { onConflict: 'error' })` 是**撞名策略选项**（与 `SdkPluginAdapter` 同口径）⇒ 均非状态取值（T25-08 P1）。",
  },
  {
    id: 'dreamCycleStatus',
    title: '梦境周期记录状态（DreamCycleStatus）',
    sourceFile: 'packages/dream/src/dream/types.ts',
    reason:
      '**相邻词汇，不同物**：`completed/partial/failed/skipped` 是**按周期落盘的记录状态**（JSON `cycles/<id>.json` + `dream_cycles` 镜像），无转移规则、无 Registry 实例、无启动对账；≠ `backgroundTask` 运行态机（`skipped` 可回 `running`）。2026-11-25 新增 `skipped`（被门槛/节流/锁跳过，不计完成/经验）⇒ 不合一。',
  },
  {
    id: 'channelDeliveryRecordStatus',
    title: '出站投递记录状态（channel_delivery_traces.status）',
    sourceFile:
      'packages/channels/src/channels/monitoring/DeliveryTraceStore.ts',
    reason:
      '**相邻词汇，不同物**：`success/failed` 是**单次投递终态落盘记录**（2026-12-09 P2），写完即不再转移，无转移规则、无 Registry 实例、无启动对账；≠ 运行态状态机（`failed` 也不回 `success`）⇒ 不入 `STATE_MACHINES`。',
  },
];

/** 已登记的状态机 id 列表（单点可枚举） */
export function listStateMachineIds(): string[] {
  return STATE_MACHINES.map((m) => m.id);
}

/** 按 id 查找已取证登记 */
export function findStateMachine(id: string): StateMachineEntry | undefined {
  return STATE_MACHINES.find((m) => m.id === id);
}
