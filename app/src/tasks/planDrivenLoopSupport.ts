/**
 * PlanDrivenLoop 顶层配置/辅助（P3-3 #1824/#1828 自 PlanDrivenLoop.ts 抽出）
 */
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { TAORLoop } from '@modules/query/TAORLoop.js';
import type { TAORLoopDeps } from '@modules/query/TAORLoop.js';
import {
  TaskDecomposer,
  MAX_SUBTASKS,
} from '@modules/ai/router/TaskDecomposer.js';
import {
  buildPlanLoopResult,
  type BlockedStepInfo,
  type PlanDrivenLoopResult,
  type StepResult,
  type StepState,
} from './lro/planLoopResult.js';
import type { Plan, PlanProgress } from './TaskOrchestrator.js';
import type { AIProvider } from '@modules/ai/providers/AIProvider.js';
import {
  scheduleTopoBatches,
  computeTopoSkips,
  type TopoTaskStatus,
} from './topoBatches.js';
import {
  buildFastPathPolicy,
  type FastPathPolicy,
} from '@shared/types/fast-path';
import { resolveFastPathPolicy } from './fastPathPolicy';
import { emitPdcaLiveEvent } from './PdcaLiveEvents.js';
import {
  DEFAULT_ESCALATE_FAILURE_RATE,
  DEFAULT_ESCALATE_MIN_SAMPLES,
  getTaskOutcomeLedger,
  shouldEscalateGranularity,
  TaskOutcomeLedger,
} from './behaviorFeedback.js';
import { getRuntimeConfig } from '@openliri/infra/config';

const logger = getLogger('tasks:planDrivenLoop');

// ─── 类型定义 ──────────────────────────────────────────

/**
 * 2026-11-28（R04-001 / 例外 FSE-002 拆除）：步骤结果与汇总类型、以及汇总构建已外移到
 * `./lro/planLoopResult`；此处继续 re-export，既有导入面（编排器 / 测试）零改动。
 */
export type {
  BlockedStepInfo,
  PlanDrivenLoopResult,
  StepResult,
  StepState,
} from './lro/planLoopResult.js';

/** TAORLoop 工厂可选参数（对齐 ChatManager._getOrCreateTAORLoop / PdcaLauncher.deps 契约） */
export interface TAORLoopFactoryOptions {
  maxTurnsMultiplier?: number;
  privateInstance?: boolean;
}

/** PlanDrivenLoop 配置 */
export interface PlanDrivenLoopConfig {
  /** TAORLoop 实例（必需；未注入 taorLoopFactory 时 decomposed 步骤也复用此实例串行执行） */
  taorLoop: TAORLoop;
  /**
   * P0-1 真并行（2026-09-06）：每步独立 TAORLoop 实例工厂——无依赖步骤批次并行的安全前提
   * （共享实例内部 turn/stopped/守卫状态无法并发）。签名与 PdcaLauncher.deps.taorLoopFactory
   * 一致（可整体复用）；未注入则保持逐步骤串行（现状零回归）。同批并行步数天然 ≤ MAX_SUBTASKS。
   * D1（2026-09-17）：签名放宽为 (sessionId, opts?) ——原一元声明与 ChatManager.ts:824 的
   * 二元实现不一致，PDL 调用只传 sessionId 时 opts 静默丢失，与快路径行为不一致。
   */
  taorLoopFactory?: (
    sessionId: string,
    opts?: TAORLoopFactoryOptions
  ) => TAORLoop;
  /** TAORLoop 依赖注入（callModel / executeTools / persistMessages） */
  deps: TAORLoopDeps;
  /** 会话 ID */
  sessionId: string;
  /** OBS/C3（2026-09-06）：PDL 任务实体 ID（PdcaLauncher 生成 pdca_*，stage 事件携带供编排视图定位） */
  taskId?: string;
  /** OBS/C3（2026-09-06）：所属项目 ID（事件携带供前端按项目过滤） */
  projectId?: string;
  /**
   * P2-2（2026-11-06）：会话工作区路径（与工具 cwd 同源）。
   *
   * 注入后每个步骤 prompt 会带上"所有文件读写以此目录为准"，避免模型声称
   * "没有文件路径/工具"而空转（真机 step1 5 秒即 `step_blocked`）。
   */
  workspacePath?: string;
  /** P0-2（2026-09-06）：pitfall 记录钩子（P1-2 pitfall 注册表接入点；未注入则 no-op，批次隔离） */
  recordPitfall?: (rec: {
    stepId: string;
    taskId?: string;
    description: string;
    error: string;
  }) => void;
  /** 是否启用 LLM 自动分解（默认 false，需显式开启） */
  enableAutoDecompose?: boolean;
  /**
   * D3 二期（2026-11-14）：**按既有计划续跑**（系统级）。
   *
   * 设置后 `run()` 不再走复杂度门 / 分解 / `createPlan`，而是采纳该计划：
   * 已结束步骤跳过、未终态步骤按既有依赖拓扑继续执行（崩溃残留的 `running` 步骤先复位）。
   * 计划不存在或已无未完成步骤 ⇒ 记日志并回退既有路径（不静默假装续跑）。
   *
   * 缺省（`undefined`）⇒ 与改动前逐字一致。
   */
  resumePlanId?: string;
  /**
   * Teamwork P2b（2026-09-06）：历史 pitfall 检索注入（P1-2 读取点）——分解任务首步
   * 启动前取同类失败经验注入 prompt；未注入/返回空则零变化。
   */
  pitfallRetriever?: (ctx: { description: string }) => string;
  /** 分解用 LLM Provider（不指定则只做简单分解） */
  decomposerProvider?: AIProvider;
  /** 步骤进度回调 */
  onStepProgress?: (progress: PlanProgress) => void;
  /** 步骤完成回调 */
  onStepComplete?: (result: StepResult) => void;
  /**
   * T-②05（2026-10-03）：快速路径判据（阈值 + 危险意图正则）。
   *
   * 未注入 ⇒ 构造时经 `resolveFastPathPolicy()` 读 `GlobalConfig.fastPath`（缺省回退默认）。
   * 显式注入供**测试**固定判据（避免依赖全局配置，保证确定性）。
   */
  fastPathPolicy?: FastPathPolicy;
  /**
   * 13-P2-2（2026-10-05）：行为反馈回流——任务结果账本（缺省用全局单例）。
   *
   * 用途：简单路径近期失败率偏高时**升级为分解路径**（见 `behaviorFeedback.ts` 边界）。
   */
  outcomeLedger?: TaskOutcomeLedger;
  /** 13-P2-2：结果分桶键（缺省 `'pdl_default'`；组合根可按 PDCA stage 等传入以细分） */
  outcomeKey?: string;
  /** 13-P2-2：升级判据——最小样本数（缺省 3；样本不足不干预） */
  escalateMinSamples?: number;
  /** 13-P2-2：升级判据——失败率阈值（缺省 0.5） */
  escalateFailureRate?: number;
  /**
   * LRO-11（2026-10-26）：**长任务信号压过长度门**。
   *
   * 真机实证：长任务信号已触发升级（未完成 todo=10），但首条消息只有 39 字 ⇒
   * `classifyTaskComplexity` 判 simple ⇒ 跳过分解、单步直执行，长任务主体仍留在普通
   * 对话循环里。由升级入口（`PdcaLaunchCoordinator.onLongTaskSignal`）置 `true`
   * ⇒ 本次 run **不使用**快速路径（走分解；分解失败再降级直执行）。
   */
  forceDecompose?: boolean;
  /**
   * P0-1（2026-11-10，demand 准入门）：会话处于许愿式（demand）自主度。
   *
   * 语义（与阶段链一致，仅"验收标准前置"一项）：
   * - 分解路径：每个子任务**必须**有可判定验收标准（缺失即 fail-closed，落
   *   `PLAN_CRITERIA_MISSING`），验收标准来自 `TaskDecomposer` 的分解结果；
   * - 单步快路径（`_executeDirect`，无计划步骤）：无步骤可审 ⇒ 不做该前置校验
   *   （与改造前 demand 走阶段链时的 trivial 目标等价，不额外放宽任何工具/权限判定）。
   */
  demand?: boolean;
  /**
   * P0-1 跟进（2026-11-10，真机 `pdca_mw9q1h08`）：**复杂度门只看用户原话**。
   *
   * `run()` 的入参是"用户消息 + 助手计划正文"的增强计划源（P2-2），长度常远超阈值
   * ⇒ 23 字的许愿目标被判 complex、分解成 4 步并全部失败。本字段供调用方传入
   * **用户原话**专供长度/复杂度判定；规划、直接执行、分解仍用 `run()` 的增强源。
   * 缺省（未注入）⇒ 退回 `run()` 入参，行为与改造前一致。
   */
  classificationSource?: string;
  /**
   * LRO-11（2026-10-26）：**执行模式确定回调**（供调用方给用户一条可见提示）。
   *
   * 在真正执行前触发一次：`simple`（单步快速路径）/ `decomposed`（分步）/ `direct`（降级直执行）。
   */
  onModeDecided?: (mode: 'simple' | 'decomposed' | 'direct') => void;
}

/**
 * 2026-11-02：**连续自述受阻熔断阈值**。
 *
 * 触发场景（会话导出实证）：编排被无目标消息触发 ⇒ 分解出 5 个"澄清型"步骤 ⇒
 * 每步都完整跑一次模型循环、都自述"信息不足/阻塞"，最终仍播报"执行完成"。
 * 连续 2 步受阻已足以判定"缺的是同一个前提"，继续跑只会等比例浪费 token 与时间。
 */
export const MAX_CONSECUTIVE_BLOCKED_STEPS = 2;

/**
 * P2-5（2026-11-28，台账 L15584）：一次 run 内**计划级重跑**的步数上限。
 *
 * 每步本身已至多一次（`rerolledStepIds`），此处再加总量闸：多个步骤同时 non_converged 时
 * 只补跑前 N 步，避免"全线重跑"把小故障放大成整轮成本。
 */
export const REROLL_MAX_STEPS_PER_RUN = 3;

/**
 * PR8（#9）：PDL run 级 token 总账上限——多步任务各 step 独立满额预算会导致
 * 总成本 ≈ 单步预算 × 步数而无 run 级护栏。env `PDCA_RUN_MAX_TOKENS`（0 = 不启用，
 * 默认不启用以免改变既有行为；DailyBudget 仍为跨 run 兜底）。
 */
export function pdlRunTokenCap(): number {
  return getRuntimeConfig<number>('tasks.pdca.runMaxTokens');
}

/**
 * 13-P1-1：被依赖阻断（未执行）的步骤明细。

/**
 * 任务复杂度（可持久化枚举标记）
 * 判定结果类型化为枚举，禁止用用户可见字符串正则匹配做业务判断。
 */
export type TaskComplexity = 'simple' | 'complex';

/**
 * 默认快速路径判据（未注入配置 / 配置缺失时的回退）。
 *
 * 取值来自 core 单一事实源 `@modules/types/fastPath`（`config` 默认值同源）：
 *   trimmed 长度 ≤ 60 → simple（覆盖原正则的问候/致谢/短问题 ≤30 与关键词问答 ≤57 场景）；
 *   危险意图 = 删除/移除、发送、写入/覆盖 三类**不可逆**意图（中英文各一组）。
 *
 * ⚠️ 原「冻结基线（灰度 S1-S3 期间不得修改）」的**条件已失效** —— 灰度开关于 2026-09-01
 * 阶段 3 退役（`ChatManager._shouldUseTAORLoop` 固化单一路径）；本值现为**默认值**，
 * 可在 `GlobalConfig.fastPath` 覆盖（T-②05）。
 */
export const DEFAULT_FAST_PATH_POLICY: FastPathPolicy =
  buildFastPathPolicy(null).policy;

/**
 * 复杂度判定 —— 基于结构化特征（消息长度），无正则、无字符串匹配。
 * @param maxSimpleTaskLength 简单任务长度上限（默认取默认判据；运行时由调用方传入配置值）
 */
export function classifyTaskComplexity(
  message: string,
  maxSimpleTaskLength: number = DEFAULT_FAST_PATH_POLICY.maxSimpleTaskLength
): TaskComplexity {
  const length = message.trim().length;
  return length > 0 && length <= maxSimpleTaskLength ? 'simple' : 'complex';
}

/**
 * S3（P1-5 §5 S3）：危险工具意图过滤（安全准入）
 * 删除/发送/写入类工具（delete、send、write 前缀等）后果不可逆——即使任务简单可分解，
 * 无 REVIEW/DECIDE 质量门的快速路径也不适用，必须走经典路径。
 * 保守设计：命中即走经典路径（误报安全，漏报有风险）；本过滤是意图分类，非状态判断，与 CS02 不冲突。
 *
 * @param patterns 危险意图正则（默认取默认判据；运行时由调用方传入配置解析结果）
 */
export function hasDangerousToolIntent(
  message: string,
  patterns: readonly RegExp[] = DEFAULT_FAST_PATH_POLICY.dangerousIntentPatterns
): boolean {
  const text = message.toLowerCase();
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * S3 快速路径准入：复杂度门（simple）且无危险工具意图
 * 供 `ChatManager._shouldUsePlanDrivenLoop` 两层分流第一层复用（与复杂度判定同源）。
 *
 * @param policy 判据（未传 ⇒ 默认判据；生产侧经 `resolveFastPathPolicy()` 读配置）
 */
export function isEligibleForFastPath(
  message: string,
  policy: FastPathPolicy = DEFAULT_FAST_PATH_POLICY
): boolean {
  return (
    classifyTaskComplexity(message, policy.maxSimpleTaskLength) === 'simple' &&
    !hasDangerousToolIntent(message, policy.dangerousIntentPatterns)
  );
}

/**
 * LRO-11（2026-10-26）：快速路径准入的**单一判定**（供 run 与单测共用）。
 *
 * `forceDecompose`（长任务信号触发）**压过**长度门：信号已经说明"这是长任务"，
 * 不能再因为首条消息短而走单步直执行（真机实证：39 字长任务被 60 字长度门判为 simple）。
 */
export function decideSimplePath(input: {
  message: string;
  policy: FastPathPolicy;
  forceDecompose?: boolean;
}): boolean {
  if (input.forceDecompose) return false;
  return (
    classifyTaskComplexity(input.message, input.policy.maxSimpleTaskLength) ===
    'simple'
  );
}

// ─── 13-P1-1 Step 1：soft 路径的显式降级标注 ──────────────

/** `buildPredecessorSummary` 的前驱探针 */
export interface DependencyProbe {
  /** 前驱步骤描述（注入行前缀） */
  description: string;
  /** 前驱已产出正文（无产出 = 空串） */
  output: string;
  /** 前驱执行状态（未执行 / 无记录 = `undefined`） */
  status?: TopoTaskStatus;
}

export function buildPredecessorSummary(probes: readonly DependencyProbe[]): {
  summary: string;
  degraded: string[];
} {
  const lines: string[] = [];
  const degraded: string[] = [];
  for (const probe of probes) {
    if (probe.output) {
      lines.push(`- ${probe.description}：${probe.output.slice(0, 500)}`);
      continue;
    }
    if (probe.status !== 'failed' && probe.status !== 'skipped') continue;
    const statusZh = probe.status === 'failed' ? '执行失败' : '依赖阻断被跳过';
    degraded.push(`${probe.description}（${statusZh}）`);
    lines.push(
      `- ${probe.description}：⚠️ [DEPENDENCY_DEGRADED] 前驱${statusZh}，无可用产出，本步输入可能不完整`
    );
  }
  return { summary: lines.join('\n'), degraded };
}

// ─── 直接执行的暂停/非收敛结果（#1866：终止事实优先于自述/正常返回） ───

export function buildDirectPausedStep(params: {
  userMessage: string;
  startTime: number;
  turnCount: number;
  totalTokens: number;
}): StepResult {
  return {
    stepId: 'direct',
    description: params.userMessage.slice(0, 100),
    state: 'failed',
    paused: true,
    output: '',
    error: '等待工具审批：批准后会自动续跑（本轮不计完成）',
    durationMs: Date.now() - params.startTime,
    turnCount: params.turnCount ?? 0,
    tokenCount: params.totalTokens ?? 0,
  };
}

export interface DirectNonConvergedOutcome {
  note: string;
  durationMs: number;
  step: StepResult;
}

export function buildAndEmitDirectNonConvergedOutcome(params: {
  userMessage: string;
  startTime: number;
  terminationReason?: string;
  turnCount: number;
  totalTokens: number;
  sessionId: string;
  taskId?: string;
  projectId?: string;
  planId?: string;
}): DirectNonConvergedOutcome {
  const { userMessage, startTime, terminationReason, turnCount, totalTokens } =
    params;
  // isNonConvergedTermination 已保证 reason 非空；这里的兜底仅用于类型收敛，
  // 不使用状态机词汇（unknown 属于登记状态字面量）。
  const reason = terminationReason ?? 'unspecified';
  const resolvedTurnCount = turnCount ?? 0;
  const note = `[NON_CONVERGED:${reason}] 直接执行未在预算内收敛（turns=${resolvedTurnCount}）`;
  const durationMs = Date.now() - startTime;
  const context = {
    sessionId: params.sessionId,
    taskId: params.taskId,
    projectId: params.projectId,
    planId: params.planId,
  };
  void emitPdcaLiveEvent('pdca:stage:phase', context, {
    stage: 'execute',
    status: 'failed',
    percent: 100,
    completedSteps: 0,
    totalSteps: 1,
    tokenCost: totalTokens,
    durationMs,
  });
  void emitPdcaLiveEvent('pdca:stage:complete', context, {
    stage: 'execute',
    status: 'failed',
    message: note,
  });
  return {
    note,
    durationMs,
    step: {
      stepId: 'direct',
      description: userMessage.slice(0, 100),
      state: 'failed',
      output: '',
      error: note,
      durationMs,
      turnCount: resolvedTurnCount,
      tokenCount: totalTokens ?? 0,
    },
  };
}
