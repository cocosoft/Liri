/**
 * TaskOrchestrator - 任务计划编排器
 *
 * 职责：
 * 1. 计划生成：接收描述 + 步骤列表，创建 Plan 对象并注册 Task 到 TaskRegistry
 * 2. 计划持久化：Plan 元数据持久化到 app/data/plans/
 * 3. 步骤协调：提供步骤状态管理（pending → running → completed/failed）
 * 4. 进度追踪：查询计划整体进度、按状态分组
 * 5. 中断管理：终止所有活跃计划
 *
 * TaskOrchestrator 管理 Plan 元数据层（步骤描述、状态、结果），
 * 而 TaskRegistry 管理实际 BaseTask 生命周期。
 * 两者通过 taskId ↔ stepId 的映射关联。
 */

import { join } from 'path';
// C1（2026-10-09）：plan id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
// PR-5：步骤结构化工具结局（类型仅在 PlanStep 上落库，无运行时依赖）
import type { ToolOutcomeSummary } from './lro/stepHelpers';
import type {
  ISnapshotCapable,
  SnapshotHandle,
  SnapshotFreezeScope,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import { taskRegistry } from './TaskRegistry';
import { configManager } from '@openliri/infra/config';
import { resolveDataSubDir } from '@openliri/infra/environment';
import {
  parseSuccessCriteria,
  type SuccessCriteria,
} from '@shared/utils/successCriteria';
import { NoteTask } from './NoteTask';
import { TaskStatus } from './types';
import type { PlanReview } from './PlanReview';
import type { ReviewDecision } from './PlanReview';

import { globalEventBus } from '@openliri/kernel/events/EventBus.js';
import { OrchestrationEventType as OrchEvent } from '@modules/agent';
import type { PlanProgressData } from '@modules/agent';

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
// P2-1（2026-11-24，R09-013）：计划状态转移落 `state/transition` 审计（唯一入口）
import {
  auditPlanCreated,
  auditPlanStatusChange,
} from './plan/planStatusAudit';
const logger = getLogger('tasks:TaskOrchestrator');

/**
 * 安全发布 EventBus 事件：失败时记录区分事件类型的日志，不阻塞主流程
 */
function safePublish(event: string, payload: Record<string, unknown>): void {
  try {
    globalEventBus.publish(event as any, payload);
  } catch (err) {
    void handleError(err, {
      module: 'tasks:TaskOrchestrator',
      action: 'safePublish',
      context: { event },
    });
  }
}

export interface PlanStep {
  id: string;
  description: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  taskId: string;
  /** P2（08-09）：前置依赖步骤 ID 列表，供 DAG 可视化 */
  dependsOn?: string[];
  result?: string;
  error?: string;
  /** P1-3（2026-09-06，Teamwork）：失败路线保留——终败前已产出的轨迹/文本片段
   * （末条 assistant 文本 + objection 摘要），供重试（P0-2）与终局综合引用，不随失败丢失 */
  partialOutput?: string;
  /** E1①（2026-09-05，方案甲）：本步骤执行终局终止原因（max_turns/loop_detected/...） */
  terminationReason?: string;
  /**
   * 2026-12-11：本步完成时**没有结论标记**（`step_unverified`）。
   *
   * 语义与 `markStepCompleted` 的 `unverified` meta 一一对应：步骤仍是 `completed`
   *（向后兼容，不追溯改红），但**未被证实达成**。进度/播报侧据此不得宣布"执行完成"
   *（`PlanProgress.unverified` / `PdcaLauncher` 的 `isDone`）。
   */
  unverified?: boolean;
  /** PDCA：验收标准（自由文本，保留兼容；结构化派生见 `successCriteria`） */
  acceptanceCriteria?: string;
  /**
   * 13-P0-2（2026-10-05）：由 `acceptanceCriteria` 文本解析出的**结构化验收标准**，
   * 作为验证器 `checks[]` 的判定骨架（见 `core/successCriteria.ts`）。
   */
  successCriteria?: SuccessCriteria;
  /** PDCA：审查结果 */
  reviewResult?: PlanReview;
  /** PDCA：重试计数 */
  retryCount: number;
  /** PDCA：最大重试次数（默认 3） */
  maxRetries: number;
  /** PDCA：决策 */
  decision?: ReviewDecision;
  /**
   * PR-5（2026-10-23）：本步工具调用的**结构化结局**（成功/失败/拦截/待审批）。
   *
   * 审查门据此区分"模型没做"与"系统不让做"：`success=false` 构成阻塞 issue，
   * `pendingApproval>0` ⇒ 决策 `suspend`（等人工批准，不判失败）。
   */
  toolOutcomes?: ToolOutcomeSummary;
  /**
   * LRO-12（2026-10-26）：本步**真实产物**路径台账（来自执行器的写后读回台账）。
   *
   * 语义是"产物存在性"，不是"步骤跑完了"：空数组表示**本步确实跑了但没写出任何产物**，
   * 这样的完成步**不推进进度**（见 `getPlanProgress`）。未采集台账的执行路径保持
   * `undefined` ⇒ 沿用旧口径（不误伤）。
   */
  artifacts?: string[];
  /**
   * 2026-12-08（P0-1）：**计划声明**的本步产物路径（工作区相对路径）。
   *
   * 与 `artifacts`（真实写入台账）是两个概念：`artifacts` 是"本步实际写了什么"，
   * 本字段是"计划承诺本步必须产出什么"。执行器在标记 `completed` 前逐个校验存在性，
   * 缺失即 `[ARTIFACT_MISSING]` 失败 —— 修复"标记完成但文件不存在"（真机
   * `session_mxene16h360a2fef4b`：步骤 3 声称产出 `output/factual_findings.md`，
   * 磁盘上根本没有，最终仍报 4/4 完成）。
   */
  expectedArtifacts?: string[];
  /**
   * 2026-12-05（LRO-12 reopen 条件）：本步的交付物是**文本**。
   *
   * 由 TAOR 执行链在「正常收尾（`terminationReason='completed'`）+ 本步零工具调用 +
   * 存在非空最终答复」时置真 —— 分析/写作/回答类步骤天然不写文件，不能因空产物台账
   * 被产物门永久压成 0%。纯自述完成（无任一证据）仍不置真，产物门语义不放松。
   */
  textDeliverable?: boolean;
}

/**
 * 计划步骤的**初始/复位状态**（PR-5，2026-10-23）。
 *
 * 供 `lro/stepSuspension.ts` 等复用：状态取值只在**本文件**出现，避免把它扩散到
 * 新文件而触发 `lint:state-ratchet` 的 Register-or-Fail（状态词汇唯一事实源纪律）。
 */
export const STEP_STATUS_PENDING: PlanStep['status'] = 'pending';

/**
 * 计划/检查点的**失败终态**取值（PR-5，2026-10-23）：同上，供 `lro/goalConvergence.ts`
 * 等模块复用，避免状态字面量在新文件里二次出现。
 */
export const PLAN_STATUS_FAILED: Plan['status'] = 'failed';

/**
 * 计划**运行中**取值（D3，2026-11-14）：供 `plan/planStartupResume.ts` 等复用，
 * 避免状态字面量扩散到新文件（`lint:state-ratchet` Register-or-Fail）。
 */
export const PLAN_STATUS_RUNNING: Plan['status'] = 'running';

/**
 * 计划步骤**终态**取值（P2-1，2026-11-04）：同 `STEP_STATUS_PENDING`，供
 * `lro/logSummary.ts` 的每任务汇总计数复用，避免状态字面量在新文件里二次出现。
 */
export const STEP_STATUS_COMPLETED: PlanStep['status'] = 'completed';
export const STEP_STATUS_FAILED: PlanStep['status'] = 'failed';
export const STEP_STATUS_CANCELLED: PlanStep['status'] = 'cancelled';
/** 步骤**运行中**取值（D3，2026-11-14）：同 `STEP_STATUS_PENDING` 的复用口径。 */
export const STEP_STATUS_RUNNING: PlanStep['status'] = 'running';

/**
 * 计划**验收子态**取值（G5-D1，2026-11-18）：同 `STEP_STATUS_*` 的复用口径 ——
 * 供 `lro/goalConvergence.ts`、`lro/checkpointPersist.ts` 等复用，避免字面量扩散
 * （`lint:state-ratchet` Register-or-Fail）。
 */
export const PLAN_ACCEPTANCE_PENDING: NonNullable<Plan['acceptance']> =
  'pending';
export const PLAN_ACCEPTANCE_ACCEPTED: NonNullable<Plan['acceptance']> =
  'accepted';
export const PLAN_ACCEPTANCE_REJECTED: NonNullable<Plan['acceptance']> =
  'rejected';

export interface Plan {
  id: string;
  description: string;
  steps: PlanStep[];
  status: 'pending' | 'running' | 'completed' | 'failed' | 'aborted';
  createdAt: string;
  completedAt?: string;
  sessionId: string;
  /**
   * 2026-11-13（PDL 暂停态）：计划**正在等待用户审批**，此时 `status` 保持 `running`
   * （步骤未失败、计划未终态化）。
   *
   * 为什么用布尔而不是新增 status 取值：`paused` 属已登记的状态词汇，新增出现点要走
   * Register-or-Fail（`lint:state-ratchet`）；而这里表达的是"running 的一个子态"，
   * 用布尔可与 LRO 的 `stage_awaiting_approval` 相位并行、互不覆盖。
   */
  paused?: boolean;
  /**
   * G5-D1（2026-11-18，`specs/pending-acceptance-state-machine.md`）：**验收子态**.
   *
   * - `accepted`：目标门给出 `converged === true`（可正常落 `completed`）；
   * - `rejected`：目标门给出 `converged === false`（走既有 retry/escalate，不另立流程）；
   * - `pending`：已执行、结论未决（目标门超时/降级；D3 开关化后才会写入）；
   * - **缺省**：旧数据 / 未评估 ⇒ 一律视作 `accepted`（零行为变更）。
   *
   * 与 `paused` 同一手法：只做 `running` 的子态，**不新增 `status` 取值**
   * （否则触发 `lint:state-ratchet` 的 Register-or-Fail）。
   */
  acceptance?: 'pending' | 'accepted' | 'rejected';
  /** 所属工作空间（项目）ID，用于项目编排面板隔离；无项目归属时省略 */
  workspaceId?: string;
  /**
   * U-02（2026-10-17）：最近一次心跳（ISO 时间）。
   *
   * 由 `savePlan` 在每次持久化时写入；恢复加载时用于区分“刚创建/仍在推进的
   * running 计划”与“崩溃残留的幽灵计划”。旧数据缺失该字段时回退 createdAt。
   */
  lastHeartbeatAt?: string;
}

export interface PlanProgress {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  percent: number;
  /**
   * LRO-12（2026-10-26）：**已产生产物**的路径总数（各步 `artifacts` 去重汇总）。
   *
   * 供 UI/日志解释"为什么步骤完成了但进度不涨"——不是卡死，是**零产物**。
   */
  artifacts: number;
  /** LRO-12：有完成步但**零产物** ⇒ 进度已被产物门压住（`percent` 不随 completed 前进） */
  artifactGated: boolean;
  /**
   * 2026-12-11：完成步中**未提供结论标记**（`step_unverified`）的条数。
   *
   * 可缺省（旧调用方/旧快照无此字段 ⇒ 视为 0）。`completed === total` 但本值 > 0 时，
   * 播报层不得宣布"执行完成"（"步骤打勾"≠"已证实达成"）。
   */
  unverified?: number;
}

let nextStepId = 1;
function generateStepId(): string {
  return `step_${nextStepId++}_${Date.now().toString(36)}`;
}

const PLANS_DIR = resolveDataSubDir('plans');

export class TaskOrchestrator implements ISnapshotCapable {
  /** U-14：可挂起能力标记（字面量 true；探测见 `isSnapshotCapable()`） */
  readonly snapshotCapable = true as const;

  private plans: Map<string, Plan> = new Map();
  private initialized = false;
  /** stepId → Plan 索引，O(1) 查找替代 O(n²) 遍历 */
  private stepIndex: Map<string, Plan> = new Map();
  /** 进度事件节流：记录每个 plan 上次发射时间，防止事件风暴 */
  private lastProgressEmit: Map<string, number> = new Map();
  /** 计划持久化目录，默认用户数据目录；测试可通过 setPlansDir 指向临时目录避免污染 */
  private plansDir: string = PLANS_DIR;
  /**
   * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：执行循环内的**结算暂缓**集合。
   *
   * 背景：轮尾 review/decide 可能把已完成步骤重新置 pending（retry）。若步骤完成时
   * 就结算计划，就会先发 `completed`，下一轮再被 `executeAllSteps` 改回 `running`
   * —— 真机出现 `completed → running` 回退与「假完成」。
   *
   * 约定：只有 LRO 的执行循环会在 `execute` + `review` 期间置位；其余调用方
   * （PlanDrivenLoop / 手工步骤操作）不置位，行为与旧实现一致。
   */
  private readonly settlementDeferred = new Set<string>();

  /**
   * U-14：冻结内存中的计划与步骤索引（可序列化句柄）。
   *
   * 只做**内存态**快照，不写盘、不改 `Plan` 结构；中心层只做不透明搬运。
   *
   * **按会话过滤**（阶段 1.3）：传 `scope.sessionId` 时只冻结该会话的计划 —— 挂起中心按
   * 会话挂起，全量快照在恢复时会覆盖其它仍在运行的会话。缺省保持旧的全量语义。
   */
  freezeForSuspend(scope?: SnapshotFreezeScope): SnapshotHandle {
    const sessionId = scope?.sessionId;
    const plans = [...this.plans.values()]
      .filter((p) => sessionId === undefined || p.sessionId === sessionId)
      .map((p) => JSON.parse(JSON.stringify(p)) as Plan);
    return {
      kind: 'task-orchestrator',
      version: 2,
      mode: sessionId === undefined ? 'full' : 'session',
      ...(sessionId !== undefined ? { sessionId } : {}),
      capturedAt: Date.now(),
      plans,
    };
  }

  /**
   * U-14：从快照恢复内存态计划（重建 stepIndex；不写盘，避免把冻结态误当持久化事实）。
   *
   * `mode='full'`（缺省，兼容 v1 句柄）⇒ 整体覆盖并标记已初始化；
   * `mode='session'` ⇒ **只覆盖该会话的计划**，其它计划原样保留（也不改 `initialized`，
   * 否则会跳过尚未加载的磁盘计划）。
   */
  resumeFromSnapshot(handle: SnapshotHandle): void {
    if (handle.kind !== 'task-orchestrator' || !Array.isArray(handle.plans)) {
      throw new Error('invalid task-orchestrator snapshot handle');
    }
    const plans = handle.plans as Plan[];
    const scoped = handle.mode === 'session';
    if (scoped) {
      if (
        typeof handle.sessionId !== 'string' ||
        handle.sessionId.length === 0
      ) {
        throw new Error('invalid task-orchestrator snapshot handle');
      }
      // 作用域恢复 = 该会话的计划集合**恰好**回到快照：先清掉快照之后新建的计划
      const keep = new Set(
        plans
          .filter((p) => p && p.sessionId === handle.sessionId)
          .map((p) => p.id)
      );
      for (const [planId, plan] of this.plans) {
        if (plan.sessionId === handle.sessionId && !keep.has(planId)) {
          this.dropStepIndex(planId);
          this.plans.delete(planId);
          this.lastProgressEmit.delete(planId);
        }
      }
    } else {
      this.plans.clear();
      this.stepIndex.clear();
      this.lastProgressEmit.clear();
    }
    for (const plan of plans) {
      if (!plan || typeof plan.id !== 'string') continue;
      // 作用域快照只允许恢复被冻结的那个会话（防御句柄内混入其它会话）
      if (scoped && plan.sessionId !== handle.sessionId) continue;
      const restored = JSON.parse(JSON.stringify(plan)) as Plan;
      if (scoped) this.dropStepIndex(restored.id);
      this.plans.set(restored.id, restored);
      this.buildStepIndex(restored);
    }
    // 全量快照已完整覆盖内存态 ⇒ 后续 createPlan 不应再从磁盘合并旧计划
    if (!scoped) this.initialized = true;
  }

  /**
   * 覆盖计划持久化目录（测试隔离用）
   * 将计划写入指向临时目录，避免自动化测试污染用户数据。
   * 生产代码不调用。
   */
  setPlansDir(dir: string): void {
    this.plansDir = dir;
  }

  /**
   * 从磁盘加载已持久化的计划（保留 async 签名给既有调用方）。
   *
   * U-02（2026-10-17）：内部改为**同步**加载 —— `createPlan` 等同步路径必须
   * 在创建计划前完成加载，否则加载过程会与新计划交叉（ghost 判定误杀/覆盖）。
   */
  async initialize(): Promise<void> {
    this.ensureInitializedSync();
  }

  /** 同步加载（唯一实现）：createPlan 与执行路径在入口调用。 */
  private ensureInitializedSync(): void {
    if (this.initialized) return;
    this.initialized = true;

    if (!existsSync(this.plansDir)) {
      mkdirSync(this.plansDir, { recursive: true });
      return;
    }

    let files: string[];
    try {
      files = readdirSync(this.plansDir);
    } catch (e) {
      void handleError(e, {
        module: 'tasks:TaskOrchestrator',
        action: 'readPlansDir',
      });
      return;
    }

    const graceMs = this.resolveGhostGraceMs();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(this.plansDir, file);
      try {
        const data = readFileSync(filePath, 'utf-8');
        const plan = JSON.parse(data) as Plan;
        this.plans.set(plan.id, plan);
        this.buildStepIndex(plan);
        // U-02（2026-10-17）：ghost plan 防御收窄 ——
        // ① 仅 `running` 参与（`pending` 无活跃执行方是正常态，不得加载期直接 abort）；
        // ② 必须**心跳过期**（默认 10 分钟；旧数据回退 createdAt）才判定为崩溃残留。
        const hasActiveStep = plan.steps.some((s) => s.status === 'running');
        const heartbeatMs = Date.parse(plan.lastHeartbeatAt ?? plan.createdAt);
        const stale =
          !Number.isFinite(heartbeatMs) || Date.now() - heartbeatMs > graceMs;
        if (plan.status === 'running' && !hasActiveStep && stale) {
          logger.warn(
            '恢复时终结 ghost plan（running 且心跳过期/无活跃步骤）',
            {
              planId: plan.id,
              status: plan.status,
              lastHeartbeatAt: plan.lastHeartbeatAt ?? null,
              graceMs,
              stepStatuses: plan.steps.map((s) => s.status),
            }
          );
          auditPlanStatusChange(plan, 'aborted', 'ghost_plan_recovery');
          plan.status = 'aborted';
          plan.completedAt = plan.completedAt ?? new Date().toISOString();
          this.savePlan(plan);
        }
      } catch (err) {
        // 跳过损坏的文件（非关键路径）
        void handleError(err, {
          module: 'tasks:TaskOrchestrator',
          action: 'parsePlanFile',
          context: { file },
        });
      }
    }
  }

  /** ghost 宽限期（ms）：默认 10 分钟，可用 `TASK_GOAL_GHOST_GRACE_MS` 覆盖。 */
  private resolveGhostGraceMs(): number {
    const raw = Number(configManager.env('TASK_GOAL_GHOST_GRACE_MS'));
    return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000;
  }

  private getPlanFilePath(planId: string): string {
    return join(this.plansDir, `plan_${planId}.json`);
  }

  /** 构建 stepId → Plan 索引 */
  private buildStepIndex(plan: Plan): void {
    for (const step of plan.steps) {
      this.stepIndex.set(step.id, plan);
    }
  }

  /** U-14（阶段 1.3）：移除某计划在 `stepIndex` 中的旧映射（按会话恢复时防残留） */
  private dropStepIndex(planId: string): void {
    for (const [stepId, plan] of this.stepIndex) {
      if (plan.id === planId) this.stepIndex.delete(stepId);
    }
  }

  /** O(1) 通过 stepId 查找所属 Plan */
  private getPlanByStepId(stepId: string): Plan | undefined {
    return this.stepIndex.get(stepId);
  }

  private savePlan(plan: Plan): void {
    if (!existsSync(this.plansDir)) {
      mkdirSync(this.plansDir, { recursive: true });
    }
    // U-02（2026-10-17）：任何持久化都视为一次心跳（状态推进/重试/决策均会 save）。
    plan.lastHeartbeatAt = new Date().toISOString();
    const filePath = this.getPlanFilePath(plan.id);
    const tmpPath = filePath + '.tmp';
    try {
      // 原子写入：先写临时文件，再重命名，防止写一半时进程崩溃导致文件损坏
      writeFileSync(tmpPath, JSON.stringify(plan, null, 2), 'utf-8');
      const { renameSync } = require('fs');
      renameSync(tmpPath, filePath);
    } catch (err) {
      // 持久化失败不应阻塞主流程
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'savePlan',
        context: { planId: plan.id },
      });
    }
  }

  private deletePlanFile(planId: string): void {
    const filePath = this.getPlanFilePath(planId);
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch (err) {
      // 忽略清理失败
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'deletePlanFile',
        context: { planId },
      });
    }
  }

  /**
   * 创建计划：接收描述 + 步骤描述列表，注册任务到 TaskRegistry
   *
   * @param description 计划描述
   * @param stepDescriptions 步骤描述数组
   * @param sessionId 会话 ID
   * @param existingTaskIds 可选：已有任务 ID 列表（当任务已被 create_task_list 工具注册时使用）
   * @param acceptanceCriteria 可选：每步的验收标准列表
   * @param workspaceId 可选：所属工作空间（项目）ID，用于项目编排面板隔离
   * @param dependsOn 可选（1-1b，2026-09-03）：每步前置依赖的步骤序号（0-based 下标），
   *   按索引与 stepDescriptions 对齐；仅允许前置序号（防环），非法引用自愈忽略。
   *   由 createPlan 转换为 stepId 引用写入 PlanStep.dependsOn。
   * @param expectedArtifacts 可选（P0-1，2026-12-08）：每步**声明**的产物路径（工作区相对），
   *   按索引与 stepDescriptions 对齐；执行器在完成前校验存在性。
   * @returns 创建的 Plan 对象
   */
  createPlan(
    description: string,
    stepDescriptions: string[],
    sessionId: string,
    existingTaskIds?: string[],
    acceptanceCriteria?: string[],
    workspaceId?: string,
    dependsOn?: number[][],
    expectedArtifacts?: string[][]
  ): Plan {
    // U-02（2026-10-17）：同步加载完成后再创建，避免与加载过程交叉。
    this.ensureInitializedSync();

    const planId = `plan_${Date.now().toString(36)}_${randomIdSuffix(4)}`;

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('plan.create', {
      'plan.id': planId,
      'session.id': sessionId,
      'plan.steps': stepDescriptions.length,
    });

    const steps: PlanStep[] = stepDescriptions.map((desc, i) => {
      const taskId =
        existingTaskIds?.[i] ?? taskRegistry.registerNoteTask(desc).id;
      const stepId = generateStepId();
      return {
        id: stepId,
        description: desc,
        status: 'pending' as const,
        taskId,
        retryCount: 0,
        maxRetries: 3,
        acceptanceCriteria: acceptanceCriteria?.[i],
        // 13-P0-2：自由文本 → 结构化骨架（无有效条目 ⇒ undefined，保持旧路径）
        successCriteria: parseSuccessCriteria(acceptanceCriteria?.[i]),
        // P0-1（2026-12-08）：计划声明的产物（空数组 ⇒ 不写字段，保持旧存档形态）
        ...(expectedArtifacts?.[i]?.length
          ? { expectedArtifacts: expectedArtifacts[i] }
          : {}),
      };
    });

    // 1-1b（2026-09-03）：按序号填充 dependsOn → stepId 引用。
    // 仅允许前置序号（idx < i）且引用存在，否则自愈忽略（防自环/后置/越界/编号漂移）。
    if (dependsOn && dependsOn.length > 0) {
      for (let i = 0; i < steps.length; i++) {
        const deps = dependsOn[i];
        if (!Array.isArray(deps) || deps.length === 0) continue;
        const ids: string[] = [];
        for (const d of deps) {
          if (Number.isInteger(d) && d >= 0 && d < i && steps[d]) {
            ids.push(steps[d].id);
          } else {
            logger.debug('dependsOn 非法引用已忽略（自愈）', {
              stepIndex: i,
              depIndex: d,
              stepCount: steps.length,
            });
          }
        }
        if (ids.length > 0) steps[i].dependsOn = ids;
      }
    }

    const plan: Plan = {
      id: planId,
      description,
      steps,
      status: 'pending',
      createdAt: new Date().toISOString(),
      sessionId,
      workspaceId,
    };

    this.plans.set(planId, plan);
    // P0 修复（2026-10-17）：**新建计划也必须建 stepId→Plan 索引**。
    // 此前只有磁盘重载路径（ensureInitializedSync）调用 buildStepIndex，导致
    // 进程内新建计划的 markStepRunning/Completed/Failed/Cancelled 与 review/decide
    // 全部静默 no-op（步骤状态、checkpoint、进度、审查、恢复全线失真）。
    this.buildStepIndex(plan);
    this.savePlan(plan);
    auditPlanCreated(plan, 'plan_created');

    // 发射计划开始事件
    safePublish(OrchEvent.PLAN_START, {
      planId,
      description,
      totalSteps: steps.length,
    });

    otel.endSpanSafe(span, SpanStatusCode.OK);
    return plan;
  }

  /**
   * 获取指定计划
   */
  getPlan(planId: string): Plan | undefined {
    return this.plans.get(planId);
  }

  /**
   * 获取所有计划
   */
  getAllPlans(): Plan[] {
    return Array.from(this.plans.values());
  }

  /**
   * 获取指定工作空间（项目）下的计划
   */
  getPlansByWorkspace(workspaceId: string): Plan[] {
    return Array.from(this.plans.values()).filter(
      (p) => p.workspaceId === workspaceId
    );
  }

  /**
   * 通过会话 ID 解析所属工作空间（项目）ID
   * 从会话 metadata.workspaceId 读取；会话不存在或未关联项目时返回 undefined
   */
  async resolveWorkspaceId(sessionId: string): Promise<string | undefined> {
    if (!sessionId) return undefined;
    try {
      const { createSessionGateway } = await import('@modules/session');
      const session = await createSessionGateway().getSession(sessionId);
      return session?.metadata?.workspaceId;
    } catch (err) {
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'resolveWorkspaceId',
        context: { sessionId },
      });
      return undefined;
    }
  }

  /**
   * 获取计划中待执行的步骤
   */
  getPendingSteps(planId: string): PlanStep[] {
    const plan = this.plans.get(planId);
    if (!plan) return [];
    return plan.steps.filter((s) => s.status === 'pending');
  }

  /**
   * D3（2026-11-14）：把**心跳过期**的 running 步骤复位为 pending（崩溃残留的可恢复语义）。
   *
   * 为什么需要：`ensureInitializedSync` 只终结"无活跃步骤"的 ghost 计划；若崩溃时正好有步骤
   * 处于 `running`，计划会永久停在 running 且无人推进。复位后才能被 `planStartupResume` 续跑。
   *
   * 安全口径：心跳仍新鲜（≤ ghost 宽限，默认 10 分钟）⇒ 一律不动（可能与在跑执行打架）。
   *
   * @returns 复位条数
   */
  resetStaleRunningSteps(planId: string, now: number = Date.now()): number {
    const plan = this.plans.get(planId);
    if (!plan) return 0;
    const heartbeatMs = Date.parse(plan.lastHeartbeatAt ?? plan.createdAt);
    const stale =
      !Number.isFinite(heartbeatMs) ||
      now - heartbeatMs > this.resolveGhostGraceMs();
    if (!stale) return 0;

    let reset = 0;
    for (const step of plan.steps) {
      if (step.status !== STEP_STATUS_RUNNING) continue;
      step.status = STEP_STATUS_PENDING;
      reset += 1;
    }
    if (reset > 0) this.savePlan(plan);
    return reset;
  }

  /**
   * D7 三期（2026-11-14）：取该会话**当前正在执行**的计划步骤（无 ⇒ `null`）。
   *
   * 供工具执行层把「文件变更」归属到具体计划/步骤（副作用流水的计划维度）。
   * 同步：内部按需从磁盘加载（与 `createPlan` 同口径）。
   */
  getRunningStepForSession(
    sessionId: string
  ): { planId: string; stepId: string } | null {
    this.ensureInitializedSync();
    for (const plan of this.plans.values()) {
      if (plan.sessionId !== sessionId) continue;
      const step = plan.steps.find((s) => s.status === STEP_STATUS_RUNNING);
      if (step) return { planId: plan.id, stepId: step.id };
    }
    return null;
  }

  /**
   * 获取计划进度
   */
  getPlanProgress(planId: string): PlanProgress | undefined {
    const plan = this.plans.get(planId);
    if (!plan) return undefined;

    const total = plan.steps.length;
    let pending = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    // 2026-12-11：完成步中"没有结论标记"（未证实达成）的条数
    let unverified = 0;

    for (const step of plan.steps) {
      switch (step.status) {
        case 'pending':
          pending++;
          break;
        case 'running':
          running++;
          break;
        case 'completed':
          completed++;
          if (step.unverified === true) unverified++;
          break;
        case 'failed':
          failed++;
          break;
        case 'cancelled':
          cancelled++;
          break;
      }
    }

    // LRO-12（2026-10-26）：进度**只由产物存在性推进** —— 与"步骤跑完了"解耦。
    //
    // 失败窗口实测：模型把步骤/待办标成完成，进度就报到 100%，但磁盘上没有任何产物
    // （用户看到"完成"却拿不到东西）。故：已有产物台账（`artifacts` 为数组）的完成步，
    // **空台账不计数**；未采集台账的路径（`undefined`，如 PlanDrivenLoop 快速路径）
    // 沿旧口径，避免把"没采集"误判成"没产物"。
    const artifactPaths = new Set<string>();
    let artifactBackedCompleted = 0;
    for (const step of plan.steps) {
      const stepArtifacts = step.artifacts;
      if (stepArtifacts) {
        for (const p of stepArtifacts) artifactPaths.add(p);
      }
      if (step.status !== 'completed') continue;
      // 未采集台账（undefined）⇒ 旧口径；采集了但为空 ⇒ 本步不推进进度
      if (stepArtifacts === undefined || stepArtifacts.length > 0) {
        artifactBackedCompleted++;
        continue;
      }
      // 2026-11-08（真机）：**有成功工具证据**的空台账完成步同样推进进度。
      // 「读回确认 / 校验」这类步骤天然不产生产物，此前被产物门永久压住 ——
      // 真机 3/3 步完成、审查 88/88/95、产物 2 个，接口仍报 `percent=67`
      // + `artifactGated=true`，与 `phase=completed` 自相矛盾。
      // 产物门的原意是拦「模型纯自述完成、什么都没做」；有成功工具调用即不属于该形态。
      if ((step.toolOutcomes?.successCount ?? 0) > 0) artifactBackedCompleted++;
      // 2026-12-05（LRO-12 reopen 条件）：**文本交付**的完成步同样推进进度 ——
      // 分析/写作/回答类步骤天然不写文件，此前被产物门永久压成 0%（真机 `pdca_mx9qluth`：
      // 纯文本步骤 1/1 完成、目标门 accepted，接口仍报 percent=0 + artifactGated=true）。
      // 该标记只由执行器在「正常收尾 + 零工具调用 + 非空最终答复」时置真，纯自述完成不置真。
      else if (step.textDeliverable === true) artifactBackedCompleted++;
    }
    const artifactCount = artifactPaths.size;

    return {
      total,
      pending,
      running,
      completed,
      failed,
      cancelled,
      percent:
        total > 0 ? Math.round((artifactBackedCompleted / total) * 100) : 0,
      artifacts: artifactCount,
      // 有完成步因"零产物"未被计入 ⇒ 进度被产物门压住（未采集台账的步骤不计入此判定）
      artifactGated: artifactBackedCompleted < completed,
      unverified,
    };
  }

  /**
   * 标记步骤为运行中，同步更新 TaskRegistry 中对应任务状态
   */
  markStepRunning(stepId: string): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    step.status = 'running';
    auditPlanStatusChange(plan, 'running', 'step_running');
    plan.status = 'running';
    // 2026-11-13：重新执行 ⇒ 清除"等待审批"子态（恢复后不得继续挂着暂停标记）
    if (plan.paused) plan.paused = false;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.RUNNING);
    }

    this.savePlan(plan);

    // 发射步骤开始事件
    safePublish(OrchEvent.PLAN_STEP_START, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      stepName: step.description,
      description: step.description,
    });

    return step;
  }

  /**
   * 标记步骤为已完成，同步更新 TaskRegistry 中对应任务状态
   */
  markStepCompleted(
    stepId: string,
    result?: string,
    meta?: {
      terminationReason?: string;
      toolOutcomes?: ToolOutcomeSummary;
      /** LRO-12：本步真实产物路径台账（空数组 = 跑了但没产物，**不推进进度**） */
      artifacts?: string[];
      /** 2026-12-05：本步交付物是文本（TAOR 正常收尾 + 零工具调用 + 非空最终答复） */
      textDeliverable?: boolean;
      /**
       * 2026-12-11：本步完成时**没有结论标记**（`step_unverified`）。
       * 仍记 `completed`（向后兼容），但进度/播报不得据此宣布"执行完成"。
       */
      unverified?: boolean;
    }
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    step.status = 'completed';
    step.result = result;
    // E1①（2026-09-05，方案甲）：终止原因透传落 PlanStep（供上层 retry/扩容决策）
    step.terminationReason = meta?.terminationReason;
    // 2026-12-11：未证实达成标记（本次完成口径为准；重跑后带标记即清掉旧的未证实）
    step.unverified = meta?.unverified === true ? true : undefined;
    // PR-5：结构化工具结局（审查门据此判"失败/拦截/待审批"）
    if (meta?.toolOutcomes) step.toolOutcomes = meta.toolOutcomes;
    // LRO-12（2026-10-26）：产物台账（**空数组也要落**，与"未采集"区分）
    if (meta?.artifacts) step.artifacts = [...new Set(meta.artifacts)];
    // 2026-12-05：文本交付证据（重试时保留前一次尝试的文本证据，与 artifacts 合并口径一致）
    if (meta?.textDeliverable === true || step.textDeliverable === true) {
      step.textDeliverable = true;
    }

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.COMPLETED);
    }

    // 2026-11-02（根因修复）：终态**如实化** —— "步骤都到达终态" ≠ "目标达成"
    // 2026-12-06：执行循环内暂缓结算 —— 轮尾 review 可能 retry 重开步骤，结算必须等 review 之后。
    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 标记步骤为失败，同步更新 TaskRegistry 中对应任务状态
   */
  markStepFailed(
    stepId: string,
    error?: string,
    meta?: {
      partialOutput?: string;
      /** E1① 同源：终止原因（max_turns/timeout/budget_exhausted 等，供 resume 扩容判定） */
      terminationReason?: string;
      /** PR-5：结构化工具结局（失败步骤同样落库，供审查门/审计区分原因） */
      toolOutcomes?: ToolOutcomeSummary;
    }
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    // BUG-3 修复（2026-08-23）：幂等——已终态步骤不重复覆盖（防止中止后
    // runCollect 抛错把 cancelled 误标为 failed）
    if (
      step.status === 'completed' ||
      step.status === 'failed' ||
      step.status === 'cancelled'
    ) {
      return step;
    }

    step.status = 'failed';
    step.error = error;
    // P1-3（2026-09-06）：失败路线保留——终败前产出片段随失败落 plan step，不丢失
    if (meta?.partialOutput) step.partialOutput = meta.partialOutput;
    // U-02（2026-10-19）：非收敛失败同样保留终止原因（resume 扩容续跑据此选候选步骤）
    step.terminationReason = meta?.terminationReason;
    // PR-5：结构化工具结局（失败步骤也落库）
    if (meta?.toolOutcomes) step.toolOutcomes = meta.toolOutcomes;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.FAILED, error);
    }

    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result: error,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 2026-11-13（PDL 暂停态）：把计划标记为「等待用户审批」。
   *
   * 与 LRO 的 `suspendPlanForApproval` 同语义：**不**把步骤判失败、**不**终态化计划，
   * 只置 `plan.paused` 并在步骤上留一条可见原因；真实执行状态仍为 running。
   *
   * 为什么不做成新的 status/step 状态：见 `Plan.paused` 的注释（状态词汇 Register-or-Fail）。
   */
  markPlanAwaitingApproval(
    stepId: string,
    reason: string
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    plan.paused = true;
    auditPlanStatusChange(plan, 'running', 'awaiting_approval');
    plan.status = 'running';
    step.result = reason;
    this.savePlan(plan);
    this.emitPlanProgress(plan);
    return step;
  }

  /**
   * Q3（2026-11-30，真机 `session_mx1oo7p87e3cdfc741` / 计划 `plan_mx1p0xma_d0be`）：
   * 审批卡**过期/不可回复** ⇒ 收口该会话「等待审批」的计划。
   *
   * 缺陷实证：计划步骤停在等审批（`plan.paused`），卡片 TTL 到期后只收口了会话
   * 与 PDCA 检查点，计划仍是 `running + paused` ⇒ 下次启动又被 `plan-startup` 续跑，
   * 形成「唤醒 → 再等审批 → 过期」循环（该会话 6 次唤醒 / 2 张卡过期）。
   *
   * 口径：非终态步骤落 `cancelled`（原因如实记为审批过期），计划据此落 `failed`；
   * **不**记成 `completed`（没执行 ≠ 完成，AR-3）。下次是否继续由用户显式发起。
   *
   * @returns 收口的计划数
   */
  settlePlansAwaitingApproval(
    sessionId: string,
    reason: string = 'approval_expired'
  ): number {
    this.ensureInitializedSync();
    let settled = 0;
    for (const plan of [...this.plans.values()]) {
      if (plan.sessionId !== sessionId || !plan.paused) continue;
      // 先摘暂停标记：`_settlePlanFinalStatus` 在 paused 时拒绝终态化
      plan.paused = false;
      for (const step of plan.steps) {
        if (
          step.status === STEP_STATUS_COMPLETED ||
          step.status === STEP_STATUS_FAILED ||
          step.status === STEP_STATUS_CANCELLED
        ) {
          continue;
        }
        this.markStepCancelled(step.id, reason);
      }
      // 无未终态步骤（历史数据）⇒ 直接终态化，避免计划永远停在 running
      if (plan.status === PLAN_STATUS_RUNNING) {
        if (this._settlePlanFinalStatus(plan)) {
          this.savePlan(plan);
          this.emitPlanCompleted(plan);
        }
      }
      settled += 1;
    }
    return settled;
  }

  /**
   * 标记步骤为已取消（BUG-3 修复，2026-08-23）：用户主动中止时终态化当前步骤，
   * 区别于 failed（异常中止）。幂等：已终态步骤不重复处理。
   */
  markStepCancelled(stepId: string, reason?: string): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    // 幂等：已终态（completed/failed/cancelled）不重复处理
    if (
      step.status === 'completed' ||
      step.status === 'failed' ||
      step.status === 'cancelled'
    ) {
      return step;
    }

    step.status = 'cancelled';
    if (reason) step.error = reason;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.KILLED);
    }

    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result: reason,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 2026-11-02（长程任务"假成功"根因修复）：**计划终态如实化**。
   *
   * 缺陷实证：`markStep{Failed,Cancelled}` 在"所有步骤到达终态"时**一律**把 plan 置
   * `completed` —— 于是 5 步全部失败/受阻的计划也算"完成"。这与
   * `architecture-compliance.md` AR-3「检查器崩溃不得当通过」同源：
   * 把"流程走完"当成"目标达成"。
   *
   * 现口径：全部 `completed` ⇒ `completed`；否则 ⇒ `failed`
   * （用户中止已置 `aborted` 的保持不动，不覆盖）。
   *
   * @returns 所有步骤是否已到达终态（供调用方决定是否发 `PLAN_COMPLETED`）
   */
  private _settlePlanFinalStatus(plan: Plan): boolean {
    // 2026-11-13：等待审批期间**不得**终态化 —— 否则"等用户批准"会被渲染成"已结束"
    if (plan.paused) return false;
    const settled = plan.steps.every(
      (s) =>
        s.status === 'completed' ||
        s.status === 'failed' ||
        s.status === 'cancelled'
    );
    if (!settled) return false;
    if (plan.status === 'aborted') return true;
    const allAchieved = plan.steps.every((s) => s.status === 'completed');
    auditPlanStatusChange(
      plan,
      allAchieved ? 'completed' : 'failed',
      'plan_settled'
    );
    plan.status = allAchieved ? 'completed' : 'failed';
    plan.completedAt = new Date().toISOString();
    return true;
  }

  /**
   * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：进入**结算暂缓**窗口。
   *
   * LRO 执行循环在 `execute → review/decide` 期间调用；期间 `markStep*` 只记步骤
   * 状态，不结算计划、不发 `PLAN_COMPLETED`。循环在 review 完成后调用
   * {@link endPlanSettlementDeferral} 退出窗口。
   */
  beginPlanSettlementDeferral(planId: string): void {
    this.settlementDeferred.add(planId);
  }

  /** 退出结算暂缓窗口（幂等）。 */
  endPlanSettlementDeferral(planId: string): void {
    this.settlementDeferred.delete(planId);
  }

  /** 当前计划是否处于结算暂缓窗口（测试/诊断用）。 */
  isPlanSettlementDeferred(planId: string): boolean {
    return this.settlementDeferred.has(planId);
  }

  /**
   * **唯一允许**的计划回退入口：`completed | failed → running`。
   *
   * 适用场景：
   *  - 轮尾 review 判 retry，需要把已结算的计划重新打开；
   *  - 执行循环在已结算计划上继续执行（`lro_reopen_for_execute`）。
   *
   * 语义：显式记录状态迁移原因、清空 `completedAt`（避免 `running` 与旧完成时间并存），
   * 并落盘 + 发进度事件。`aborted` 计划不可重开（返回 false）。
   */
  reopenPlan(planId: string, reason: string): boolean {
    const plan = this.getPlan(planId);
    if (!plan) return false;
    if (plan.status !== 'completed' && plan.status !== 'failed') return false;
    auditPlanStatusChange(plan, 'running', reason);
    plan.status = 'running';
    delete plan.completedAt;
    this.savePlan(plan);
    this.emitPlanProgress(plan);
    return true;
  }

  /**
   * 执行入口：把计划置 `running`（2026-12-06）。
   *
   * `completed/failed → running` 只能走 {@link reopenPlan} 显式重开（清 `completedAt`
   * + 留审计原因）；`aborted` 计划 fail-fast，避免中止后又被执行。
   */
  preparePlanForExecution(planId: string): Plan {
    const plan = this.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    if (plan.status === 'aborted') {
      throw new Error('Plan is aborted; refusing to execute steps');
    }
    if (!this.reopenPlan(planId, 'lro_reopen_for_execute')) {
      auditPlanStatusChange(plan, 'running', 'lro_execute_all_steps');
      plan.status = 'running';
    }
    return plan;
  }

  /**
   * 计划终态已由执行循环裁决后，**补发终态事件**（不改变 status / completedAt）。
   *
   * 与 `markStep*` 内联结算的差别：本方法只负责 UI / 历史通道的 `PLAN_COMPLETED`，
   * 状态由 LRO 的终态裁决（含目标门、准入拒绝、超轮次等）决定，避免"先 completed
   * 再 failed"或"先 completed 再 running"。
   */
  emitPlanSettled(planId: string): void {
    const plan = this.getPlan(planId);
    if (!plan) return;
    if (plan.status !== 'completed' && plan.status !== 'failed') return;
    this.emitPlanProgress(plan);
    this.emitPlanCompleted(plan);
  }

  /**
   * 中止**单个**计划（2026-11-08，真机 `plan_mw7m5cxi_7fc7`）。
   *
   * 语义：用户主动终止 ≠ 失败 ⇒ 活跃步骤落 `cancelled`、计划落 `aborted`
   * （此前 HTTP `POST /v1/plans/:id/abort` 走 `markStepFailed` ⇒ 计划被记成 `failed`
   * 且错误文案「已终止」，与审计/UI 的"已终止"状态自相矛盾）。
   *
   * @returns `false` = 计划不存在（HTTP 侧据此回 404）
   */
  async abortPlan(planId: string): Promise<boolean> {
    const plan = this.getPlan(planId);
    if (!plan) return false;

    for (const step of plan.steps) {
      if (step.status !== 'running' && step.status !== 'pending') continue;
      step.status = 'cancelled';

      const task = taskRegistry.getTask(step.taskId);
      if (task && task instanceof NoteTask) {
        task.setStatusDirect(TaskStatus.KILLED);
      } else if (task) {
        await task.kill().catch((e) => {
          void handleError(e, {
            module: 'tasks:TaskOrchestrator',
            action: 'abort_killTask',
            context: { stepId: step.id, taskId: step.taskId },
          });
        });
      }
    }

    auditPlanStatusChange(plan, 'aborted', 'user_abort');
    plan.status = 'aborted';
    plan.completedAt = new Date().toISOString();
    this.savePlan(plan);

    // 发射计划完成事件（中断）
    this.emitPlanCompleted(plan);
    return true;
  }

  /**
   * 终止所有活跃计划中的运行中或待处理任务（逐计划复用 `abortPlan`，语义唯一）
   */
  async abortAll(): Promise<void> {
    for (const plan of this.plans.values()) {
      if (plan.status !== 'running' && plan.status !== 'pending') continue;
      await this.abortPlan(plan.id);
    }
  }

  /**
   * 发射计划进度事件（节流：同一 plan ≥ 200ms 间隔，防止事件风暴）
   */
  private emitPlanProgress(plan: Plan): void {
    const now = Date.now();
    const last = this.lastProgressEmit.get(plan.id) ?? 0;
    if (now - last < 200) return; // 节流

    const progress = this.getPlanProgress(plan.id);
    if (!progress) return;

    this.lastProgressEmit.set(plan.id, now);
    const payload: PlanProgressData = {
      planId: plan.id,
      completedSteps: progress.completed,
      totalSteps: progress.total,
      percentage: progress.percent,
    };
    safePublish(
      OrchEvent.PLAN_PROGRESS,
      payload as unknown as Record<string, unknown>
    );
  }

  /**
   * 发射计划完成事件
   */
  private emitPlanCompleted(plan: Plan): void {
    safePublish(OrchEvent.PLAN_COMPLETED, {
      planId: plan.id,
      totalSteps: plan.steps.length,
      completedSteps: plan.steps.filter((s) => s.status === 'completed').length,
      failedSteps: plan.steps.filter((s) => s.status === 'failed').length,
      status: plan.status,
    });
  }

  /**
   * 保存所有计划到磁盘
   */
  async shutdown(): Promise<void> {
    for (const plan of this.plans.values()) {
      this.savePlan(plan);
    }
  }
}

export const taskOrchestrator = new TaskOrchestrator();
