/**
 * lro/contracts.ts — LongRunningTaskOrchestrator 的类型契约与角色常量
 *
 * 由 `tasks/LongRunningTaskOrchestrator.ts` 外迁（大文件拆分，见
 * `.trae/specs/file-size-debt-partition-plan.md` §44）：**只搬不改**（含全部原注释）。
 * 依赖方向：本模块**零依赖宿主** ⇒ 无循环；公开类型由宿主 **re-export** 保持公开面。
 */

import type { PdcaPhase } from '@modules/tasks/phases';
import type { TaskType } from '@modules/ai';
import type { Plan, PlanStep, PlanProgress } from '../TaskOrchestrator';
import type { LifecycleEvent } from '../LifecycleTracker';
import type { AuditReport } from '../AuditReport';
import type { createAgentIsolation } from '@modules/agent';

/** PDCA 状态快照（前端查询用） */
export interface PdcaStatus {
  taskId: string;
  planId: string;
  phase: PdcaPhase;
  /**
   * 2026-12-03（Agent 治理 P2-3）：当前阶段对应的 PDCA 角色 ID
   * （planner / executor / reviewer；decide 与终态为 undefined）。
   */
  roleId?: string;
  /**
   * 2026-11-07（真机）：会话与描述随状态一并返回 —— 否则同一任务的详情接口在
   * 「内存（重启前）」与「检查点（重启后）」两条路径字段不一致（列表接口已合并）。
   */
  sessionId?: string;
  description?: string;
  /**
   * 2026-11-09（Q2）：**任务实际生效的工作区**（执行侧 `isolation.workspace`）。
   *
   * 必须是"生效值"而非"会话配置值"：长程任务会把 cwd 对齐到会话工作区
   * （`alignTaskWorkspace`），裸会话落在 `<data>/workspace/sessions/<id>` —— 只有执行侧知道最终值。
   * 仅**内存路径**提供；检查点未记录该字段 ⇒ 重启后的回退读模型省略（不编造）。
   */
  workspace?: string;
  plan?: Plan;
  progress?: PlanProgress;
  /**
   * 已执行的 PDCA 轮次（2026-11-08，真机 `pdca_mw7qg094`）。
   *
   * 每轮 replan 会替换计划、步骤计数归零 ⇒ 只给 `progress.completed/total` 会让人误以为
   * "进度倒退"。轮次是**独立维度**：内存路径由编排器轮次计数器出，重启后由检查点回填。
   */
  loopIteration?: number;
  currentStep?: PlanStep;
  awaitUserDecision: boolean;
  decisionPrompt?: string;
  audit?: AuditReport;
  lifecycle: LifecycleEvent[];
}

/** PDCA 监控指标 */
export interface PdcaMetrics {
  /** 总 PDCA 循环次数 */
  totalCycles: number;
  /** 总步骤数 */
  totalSteps: number;
  /** 完成步骤数 */
  completedSteps: number;
  /** 失败步骤数 */
  failedSteps: number;
  /** 平均每步耗时（ms） */
  avgStepDurationMs: number;
  /** 平均 Review 分数（0-100） */
  avgReviewScore: number;
  /** Review 通过率 */
  reviewPassRate: number;
  /** 工具调用失败导致步骤失败数 */
  toolFailureSteps: number;
  /** 中断率（aborted / total） */
  abortRate: number;
}

/** 子 Agent 执行句柄 */
export interface SubAgentHandle {
  agentId: string;
  isolation: ReturnType<typeof createAgentIsolation>;
  output: string;
  completed: boolean;
  error?: string;
}

/**
 * 角色配置
 *
 * 2026-10-08（LRTO 步骤"执行不了"根因修复）：原 `toolsets: string[]` 抄的是 hermes
 * 工具集名（`terminal` / `research` / `code` …），本仓**没有这些工具** ⇒ 展开后
 * 23 个名字中 19 个永不命中 ⇒ 步骤实际拿到 0 个可用工具（实测 73 步 / 0 次工具调用）。
 * 现改为声明**任务类型**，工具名由 `getRealToolNamesForTask()` 从 `TOOL_CATEGORIES`
 * 单一事实源派生 —— **禁止手写工具名清单**。
 */
export interface RoleConfig {
  /** 角色 ID（`agent_roles.agent_id`；用于模型覆盖解析，提示词仍以 `agent/pdcaRoles` 为唯一事实源） */
  roleId: string;
  name: string;
  /** 任务类型（对齐 `modelRouter` 的 TaskType）：同时用于 ① 模型解析（任务分工/DB）② 工具范围派生 */
  taskType: TaskType;
  /** 是否给该角色装配工具。Planner 为**纯推理**角色（只输出 JSON 计划、不执行工具）⇒ false */
  useTools: boolean;
  systemPrompt: string;
}

/** PDCA 角色定义的**单一事实源**（2026-12-03，Agent 治理 P2）。 */
import { resolvePdcaRole } from '@openliri/agent/pdcaRoles';

function toRoleConfig(roleId: string): RoleConfig {
  const role = resolvePdcaRole(roleId);
  return {
    roleId,
    name: role.name,
    taskType: role.taskType,
    useTools: role.useTools,
    systemPrompt: role.systemPrompt,
  };
}

export const PLANNER_ROLE: RoleConfig = toRoleConfig('planner');

export const EXECUTOR_ROLE: RoleConfig = toRoleConfig('executor');

/** 步骤执行器回传的工具调用（与 `ParsedToolCall` 同形） */
export interface ExecutorToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * 步骤执行器返回值：纯文本，或"文本 + 工具调用"。
 *
 * 2026-10-08：原为 `Promise<string>` ⇒ 无法回传 `tool_calls` ⇒ `callModel` 只能 yield
 * 纯文本 ⇒ `executeTools` **结构性不可达**（日志指纹：`callModel 完成` 84 次、
 * `executeTools 开始执行` 0 次）。现扩展为可携带 `toolCalls`。
 *
 * G-2/D（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 D）：再扩展可选 `usage` ——
 * **自定义 `ExecutorFn` 的模型用量只能由执行器回传**（编排器无法观测其内部调用）；
 * 回传后由编排器 `recordDailyBudgetFromUsage()` 计入每日预算（与默认执行器同口径）。
 *
 * 2026-11-08（真机 `pdca_mw7rsd9j`）：**默认执行器也开始回传 `usage`** —— 用途是
 * 让 `TAORLoop` 拿到真实输入量（任务级 token 统计此前恒 0），而每日预算仍由默认执行器
 * 内部记账 ⇒ 包装器改用 `accountUsage:false` 区分，不再以"有没有 usage"判断是否重复计。
 */
export type ExecutorResult =
  | string
  | {
      content: string;
      toolCalls?: ExecutorToolCall[];
      /**
       * 本次调用的 LLM `usage`（`prompt_tokens`/`completion_tokens` 或 `inputTokens`/`outputTokens` 形）。
       * 默认执行器回传真实 provider 用量；自定义执行器可选回传。
       */
      usage?: unknown;
      /**
       * 本次调用的结束原因（provider 原值，如 `stop` / `max_tokens` / `length`）。
       *
       * 2026-11-08（真机 `pdca_mw7q12pb`）：思考型模型会把**输出预算全耗在思考**上
       * ⇒ content 为空但 `finishReason=max_tokens`。调用方据此区分「模型没答」与
       * 「预算被思考吃光」，避免用同样的提示词再烧一次重问。
       */
      finishReason?: string;
      /**
       * 本次调用实际使用的模型名（2026-11-18，债四「换算接线」补齐）。
       *
       * 自定义执行器的模型对编排器不可见 ⇒ 此前只能记 token、不能折算金额；
       * 回传本字段后 `guardExecutorWithDailyBudget` 会把它传给
       * `recordDailyBudgetFromUsage(usage, undefined, model)` 记 USD 台账。
       * 不回传 ⇒ 维持原行为（只记 token，不臆造金额）。
       */
      model?: string;
    };

/** 默认执行器函数类型 */
export type ExecutorFn = (params: {
  systemPrompt: string;
  userPrompt: string;
  /** 本次可用的**真实**工具名（由 `RoleConfig.taskType` 派生，禁止手写） */
  tools: string[];
  /**
   * C9（2026-11-05）：调用方追加的**合成工具**（结构化输出用，如 Planner 的 `submit_plan`）。
   *
   * 只做「出站函数定义」的最小投影（`input_schema` 与 `ToolSchemaLike` 同形），
   * 不进工具注册表、不被执行器执行 —— 由调用方读取 `toolCalls` 自行消费。
   */
  extraTools?: ReadonlyArray<{
    name: string;
    description?: string;
    input_schema?: unknown;
  }>;
  /** 模型解析用任务类型（任务分工 / DB 唯一事实来源） */
  taskType: TaskType;
  /**
   * 调用方角色 ID（P2-2，2026-12-03）：提供时优先读 `agent_roles.model` 覆盖
   * （`agent_id = roleId` 且启用、model 非空）；未提供 / 未配置 ⇒ 回退 `taskType` 任务分工。
   */
  roleId?: string;
  /**
   * 本次调用的**输出 token 上限**（不传 ⇒ 由 provider 默认值决定，实测 4096）。
   *
   * 2026-11-08（真机 `pdca_mw7q12pb`）：`deepseek-v4-pro` 带 `thinking` 能力，
   * 4096 的输出预算会被**思考过程**吃光（`llm_call_records`：`output_tokens=4096`
   * 连续两次、content 为空、无 tool_call）⇒ Planner 被判 `empty-output`。
   * 需要更大预算的调用方（如 Planner）显式传入。
   */
  maxTokens?: number;
  isolation: ReturnType<typeof createAgentIsolation>;
}) => Promise<ExecutorResult>;

/**
 * 步骤执行器返回值归一（兼容自定义 executor 仍返回 `string` 的旧形态）。
 *
 * 单一事实源：Orchestrator / ReviewGate / GoalEvaluateGate 三处共用 —— 原先三处
 * 各自声明了一份"同构"的 executor 形状，字符串/对象两种返回形态也各写一遍。
 */
export function normalizeExecutorResult(result: ExecutorResult): {
  content: string;
  toolCalls: ExecutorToolCall[];
} {
  if (typeof result === 'string') return { content: result, toolCalls: [] };
  return { content: result.content ?? '', toolCalls: result.toolCalls ?? [] };
}

/**
 * §5 P1: 任务消息回写格式（长程任务 → 对话会话）
 * RC-C（08-09）：任务内工具已从 LLM 模拟改为真实执行（globalToolManager），
 * content 为真实执行摘要文本，前端据 isTaskMessage 渲染为摘要样式。
 */
export interface TaskMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
}

/**
 * D5（M6，2026-08-13）：阶段回退增量 replan 记录
 * escalate 时捕获失败步骤与缺陷清单，重开循环时注入增量 replan 指令。
 */
export interface EscalationRecord {
  stepId: string;
  stepDescription: string;
  /** 缺陷清单（severity + description） */
  defects: string[];
}
