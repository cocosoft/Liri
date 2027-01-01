// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * orchestrationDecision.ts — 统一编排决策表（O1-1 / `agent-orchestration-gap-remediation`）
 *
 * 单一纯函数决策点：把现有分散在各入口的「该不该进入某个编排引擎」收敛为
 * `decision / reason / source / gate / projectId / idempotencyKey / targetEngine`。
 *
 * 设计约束：
 * - **纯函数**：不读配置、不写事件、不启动引擎（副作用仍由各入口既有实现承担，
 *   复用 `route/decision`、`pdca:decision`、`pattern/decision`，不新增事件体系）；
 * - **复用既有判定**：长任务闸门直接调用 `shouldEscalateLongTask`；意图/模式识别仍由
 *   `taskIntent.ts` / `PatternSelector.ts` 提供，本表只收事实与门控结果；
 * - **门控缺省对齐内核静态默认**：COMPETITIVE_STRATEGY=false、PRO_SWARM=false、
 *   SELF_VERIFY_PATTERN=true（调用方应传 `resolveFeatureGate(flag)` 的当前真值）。
 */

import {
  LONG_TASK_ESCALATION_MIN_USER_TURNS,
  shouldEscalateLongTask,
} from './longTaskEscalation';

/** 进入决策表的入口/触发来源 */
export type OrchestrationEntry =
  | 'explicit_goal'
  | 'research_intent'
  | 'verify_refine'
  | 'long_task_signal'
  | 'agent_tasks'
  | 'council_complex'
  | 'normal_chat';

/** 决策结论 */
export type OrchestrationDecisionKind =
  | 'launch_pdca'
  | 'launch_research'
  | 'apply_verify_recipe'
  | 'escalate_swarm'
  | 'trigger_council'
  | 'normal_chat'
  | 'gated_noop';

/** 目标执行引擎 */
export type OrchestrationTargetEngine =
  | 'pdca_pdl'
  | 'pdca_stage_chain'
  | 'research_orchestrator'
  | 'verify_recipe'
  | 'swarm'
  | 'council'
  | 'chat_loop'
  | 'none';

/** 门控快照（统一形状；`flag` 与真实开关/设置同名） */
export interface OrchestrationGateSnapshot {
  flag: string;
  enabled: boolean;
}

/** 决策表输入：只收事实与门控结果，不自行读配置/意图 */
export interface OrchestrationDecisionInput {
  /** 本轮文本（仅作透传/审计，不在此做字符串匹配） */
  text?: string;
  /** 指定入口；缺省按 `explicit_goal > research > verify > long_task > agent_tasks > council > normal` 推断 */
  entry?: OrchestrationEntry;
  signals?: {
    explicitGoal?: boolean;
    longTask?: boolean;
    research?: boolean;
    verifyOrRefine?: boolean;
    agentTasks?: boolean;
    complexQuestion?: boolean;
  };
  gates?: {
    COMPETITIVE_STRATEGY?: boolean;
    SELF_VERIFY_PATTERN?: boolean;
    PRO_SWARM?: boolean;
  };
  /** 研究模式选择层结果（`instantiatePattern` 的装配状态/路由） */
  researchPatternReady?: boolean;
  researchPatternRoute?: string;
  /** 长任务入口事实 */
  codeMode?: boolean;
  userMessageCount?: number;
  pendingTodoCount?: number;
  autoEscalationEnabled?: boolean;
  /** PDCA 路径（既有 `_shouldUsePlanDrivenLoop` 的结论） */
  planDriven?: boolean;
  /** 透传字段 */
  projectId?: string;
  idempotencyKey?: string;
}

/** 决策表输出（统一可观测形状） */
export interface OrchestrationDecision {
  decision: OrchestrationDecisionKind;
  reason: string;
  source: OrchestrationEntry;
  gate?: OrchestrationGateSnapshot;
  projectId?: string;
  idempotencyKey?: string;
  targetEngine: OrchestrationTargetEngine;
}

function inferEntry(input: OrchestrationDecisionInput): OrchestrationEntry {
  if (input.entry) return input.entry;
  const s = input.signals ?? {};
  if (s.explicitGoal) return 'explicit_goal';
  if (s.research) return 'research_intent';
  if (s.verifyOrRefine) return 'verify_refine';
  if (s.longTask) return 'long_task_signal';
  if (s.agentTasks) return 'agent_tasks';
  if (s.complexQuestion) return 'council_complex';
  return 'normal_chat';
}

function pdcaEngine(planDriven: boolean | undefined): OrchestrationTargetEngine {
  return planDriven === true ? 'pdca_pdl' : 'pdca_stage_chain';
}

/**
 * 统一编排决策（纯函数）。
 *
 * @example
 * const d = decideOrchestrationRoute({
 *   entry: 'long_task_signal',
 *   signals: { longTask: true },
 *   codeMode: false,
 *   userMessageCount: 2,
 *   autoEscalationEnabled: true,
 *   projectId: 'proj-1',
 *   idempotencyKey: 'session|u1',
 * });
 */
export function decideOrchestrationRoute(
  input: OrchestrationDecisionInput
): OrchestrationDecision {
  const source = inferEntry(input);
  const signals = input.signals ?? {};
  const base = {
    source,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };

  switch (source) {
    case 'explicit_goal': {
      if (signals.explicitGoal === false) {
        return {
          ...base,
          decision: 'normal_chat',
          reason: 'no-explicit-goal',
          targetEngine: 'chat_loop',
        };
      }
      return {
        ...base,
        decision: 'launch_pdca',
        reason: 'explicit-goal',
        targetEngine: pdcaEngine(input.planDriven),
      };
    }

    case 'research_intent': {
      const gateEnabled = input.gates?.COMPETITIVE_STRATEGY === true;
      const gate: OrchestrationGateSnapshot = {
        flag: 'COMPETITIVE_STRATEGY',
        enabled: gateEnabled,
      };
      if (signals.research !== true) {
        return {
          ...base,
          decision: 'normal_chat',
          reason: 'no-research-intent',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (!gateEnabled) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'feature-gate-disabled:COMPETITIVE_STRATEGY',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (input.researchPatternReady === false) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'research-pattern-unavailable',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (
        input.researchPatternRoute !== undefined &&
        input.researchPatternRoute !== 'research'
      ) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'research-pattern-route-mismatch',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      return {
        ...base,
        decision: 'launch_research',
        reason: 'research-intent',
        gate,
        targetEngine: 'research_orchestrator',
      };
    }

    case 'verify_refine': {
      // 静态默认 true（与 kernel FEATURE_FLAGS.SELF_VERIFY_PATTERN 对齐）
      const gateEnabled = input.gates?.SELF_VERIFY_PATTERN !== false;
      const gate: OrchestrationGateSnapshot = {
        flag: 'SELF_VERIFY_PATTERN',
        enabled: gateEnabled,
      };
      if (signals.verifyOrRefine !== true) {
        return {
          ...base,
          decision: 'normal_chat',
          reason: 'no-verify-refine-intent',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (!gateEnabled) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'feature-gate-disabled:SELF_VERIFY_PATTERN',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      return {
        ...base,
        decision: 'apply_verify_recipe',
        reason: 'verify-refine-intent',
        gate,
        targetEngine: 'verify_recipe',
      };
    }

    case 'long_task_signal': {
      const autoEnabled = input.autoEscalationEnabled !== false;
      const gate: OrchestrationGateSnapshot = {
        flag: 'LONG_TASK_AUTO_ESCALATION',
        enabled: autoEnabled,
      };
      if (!autoEnabled) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'auto-escalation-disabled',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      const longTask = signals.longTask === true;
      const codeMode = input.codeMode === true;
      const userMessageCount = input.userMessageCount ?? 0;
      if (!longTask) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'not-long-task',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (codeMode) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'code-mode',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (userMessageCount < LONG_TASK_ESCALATION_MIN_USER_TURNS) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'insufficient-user-turns',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      // 复用既有闸门（单一事实源）；与上方分项判定等价，防两处规则漂移
      if (
        !shouldEscalateLongTask({
          longTask,
          codeMode,
          userMessageCount,
        })
      ) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'long-task-gate-rejected',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      return {
        ...base,
        decision: 'launch_pdca',
        reason: 'long-task-signal',
        gate,
        targetEngine: pdcaEngine(input.planDriven),
      };
    }

    case 'agent_tasks': {
      // 静态默认 false（与 kernel FEATURE_FLAGS.PRO_SWARM 对齐）
      const gateEnabled = input.gates?.PRO_SWARM === true;
      const gate: OrchestrationGateSnapshot = {
        flag: 'PRO_SWARM',
        enabled: gateEnabled,
      };
      if (signals.agentTasks !== true) {
        return {
          ...base,
          decision: 'normal_chat',
          reason: 'no-agent-tasks',
          gate,
          targetEngine: 'chat_loop',
        };
      }
      if (!gateEnabled) {
        return {
          ...base,
          decision: 'gated_noop',
          reason: 'feature-gate-disabled:PRO_SWARM',
          gate,
          targetEngine: 'none',
        };
      }
      return {
        ...base,
        decision: 'escalate_swarm',
        reason: 'agent-tasks',
        gate,
        targetEngine: 'swarm',
      };
    }

    case 'council_complex': {
      if (signals.complexQuestion !== true) {
        return {
          ...base,
          decision: 'normal_chat',
          reason: 'not-complex',
          targetEngine: 'chat_loop',
        };
      }
      return {
        ...base,
        decision: 'trigger_council',
        reason: 'complex-question',
        targetEngine: 'council',
      };
    }

    case 'normal_chat':
    default:
      return {
        ...base,
        decision: 'normal_chat',
        reason: 'normal-chat',
        targetEngine: 'chat_loop',
      };
  }
}
