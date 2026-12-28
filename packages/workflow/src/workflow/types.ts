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
 * 工作流能力 seam 的契约类型（词汇表）
 *
 * 命名约定（R02）：不复用 workspace 域的 `WorkflowStep` / `WorkflowResult`，
 * 避免同名类型在同一语义空间重复定义。
 */

/**
 * 运行停止原因：封闭联合，seam 所有，消费方可穷举。
 *
 * - `completed`：全部步骤按序执行完成
 * - `cancelled`：运行被取消（当前已定义但未产生，取消 API 属 P1-4）
 * - `error`：约定义非法以外的失败（步骤失败 / 未知工作流 / 未注册 Provider）
 */

import type { RootCauseCandidate } from '@openliri/kernel';

export type WorkflowStopReason = 'completed' | 'cancelled' | 'error';

/** 工具副作用级别（与 `ToolSideEffect` 同一取值域） */
export type WorkflowSideEffectLevel = 'none' | 'local' | 'external';

/** 工作流级权限策略（缺省 `allowSideEffects:'none'`，fail-closed） */
export interface WorkflowPolicy {
  allowSideEffects?: WorkflowSideEffectLevel;
}

/** 步骤失败重试策略（默认不重试） */
export interface WorkflowRetryPolicy {
  /** 最多尝试次数（含首次） */
  maxAttempts: number;
  /** 失败后重试间隔（ms，默认 0） */
  backoffMs?: number;
}

export type WorkflowStepConditionOperator =
  | 'exists'
  | 'truthy'
  | 'equals'
  | 'notEquals';

/** 步骤执行条件（纯数据判断，不做字符串 eval） */
export interface WorkflowStepCondition {
  /** 数据引用（`steps.<id>.output[.path]` / `item[.path]` / `index`） */
  ref: string;
  op: WorkflowStepConditionOperator;
  /** `equals` / `notEquals` 的比较值 */
  value?: unknown;
}

/** 扇出聚合策略（#1620）：all 任一失败即失败（默认）/ any 至少一个成功 / threshold 成功数达到阈值 */
export type WorkflowForEachAggregation =
  | { mode: 'all' }
  | { mode: 'any' }
  | { mode: 'threshold'; threshold: number };

/** 列表扇出（对引用到的数组每项各执行一次该步骤） */
export interface WorkflowForEachSpec {
  /** 数组引用（`steps.<id>.output[.path]`） */
  ref: string;
  /** 该项扇出的并发上限（缺省沿用 run 的 maxConcurrency） */
  concurrency?: number;
  /** 聚合策略（缺省 all；失败项在输出数组中用 null 占位保持索引对齐） */
  aggregate?: WorkflowForEachAggregation;
}

/** 步骤失败后的运行策略（默认 fail：首错终止） */
export type WorkflowStepErrorPolicy = 'fail' | 'continue';

/** 步骤类型（Phase 2 Task 2-3）：默认 tool；agent 经公开 Agent 工具执行；team_task 经任务板工具执行 */
export type WorkflowStepKind = 'tool' | 'agent' | 'team_task';

/** 输出契约支持的 JSON Schema 子集类型（#1620） */
export type WorkflowOutputSchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null';

/**
 * 步骤输出契约（#1620，JSON Schema 子集）。
 * 只校验该步骤每次调用返回的 `output`（forEach 时逐项校验）。
 */
export interface WorkflowOutputSchema {
  type?: WorkflowOutputSchemaType | WorkflowOutputSchemaType[];
  properties?: Record<string, WorkflowOutputSchema>;
  required?: string[];
  items?: WorkflowOutputSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean | WorkflowOutputSchema;
  description?: string;
}

/** 有界循环终止原因（#1620 evaluator-optimizer 统一口径） */
export type WorkflowLoopStopReason =
  | 'passed'
  | 'max_iterations'
  | 'budget_exhausted'
  | 'error'
  | 'cancelled';

/** 评估检查项（与 VerifierAgent checks[] 同形；事件/UI 可回放） */
export interface WorkflowEvaluationCheck {
  item: string;
  passed: boolean;
}

/** 评估器判定结果（统一 evaluator 契约的 workflow 视图） */
export interface WorkflowStepEvaluationResult {
  passed: boolean;
  /** 原始判定词（如 APPROVE / REJECT / ESCALATE / approve / reject） */
  verdict?: string;
  /** 规范化后的决策（approve / reject / escalate / unknown） */
  decision?: 'approve' | 'reject' | 'escalate' | 'unknown';
  confidence?: number;
  feedback?: string;
  checks?: WorkflowEvaluationCheck[];
  criteria?: string[];
  /** 可选 token 用量（评估器自身调用消耗，计入 loop token 预算） */
  usage?: WorkflowStepUsage;
}

/** 单轮评估历史（回放/反馈回灌） */
export interface WorkflowEvaluationHistoryEntry {
  iteration: number;
  output: unknown;
  passed: boolean;
  verdict?: string;
  decision?: 'approve' | 'reject' | 'escalate' | 'unknown';
  confidence?: number;
  feedback?: string;
  checks?: WorkflowEvaluationCheck[];
  criteria?: string[];
}

/** 评估器输入（统一 evaluator seam 的 workflow 入口） */
export interface WorkflowEvaluatorInput {
  workflow: string;
  runId: string;
  stepId: string;
  step: WorkflowStepSpec;
  iteration: number;
  output: unknown;
  outputs: Record<string, unknown>;
  criteria: string[];
  /** 上一轮反馈（首轮缺省） */
  feedback?: string;
  history: WorkflowEvaluationHistoryEntry[];
  vars?: Record<string, unknown>;
  signal?: AbortSignal;
}

export type WorkflowEvaluator = (
  input: WorkflowEvaluatorInput
) =>
  | Promise<WorkflowStepEvaluationResult | unknown>
  | WorkflowStepEvaluationResult
  | unknown;

/**
 * 步骤评估器配置（#1620）：
 * - 字符串或 `{ tool }`：通过 Provider 调用评估工具（可注入 fake evaluator 作为工具）；
 * - 省略 `tool`：使用执行选项注入的 `evaluator` 或 Provider 的 `evaluateStep`。
 */
export interface WorkflowStepEvaluatorSpec {
  tool?: string;
  kind?: WorkflowStepKind;
  params?: Record<string, unknown>;
  criteria?: string | string[];
  /** 评估器失败时是否仍然允许继续（默认 false：fail-closed 立即失败） */
  failClosed?: boolean;
}

/** 步骤有界循环（#1620）：反复调用步骤直到 `until`/评估器通过或达到 `maxIterations` */
export interface WorkflowStepLoopSpec {
  /** 最大迭代次数（>=1；耗尽 ⇒ 步骤失败 WORKFLOW_LOOP_EXHAUSTED） */
  maxIterations: number;
  /** 时间预算（ms，可选；超时 ⇒ 步骤失败 WORKFLOW_LOOP_BUDGET_EXHAUSTED） */
  maxDurationMs?: number;
  /** token 预算（累计 Provider 返回的 usage；超限 ⇒ WORKFLOW_LOOP_BUDGET_EXHAUSTED） */
  maxTokens?: number;
  /**
   * 终止条件（每轮执行后对含当前输出的 outputs 求值；成立 ⇒ 成功）。
   * 与 `evaluator`/`criteria` 至少声明一个；两者同时声明时需同时满足。
   */
  until?: WorkflowStepCondition;
  /** 显式验收标准（传入评估器；也作为事件/UI 的 criteria 字段） */
  criteria?: string | string[];
  /** 评估器配置（evaluator-optimizer 收敛判定，失败反馈回灌下一轮） */
  evaluator?: WorkflowStepEvaluatorSpec | string;
  /** `evaluator` 的别名（与 issue 术语 evaluate gate 对齐） */
  evaluate?: WorkflowStepEvaluatorSpec | string;
}

/** else 替代分支声明（#1620）：when 不满足时执行，共享原步骤 id 与 dependsOn */
export interface WorkflowStepBranchSpec {
  tool: string;
  kind?: WorkflowStepKind;
  params?: Record<string, unknown>;
  timeoutMs?: number;
  retry?: WorkflowRetryPolicy;
  outputSchema?: WorkflowOutputSchema;
}

/** 单个步骤的定义（声明式，可含依赖） */
export interface WorkflowStepSpec {
  /** 步骤唯一标识（同一工作流内唯一） */
  id: string;
  /** 人类可读描述（用于日志与进度展示） */
  description: string;
  /** 实际调用的工具名；领域别名由各 Provider 自行解析 */
  tool: string;
  /** 步骤类型（缺省 tool）：agent / team_task 由模板 Provider 映射到公开工具路径 */
  kind?: WorkflowStepKind;
  /** 步骤参数（可选，与运行时参数合并） */
  params?: Record<string, unknown>;
  /** 前置步骤 id 列表（由 seam 做静态校验与拓扑排序） */
  dependsOn?: string[];
  /** 单步超时（ms；仅支持步骤调度能力的 Provider 生效） */
  timeoutMs?: number;
  /** 失败重试策略（仅显式声明才重试） */
  retry?: WorkflowRetryPolicy;
  /** 执行条件（不满足 ⇒ 该步 skipped，不调用工具） */
  when?: WorkflowStepCondition;
  /** when 不满足时的替代分支（与 loop/forEach 互斥；未声明则保持 skipped） */
  else?: WorkflowStepBranchSpec;
  /** 步骤输出契约（#1620）：违规 ⇒ 步骤失败（声明 retry 时可重试） */
  outputSchema?: WorkflowOutputSchema;
  /** 程序化门（#1620）：对上游输出做断言；不通过 ⇒ 步骤失败（区别于 when 的跳过） */
  gate?: WorkflowStepCondition;
  /** 显式验收标准（#1620；loop / evaluate 门共用） */
  criteria?: string | string[];
  /** 评估器门（#1620）：对步骤输出调用统一 evaluator；不通过 ⇒ 步骤失败（fail-closed） */
  evaluate?: WorkflowStepEvaluatorSpec | string;
  /** `evaluate` 的别名（评估器门） */
  evaluator?: WorkflowStepEvaluatorSpec | string;
  /** 有界循环（#1620）：与 forEach 互斥；每轮输出会暂存供下一轮/until 读取 */
  loop?: WorkflowStepLoopSpec;
  /** 列表扇出（与 `$ref` 语法一致） */
  forEach?: WorkflowForEachSpec;
  /** 失败策略：默认 `fail` |
   * `continue` = 记录失败后继续执行无依赖关系的后续步骤 */
  onError?: WorkflowStepErrorPolicy;
}

/** 一个工作流的定义 */
export interface WorkflowDefinition {
  /** 工作流名称（全局唯一，跨 Provider 汇总时用于查找） */
  name: string;
  description: string;
  steps: WorkflowStepSpec[];
  /** 工作流级权限策略（缺省 none）；由 Provider 执行前预检消费 */
  policy?: WorkflowPolicy;
  /** 独立步骤的默认并发上限（缺省 1；也可由 execute options 覆盖） */
  maxConcurrency?: number;
}

/**
 * 运行结果。
 *
 * - `value` 仅在 `stopReason === 'completed'` 时有意义
 * - 非 `completed` 时 `error` 必须非空（消费方据此报错，不得报告部分输出）
 */
export interface WorkflowRunResult {
  stopReason: WorkflowStopReason;
  /** 已成功完成的步骤 id（按执行顺序） */
  completedSteps: string[];
  /** 失败步骤 id（`onError:'continue'` 时可多于一个） */
  failedSteps?: string[];
  /** 被条件/上游失败/空扇出跳过的步骤 id */
  skippedSteps?: string[];
  value?: unknown;
  error?: string;
}

/** 跨 Provider 汇总的工作流条目 */
export interface WorkflowSummary {
  name: string;
  description: string;
  providerId: string;
}

// ─── run 级观察与记录（P1-3） ──────────────────────────────────────────────

/**
 * 工作流 run 观察者（run 级 + 成员级）。
 *
 * seam 只负责**通知**，不负责落盘：事件写入权集中在 chat loop 层
 * （`ChatManager.appendStreamEvent` → `EventLogStorage`，唯一权威）。
 * 观察者由调用方（工具）注入，把 run 记录随 `ToolResult.metadata` 带出，
 * 最终由 `MessageToEventMigrator.convertMessage` 投影为持久事件。
 *
 * 成员级回调是 `WorkflowStepObserver` 的超集：一次注入即可收齐两级事件。
 */
export interface WorkflowRunObserver extends WorkflowStepObserver {
  onRunStart?(info: WorkflowRunStartInfo): void;
  onRunEnd?(info: WorkflowRunEndInfo): void;
}

/** run 开始信息 */
export interface WorkflowRunStartInfo {
  /** 运行标识（engine 生成；与 run_end 配对） */
  runId: string;
  workflow: string;
  providerId: string;
  /** 计划执行的步骤 id（拓扑序） */
  steps: string[];
  /** 开始时间戳（ms） */
  startedAt: number;
}

/** run 结束信息 */
export interface WorkflowRunEndInfo {
  runId: string;
  workflow: string;
  providerId: string;
  stopReason: WorkflowStopReason;
  /** 已完成的步骤 id */
  completedSteps: string[];
  /** 首个未完成的步骤 id（仅 stopReason='error' 时给出） */
  failedStep?: string;
  error?: string;
  /** 总耗时（ms） */
  durationMs: number;
  /**
   * P0-2（接线期②）：失败步骤的**上游根因候选集**，按因果强度降序（`score`）。
   *
   * 仅在 `stopReason === 'error'`、能定位 `failedStep`、且该步骤在计划内时给出；
   * 每条候选自带 `pathEvidenceRefs`（形如 `run:<runId>#step:<stepId>`）供独立复核。
   *
   * 持久化（②b，2026-09-24 已接通，`9540bc636`）：随 `ToolResult.metadata.workflowRun` 由
   * `MessageToEventMigrator` → `workflowRunProjection` 落为 `assistant/workflow_run_end` 事件，
   * 再由 `EventMessageDeriver` 聚合为 `workflow_run` 卡片 ⇒ 刷新/重启后仍可回答"哪步失败、根因候选是谁"。
   * （早期"持久化投影尚未接线"的注释已过期，spec `graph-engineering-p0.md` §7.4 为实施记录。）
   */
  rootCauseCandidates?: RootCauseCandidate[];
}

// ─── 成员级（步骤）观察与记录（P1-3 待续） ────────────────────────────────

/**
 * 步骤结束结果（成员级封闭联合）。
 *
 * `skipped` = 条件不满足 / 上游失败被跳过 / 空扇出（不调用工具，不算成功）。
 */
export type WorkflowStepOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

/**
 * Provider 侧步骤上报契约（Provider → seam）。
 *
 * Provider 只上报**自己观察到的事实**：`runId` 由 seam 账本注入（Provider 无需知晓），
 * `durationMs` 由账本按 start/end 时间戳计算，避免两处各算一份而漂移。
 *
 * 未实现上报的 Provider 可忽略该参数（观察为可选能力），此时不变式由账本兜底合成。
 */
export interface WorkflowStepReporter {
  onStepStart?(report: WorkflowStepStartReport): void;
  onStepEnd?(report: WorkflowStepEndReport): void;
}

/** 步骤开始上报（Provider → seam） */
export interface WorkflowStepStartReport {
  /** 步骤 id（与 `WorkflowStepSpec.id` 同源；seam 据此校验其是否在计划内） */
  stepId: string;
  /** 实际调用的工具名 */
  tool: string;
  /** 人类可读描述 */
  description: string;
  /** 开始时间戳（ms） */
  startedAt: number;
}

/** 循环步骤的单轮记录（#1620：每轮评估/迭代可见性） */
export interface WorkflowStepIterationInfo {
  iteration: number;
  ok: boolean;
  attempts: number;
  durationMs: number;
  tokens?: number;
  error?: string;
  /** 本轮验收标准（评估型循环） */
  criteria?: string[];
  /** 原始判决词（如 APPROVE/REJECT/approve/reject） */
  verdict?: string;
  /** 规范化决策（approve/reject/escalate/unknown） */
  decision?: 'approve' | 'reject' | 'escalate' | 'unknown';
  /** 评估是否通过（缺省按 ok） */
  passed?: boolean;
  confidence?: number;
  checks?: WorkflowEvaluationCheck[];
  feedback?: string;
  /** 本轮终止原因（passed / max_iterations / budget_exhausted / error / cancelled） */
  stopReason?: WorkflowLoopStopReason;
}

/** 步骤结束上报（Provider → seam） */
export interface WorkflowStepEndReport {
  stepId: string;
  outcome: WorkflowStepOutcome;
  /** 失败原因（`outcome !== 'completed'` 时应给出） */
  error?: string;
  /** 实际尝试次数（重试后 > 1；未提供不展示） */
  attempts?: number;
  /** 循环步骤每轮记录（非循环步骤缺省） */
  iterations?: WorkflowStepIterationInfo[];
  /** 循环终止原因（非循环步骤缺省） */
  stopReason?: WorkflowLoopStopReason;
}

/**
 * 步骤观察者（seam → 消费方）。
 *
 * 配对不变式由 seam 账本保证：每次 `onStepStart` 在本 run 内**恰好**对应一次
 * `onStepEnd`（Provider 未上报结束时由账本合成，`synthesized: true`）。
 */
export interface WorkflowStepObserver {
  onStepStart?(info: WorkflowStepStartInfo): void;
  onStepEnd?(info: WorkflowStepEndInfo): void;
}

/** 步骤开始信息（已注入 `runId`） */
export interface WorkflowStepStartInfo extends WorkflowStepStartReport {
  runId: string;
}

/** 步骤结束信息 */
export interface WorkflowStepEndInfo extends WorkflowStepEndReport {
  runId: string;
  /** 回填自配对的 start：保证 `step_end` 事件自包含，读取端无需跨事件关联 */
  tool: string;
  description: string;
  /** 耗时（ms，由账本计算） */
  durationMs: number;
  /**
   * 由 seam **强制结算**（Provider 未上报结束——例如取消宽限期到期后 Provider 仍在后台执行）。
   * 读取端据此区分"真实结束"与"宿主兜底结算"。
   */
  synthesized?: boolean;
}

/**
 * 单个步骤的记录（start/end 配对）。
 *
 * `end` 可选是**装配期**的现实：消费方在 `onStepStart` 时即创建条目、在 `onStepEnd` 时回填。
 * 不变式要求是"一次 run 结束时 `end` 必须已回填"，由账本保证（并在集成测试中断言）。
 */
export interface WorkflowStepRecord {
  start: WorkflowStepStartInfo;
  end?: WorkflowStepEndInfo;
}

/** run 记录载体（随 `ToolResult.metadata.workflowRun` 传递） */
export interface WorkflowRunRecord {
  start?: WorkflowRunStartInfo;
  end?: WorkflowRunEndInfo;
  /** 成员级步骤记录（按执行序） */
  steps?: WorkflowStepRecord[];
  /**
   * 实时落盘标记（P1-19 ①，2026-10-05）：本 run 的 4 类事件已由**实时路径**（执行期）
   * 写入会话事件日志 ⇒ `projectWorkflowRunEvents` 批末投影**跳过**，避免同
   * `runId`+`stepId` 重复落盘。
   *
   * 持久化布尔标记（CS02：状态判定不作字符串匹配）；缺省（旧数据 / 实时路径未生效）
   * ⇒ 走批末投影兜底（完整）。
   */
  liveEmitted?: boolean;
}

/**
 * 工作流执行选项（P1-4）。
 *
 * 收拢为 options 包而非继续追加位置参数，避免签名为 `execute(name, params, observer?, signal?, …)`。
 */
export interface WorkflowExecuteOptions {
  /** run 级观察者（P1-3） */
  observer?: WorkflowRunObserver;
  /**
   * 外部取消信号（P1-4）：中止后 seam 不再推进，Provider 在**步骤边界**返回 `cancelled`。
   *
   * 局限：同进程直调下无法中断"正在执行中"的单个步骤，仅在其后的边界生效；
   * 该局限随 P2-2（执行隔离）消除。
   */
  signal?: AbortSignal;
  /**
   * 取消宽限期（ms，P2-2）。
   *
   * 外部 signal 中止后，若 Provider 在该时长内仍未结算，则**强制结算**为 `cancelled`
   * （正在执行的步骤仍在后台跑完，其结果被丢弃——本仓步骤为进程内工具调用，无法中断）。
   * 默认 5000；`0` 表示中止即结算。
   */
  gracePeriodMs?: number;
  /** 独立步骤并行上限（覆盖定义上的 maxConcurrency；缺省 1，保持旧 Provider 串行语义） */
  maxConcurrency?: number;
  /**
   * 步骤执行上下文（不透明透传给 Provider；模板 Provider 用其传递 ToolUseContext
   * 以让内层工具走同一权限/会话链）。
   */
  stepContext?: unknown;
  /** 统一评估器回调（#1620）：loop.evaluator / evaluate 门使用；确定性测试可注入 fake */
  evaluator?: WorkflowEvaluator;
  /** `evaluator` 别名 */
  evaluate?: WorkflowEvaluator;
}

/** 步骤级调用（Provider 实现 `invokeStep` 后由 seam 调度器逐/并发调用） */
export interface WorkflowStepInvocationContext {
  runId: string;
  /** 运行时参数（未与步骤 params 合并；提供方自行合并解析） */
  params: Record<string, unknown>;
  /** 已完成步骤的输出（`outputs[stepId]`） */
  outputs: Record<string, unknown>;
  /** 扇出上下文变量（`item` / `index`） */
  vars?: Record<string, unknown>;
  /** 外部/步骤级取消信号 */
  signal?: AbortSignal;
  /** 调用方透传上下文（如 ToolUseContext） */
  stepContext?: unknown;
  /** 循环迭代序号（1 起；非循环步骤缺省） */
  iteration?: number;
  /** 上一轮评估反馈（feedback 回灌；首轮缺省） */
  feedback?: string;
  /** 本轮验收标准（评估型循环） */
  criteria?: string[];
  /** 评估历史（供评估器/下一轮使用） */
  evaluationHistory?: WorkflowEvaluationHistoryEntry[];
}

/** Provider 可选上报的 token 用量（loop maxTokens 预算消费） */
export interface WorkflowStepUsage {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** 步骤级返回值（`output` 进入 outputs[stepId]，供后续 `$ref` 引用） */
export interface WorkflowStepInvocationResult {
  output?: unknown;
  /** 可选 token 用量；未上报时 loop token 预算无法计量 */
  usage?: WorkflowStepUsage;
}
