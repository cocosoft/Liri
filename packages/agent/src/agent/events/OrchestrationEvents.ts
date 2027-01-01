/**
 * 编排事件类型
 *
 * 定义 DAG 编排执行过程中的 SSE 事件流，
 * 供前端实时展示编排过程和 Rule Check Gate 状态。
 */

// ========== 编排事件类型扩展 ==========

// H5-① 收口（台账 D-67）：常量定义已下沉至 core 层 types 模块的 `orchestrationEvents`，
// 此处仅**转出**（对外导出名与成员逐字不变）。
// 原因：`core/events/` 下 3 个消费方（EventBusOTelBridge / OrchestrationMetrics / TokenTracker）
// 需要该常量，而 core 不得依赖 app 层 ⇒ 定义归 core，app 层转出。
// 载荷接口与 `deriveParallelEndData` **仍留在本文件**（app 层领域载荷，core 侧不需要）。
export {
  OrchestrationEventType,
  type OrchestrationEventTypeValue,
} from '@openliri/kernel/orchestrationEvents.js';

// ========== 编排事件数据载荷类型 ==========

/** 编排开始事件数据 */
export interface OrchStartData {
  /** 工作项 ID */
  workItemId: string;
  /** 任务定义列表 */
  tasks: Array<{
    id: string;
    name: string;
    dependsOn: string[];
  }>;
  /** 执行层级（每层可并行） */
  layers: string[][];
  /** 总任务数 */
  totalTasks: number;
}

/** 任务开始事件数据 */
export interface OrchTaskStartData {
  /** 任务 ID */
  taskId: string;
  /** 任务名称 */
  taskName: string;
  /** 所在层级 */
  layer: number;
  /** 同层并行任务数 */
  parallelCount: number;
}

/** 任务进度事件数据 */
export interface OrchTaskProgressData {
  /** 任务 ID */
  taskId: string;
  /** 进度百分比 (0-100) */
  progress: number;
  /** 进度描述 */
  message: string;
}

/** 任务完成事件数据 */
export interface OrchTaskEndData {
  /** 任务 ID */
  taskId: string;
  /** 任务名称 */
  taskName: string;
  /** 是否成功 */
  success: boolean;
  /** 结果内容 */
  content?: string;
  /** 错误信息 */
  error?: string;
  /** 耗时（毫秒） */
  durationMs: number;
}

/** 规则检查事件数据 */
export interface RuleCheckData {
  /** 检查规则 ID */
  ruleId: string;
  /** 规则名称 */
  ruleName: string;
  /** 检查的文件 */
  filePath?: string;
  /** 检查结果描述 */
  message: string;
  /** 是否通过 */
  passed: boolean;
  /** 是否需要人工审核 */
  needsReview: boolean;
}

/** Council 辩论回合数据 */
export interface CouncilRoundData {
  /** 回合编号 */
  round: number;
  /** 发言 Agent ID */
  agentId: string;
  /** 发言 Agent 名称 */
  agentName: string;
  /** 发言内容 */
  content: string;
  /** 立场（support/oppose/neutral） */
  stance: 'support' | 'oppose' | 'neutral';
  /** 置信度 (0-1) */
  confidence: number;
}

/** Council 辩论回合开始事件数据 */
export interface CouncilRoundStartData {
  /** 回合编号 */
  round: number;
  /** 总回合数 */
  totalRounds: number;
  /** session ID */
  sessionId: string;
}

/** Council Agent 开始发言事件数据 */
export interface CouncilAgentSpeakingData {
  /** Agent ID */
  agentId: string;
  /** Agent 名称 */
  agentName: string;
  /**
   * Agent 角色（H-2-R4，2026-10-18）：取 `agentId`（architect / security / …）。
   * 供 `OrchestrationMetrics.byRole` 聚合；此前只带 `agentName` ⇒ 该维度恒空。
   */
  agentRole: string;
  /** 回合编号 */
  round: number;
  /** session ID */
  sessionId: string;
}

/** Council Agent 发言内容增量事件数据 */
export interface CouncilAgentDeltaData {
  /** Agent ID */
  agentId: string;
  /** Agent 名称 */
  agentName: string;
  /** Agent 角色（H-2-R4）：取 `agentId`，供 `byRole` 聚合 */
  agentRole: string;
  /** 内容块（完整发言或增量块） */
  content: string;
  /** 回合编号 */
  round: number;
  /** 是否该 Agent 发言结束 */
  isFinal: boolean;
  /** session ID */
  sessionId: string;
}

/** Council 辩论结束数据 */
export interface CouncilEndData {
  /** 总回合数 */
  totalRounds: number;
  /** 最终结论 */
  conclusion: string;
  /** 各 Agent 投票结果 */
  votes: Array<{
    agentId: string;
    agentName: string;
    vote: 'support' | 'oppose' | 'abstain';
    reason: string;
  }>;
  /** 胜出方案 */
  winningProposal: string;
}

/** Council 辩论详情（用户追问时返回） */
export interface CouncilDetailData {
  /** 原始议题 */
  topic: string;
  /** 所有回合记录 */
  rounds: CouncilRoundData[];
  /** 辩论结论 */
  conclusion: CouncilEndData;
  /** 开始时间 */
  startTime: string;
  /** 结束时间 */
  endTime: string;
}

/** Swarm Agent 状态数据 */
export interface SwarmAgentStatusData {
  /** Agent ID */
  agentId: string;
  /** Agent 名称 */
  agentName: string;
  /** Agent 角色 */
  role: string;
  /** 状态 */
  status: 'idle' | 'running' | 'completed' | 'error';
  /** 当前任务 */
  currentTask?: string;
  /** 关联的 Agent ID */
  connections: string[];
  /** O0-3/O1-2：批次/会话归属（AgentSwarm 发布载荷） */
  swarmSessionId?: string;
  sessionId?: string;
  detail?: string;
  durationMs?: number;
  tokens?: number;
  retry?: boolean;
  attempt?: number;
}

/** O1-2/O0-3：Swarm Agent 状态字面量单一事实源（发布方引用常量，不裸写状态词） */
export const SWARM_AGENT_STATUS_IDLE = 'idle' satisfies SwarmAgentStatusData['status'];
export const SWARM_AGENT_STATUS_RUNNING =
  'running' satisfies SwarmAgentStatusData['status'];
export const SWARM_AGENT_STATUS_COMPLETED =
  'completed' satisfies SwarmAgentStatusData['status'];
export const SWARM_AGENT_STATUS_ERROR =
  'error' satisfies SwarmAgentStatusData['status'];

/** Swarm 调度数据 */
export interface SwarmDispatchData {
  /** 总任务数 */
  totalTasks: number;
  /** Agent 分配 */
  assignments: Array<{
    agentId: string;
    taskIds: string[];
  }>;
}

// ========== 并行执行事件数据（方案 7） ==========

/** 并行执行开始事件数据 */
export interface ParallelStartData {
  /**
   * 批次唯一标识（H-2-R11）。
   *
   * 2026-10-20：此前只在发布处裸传（类型里缺字段）⇒ 配对器"按批次配对"的依据没有契约约束；
   * 现显式登记，供 `OrchestrationEventPairer`（`PAIR_KEY_FIELDS`）与离线重放共用。
   */
  agentId?: string;
  /**
   * 归属会话（2026-10-20）。
   *
   * `OrchestrationHistoryAdapter` 以此落盘到 `workitems/<sessionId>_orchestration_history.jsonl`
   * —— 缺它时该事件**整条被丢弃**（`extractItemId` 返回 null）⇒ 蜂群批次在历史里不可见。
   */
  sessionId?: string;
  /** 总任务数 */
  totalTasks: number;
  /** 任务描述列表 */
  tasks: Array<{
    description: string;
    agentType?: string;
    name?: string;
  }>;
}

/** 并行子任务开始事件数据 */
export interface ParallelTaskStartData {
  /** Agent ID */
  agentId: string;
  /** 任务名称 */
  taskName: string;
  /** 任务描述 */
  description: string;
}

/** 并行子任务完成事件数据 */
export interface ParallelTaskCompleteData {
  /** Agent ID */
  agentId: string;
  /** 任务名称 */
  taskName: string;
  /** 是否成功 */
  success: boolean;
  /** 输出内容 */
  output?: string;
  /** 错误信息 */
  error?: string;
  /** 耗时 */
  durationMs: number;
}

/** 并行执行完成事件数据 */
export interface ParallelEndData {
  /** 批次唯一标识（与 `ParallelStartData.agentId` 同源 ⇒ 配对器按批次精确匹配） */
  agentId?: string;
  /** 归属会话（与 `ParallelStartData.sessionId` 同源 ⇒ 历史落盘用） */
  sessionId?: string;
  /** 总任务数 */
  totalTasks: number;
  /** 成功任务数 */
  completedTasks: number;
  /** 失败任务数（仅统计**已投递**的任务） */
  failedTasks: number;
  /** **投递缺口**（未投递数 = `totalTasks - deliveredTasks`，下限 0）—— **不等于**取消事实 */
  cancelledTasks: number;
  /** **取消事实**（批次是否被取消，取引擎终态快照）—— 必须与 `cancelledTasks` **并列判读** */
  cancelledFact: boolean;
}

/** {@link deriveParallelEndData} 的输入：批次**原始事实**（调用方不做二次派生） */
export interface ParallelEndFacts {
  /** 批次计划任务总数 */
  totalTasks: number;
  /** 成功任务数 */
  succeededTasks: number;
  /** **已投递**任务数（`AgentSwarm` 实际放行的 worker 数） */
  deliveredTasks: number;
  /** 取消**事实**（引擎终态快照；禁止在本函数内重读 `signal.aborted`） */
  cancelledFact: boolean;
}

/**
 * 由批次原始事实派生 `PARALLEL_END` 载荷（P1-11 / Liri v1.4 复审 D1-D2）。
 *
 * **两个取消量语义不同，必须并列派生、禁止互相替代**：
 * - `cancelledTasks` = **投递缺口**（未投递数）：取消发生在**投递阶段**时 > 0；
 * - `cancelledFact`  = **取消事实**：取消发生在**收尾阶段**（门禁/合成）时任务已全部投递
 *   ⇒ `cancelledTasks = 0` 而 `cancelledFact = true`。
 * 只发前者（修复前的实际行为）⇒ 控制面会把"3/3 成功后被取消"读成"正常结束"。
 *
 * 本函数是这两个量的**单一派生源**：事件载荷与面向用户的归因文案共用同一次派生，
 * 避免两处独立计算后口径漂移。
 */
export function deriveParallelEndData(
  facts: ParallelEndFacts
): ParallelEndData {
  const delivered = Math.max(0, facts.deliveredTasks);
  return {
    totalTasks: facts.totalTasks,
    completedTasks: facts.succeededTasks,
    failedTasks: Math.max(0, delivered - facts.succeededTasks),
    cancelledTasks: Math.max(0, facts.totalTasks - delivered),
    cancelledFact: facts.cancelledFact,
  };
}

/** 上下文层加载数据 */
export interface ContextLayerData {
  /** 层级编号 */
  layer: number;
  /** 层级名称 */
  layerName: string;
  /** 加载的内容概要 */
  summary: string;
  /** 注入的规则数 */
  rulesCount?: number;
  /** 注入的知识条目数 */
  knowledgeCount?: number;
  /** 注入的工具数 */
  toolsCount?: number;
}

/** DAG 步骤开始事件数据 */
export interface OrchStepStartData {
  /** 任务 ID */
  taskId: string;
  /** 步骤名称 */
  stepName: string;
  /** 依赖的步骤名列表 */
  dependsOn?: string[];
}

/** DAG 步骤增量输出事件数据 */
export interface OrchStepDeltaData {
  /** 任务 ID */
  taskId: string;
  /** 步骤名称 */
  stepName: string;
  /** 增量输出内容 */
  output: string;
}

/** DAG 步骤完成事件数据 */
export interface OrchStepCompletedData {
  /** 任务 ID */
  taskId: string;
  /** 步骤名称 */
  stepName: string;
  /** 耗时（毫秒） */
  duration: number;
  /** 状态 */
  status: 'success' | 'failed';
}

/** 计划开始执行事件数据 */
export interface PlanStartData {
  /** 计划 ID */
  planId: string;
  /** 计划描述 */
  description: string;
  /** 总步骤数 */
  totalSteps: number;
}

/** 计划步骤开始事件数据 */
export interface PlanStepStartData {
  /** 计划 ID */
  planId: string;
  /** 步骤索引 */
  stepIndex: number;
  /** 步骤名称 */
  stepName: string;
  /** 步骤描述 */
  description: string;
}

/** 计划步骤完成事件数据 */
export interface PlanStepCompletedData {
  /** 计划 ID */
  planId: string;
  /** 步骤索引 */
  stepIndex: number;
  /** 执行结果摘要 */
  result?: string;
}

/** 计划进度更新事件数据 */
export interface PlanProgressData {
  /** 计划 ID */
  planId: string;
  /** 已完成步骤数 */
  completedSteps: number;
  /** 总步骤数 */
  totalSteps: number;
  /** 进度百分比 (0-100) */
  percentage: number;
}

/** Agent Chain 链式调用开始事件数据 */
export interface ChainStartData {
  /** 链 ID */
  chainId: string;
  /** 链名称 */
  chainName: string;
  /** 总步骤数 */
  totalSteps: number;
  /** 输入内容 */
  input: string;
}

/** Agent Chain 步骤事件数据 */
export interface ChainStepData {
  /** 链 ID */
  chainId: string;
  /** 步骤索引（从 1 开始） */
  stepIndex: number;
  /** 总步骤数 */
  totalSteps: number;
  /** 步骤名称 */
  stepName: string;
  /** 步骤状态 */
  status: 'running' | 'completed' | 'failed' | 'skipped' | 'aborted';
  /** 输出内容 */
  output?: string;
  /** 错误信息 */
  error?: string;
  /** 耗时（毫秒） */
  durationMs?: number;
}

/** Agent Chain 链式调用完成事件数据 */
export interface ChainEndData {
  /** 链 ID */
  chainId: string;
  /** 链名称 */
  chainName: string;
  /** 最终状态 */
  status: 'completed' | 'failed' | 'aborted';
  /** 总耗时（毫秒） */
  totalDurationMs: number;
  /** 总 Token 用量 */
  totalTokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** 错误信息 */
  error?: string;
}

// H5-② 收口（台账 D-203）：`OrchestrationStatus` / `OrchestrationSnapshot` 定义已下沉至
// core 层 types 模块的 `orchestrationSnapshot`，此处仅**转出**（对外导出名与形状逐字不变）。
// 原因：`infrastructure/http/handlers/orchestration-handlers.ts` 需要其类型位，而 service
// 不得依赖 app 层（门禁连类型导入也计）⇒ 定义归 core，app 层转出。
export type {
  OrchestrationStatus,
  OrchestrationSnapshot,
} from '@shared/types/orchestrationSnapshot';
