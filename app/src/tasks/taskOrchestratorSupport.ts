/**
 * TaskOrchestrator 类型/常量与顶层辅助（P3-3 #1824/#1828 自 TaskOrchestrator.ts 抽出）
 */
import type { ToolOutcomeSummary } from './lro/stepHelpers';
import { resolveDataSubDir } from '@openliri/infra/environment';
import {
  parseSuccessCriteria,
  type SuccessCriteria,
} from '@shared/utils/successCriteria';
import type { PlanReview } from './PlanReview';
import type { ReviewDecision } from './PlanReview';
import { globalEventBus } from '@openliri/kernel/events/EventBus.js';
import { handleError } from '@openliri/infra/error';

export function safePublish(
  event: string,
  payload: Record<string, unknown>
): void {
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
export function generateStepId(): string {
  return `step_${nextStepId++}_${Date.now().toString(36)}`;
}

export const PLANS_DIR = resolveDataSubDir('plans');
