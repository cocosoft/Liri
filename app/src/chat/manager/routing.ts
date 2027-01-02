// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * routing — 编排分流决策（issue #19 · Cut H，2026-10-29）
 *
 * 迁出来源：`ChatManager._shouldUsePlanDrivenLoop` / `_shouldUseCodeMode` /
 * `_hashMessage` / `_codeModeTrafficPercent`（合计约 45 行）。
 *
 * 三者都是**纯决策**（只读配置/feature/env，无会话状态）⇒ 外移为模块函数，
 * 装配侧直连（`facadeWiring` 的 `shouldUsePlanDrivenLoop` / `shouldUseCodeMode` 端口）。
 *
 * 行为不变：
 * - PlanDrivenLoop 分流仍是**配置驱动**（`GlobalConfig.fastPath`，缺省回退原冻结基线），
 *   debug 日志字段（preview/complexity/dangerousTool）逐字保留；
 * - Code Mode 灰度仍按 message 粒度 hash 判定；`CODE_MODE` 关闭恒 `false`。
 *
 * ⚠️ 与原实现的唯一差别（如实）：`CODE_MODE_TRAFFIC_PERCENT` 由"实例构造时读一次"改为
 * "首次决策时读一次并缓存"（env 在本进程生命周期内不变，实测无行为差异；
 * 且避免了模块加载早于 env 注入时读到空值）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { feature as coreFeature } from '@openliri/kernel';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  classifyTaskComplexity,
  hasDangerousToolIntent,
  isEligibleForFastPath,
  resolveFastPathPolicy,
} from '@modules/tasks';
import { hasResearchIntent } from '../taskIntent';
import {
  classifyRouteTaskCategory,
  resolveRouteTaskPreset,
  type PresetModelTaskType,
  type RouteTaskCategory,
} from '@shared/utils/routeTaskPreset';

const logger = getLogger('chat:manager');

let codeModeTrafficPercentCache: number | null = null;

/** CM-6（2026-08-25）：Code Mode 自动分流灰度百分比（0~100，默认 0） */
function codeModeTrafficPercent(): number {
  if (codeModeTrafficPercentCache !== null) return codeModeTrafficPercentCache;
  const raw = getRuntimeConfig<string>('chat.codeModeTrafficPercent');
  const val = raw && !isNaN(Number(raw)) ? Number(raw) : 0;
  codeModeTrafficPercentCache = Math.min(100, Math.max(0, val));
  return codeModeTrafficPercentCache;
}

/** message 粒度 hash（S3：字符串散列 → 0~99，避开 sessionId 偏差） */
export function hashMessage(message: string): number {
  let hash = 0;
  for (let i = 0; i < message.length; i++) {
    hash = (hash * 31 + message.charCodeAt(i)) >>> 0;
  }
  return hash % 100;
}

/** 统一路由模式（#1619：每轮 RouteDecision 的唯一取值域） */
export type RouteDecisionMode = 'plan_driven' | 'code_mode' | 'standard';

export interface RouteDecision {
  /** 优先展示的编排模式：code_mode 命中 > plan_driven 快速路径 > standard */
  mode: RouteDecisionMode;
  /** 结构化决策原因（可观测/回放，不靠文案匹配） */
  reasons: string[];
  /** #1619：任务类别 → 专用预设映射（复用既有 ModelRouter TaskType） */
  taskCategory: RouteTaskCategory;
  modelTaskType: PresetModelTaskType;
  /** #1619：专用预设的可回放维度（提示词/工具面/角色/模型覆盖/置信度） */
  presetId: RouteTaskCategory;
  role: string;
  promptFragment: string;
  toolSurface: readonly string[] | 'all';
  subagentRole?: string;
  modelOverride?: { routeKey?: 'chat' | 'coding'; model?: string };
  confidence: number;
  complexity: string;
  dangerousTool: boolean;
  planDrivenEligible: boolean;
  codeModeEnabled: boolean;
  codeModeHit: boolean;
  codeModeTrafficPercent: number;
  codeModeHash: number;
}

function computeRouteDecision(message: string): RouteDecision {
  const policy = resolveFastPathPolicy();
  const complexity = classifyTaskComplexity(
    message,
    policy.maxSimpleTaskLength
  );
  const dangerousTool = hasDangerousToolIntent(
    message,
    policy.dangerousIntentPatterns
  );
  const planDrivenEligible = isEligibleForFastPath(message, policy);
  const codeModeEnabled = coreFeature('CODE_MODE');
  const percent = codeModeTrafficPercent();
  const hash = hashMessage(message);
  const codeModeHit =
    codeModeEnabled && (percent >= 100 || (percent > 0 && hash < percent));
  const mode: RouteDecisionMode = codeModeHit
    ? 'code_mode'
    : planDrivenEligible
      ? 'plan_driven'
      : 'standard';
  const researchIntent = hasResearchIntent(message);
  const translationIntent =
    /(翻译|translate|translation|本地化|localize)/i.test(message);
  const verificationIntent =
    /(验证|验收|回归|verify|verification|acceptance)/i.test(message);
  const exploreIntent = /(探索|排查|定位|explore|exploration)/i.test(message);
  const planIntent = /(计划|plan|roadmap)/i.test(message);
  const taskCategory = classifyRouteTaskCategory({
    mode,
    dangerousTool,
    researchIntent,
    translationIntent,
    verificationIntent,
    exploreIntent,
    planIntent,
  });
  const preset = resolveRouteTaskPreset(taskCategory);
  const reasons: string[] = [];
  reasons.push(codeModeEnabled ? 'code_mode_enabled' : 'code_mode_disabled');
  if (codeModeEnabled) {
    reasons.push(
      percent >= 100
        ? 'code_mode_traffic_all'
        : percent <= 0
          ? 'code_mode_traffic_zero'
          : `code_mode_hash:${hash}<${percent}`
    );
  }
  reasons.push(
    planDrivenEligible ? 'fast_path_eligible' : 'fast_path_ineligible'
  );
  if (dangerousTool) reasons.push('dangerous_tool');
  if (researchIntent) reasons.push('research_intent');
  reasons.push(`task_preset:${preset.presetId}`);
  const confidence =
    mode === 'code_mode'
      ? 0.9
      : researchIntent
        ? 0.9
        : mode === 'plan_driven'
          ? 0.75
          : 0.6;
  return {
    mode,
    reasons,
    taskCategory,
    modelTaskType: preset.modelTaskType,
    presetId: preset.presetId,
    role: preset.role,
    promptFragment: preset.promptFragment,
    toolSurface: preset.toolAllowlist ? [...preset.toolAllowlist] : 'all',
    ...(preset.subagentRole ? { subagentRole: preset.subagentRole } : {}),
    ...(preset.modelOverride ? { modelOverride: preset.modelOverride } : {}),
    confidence,
    complexity,
    dangerousTool,
    planDrivenEligible,
    codeModeEnabled,
    codeModeHit,
    codeModeTrafficPercent: percent,
    codeModeHash: hash,
  };
}

/** 每轮统一路由决策（#1619；纯函数、无状态、可回放） */
export function resolveRouteDecision(message: string): RouteDecision {
  return computeRouteDecision(message);
}

/**
 * 是否走 PlanDrivenLoop（复杂任务编排）。
 *
 * T-②05（2026-10-03）：判据改为**配置驱动**（GlobalConfig.fastPath；缺省回退原冻结基线）。
 */
export function shouldUsePlanDrivenLoop(message: string): boolean {
  const decision = computeRouteDecision(message);
  if (!decision.planDrivenEligible) {
    logger.debug('PlanDrivenLoop 分流：复杂度门/危险工具筛除', {
      messagePreview: message.slice(0, 50),
      complexity: decision.complexity,
      dangerousTool: decision.dangerousTool,
    });
    return false;
  }
  return true;
}

/**
 * CM-6：Code Mode 分流决策（与 `shouldUsePlanDrivenLoop` 平级）
 * `CODE_MODE` feature 关闭 → 恒 false（不注入 code_run 建议）；
 * 灰度命中表示"本轮建议走 code_run 编排"（用于与 PDCA launch 互斥）。
 * 工具注册/模型显式选择 code_run 不受此函数控制（优先级更高）。
 */
export function shouldUseCodeMode(message: string): boolean {
  const decision = computeRouteDecision(message);
  if (!decision.codeModeEnabled) return false;
  if (decision.codeModeTrafficPercent >= 100) return true;
  if (decision.codeModeTrafficPercent <= 0) return false;
  logger.info('Code Mode 分流', {
    messagePreview: message.slice(0, 50),
    hash: decision.codeModeHash,
    trafficPercent: decision.codeModeTrafficPercent,
    shouldUse: decision.codeModeHit,
  });
  return decision.codeModeHit;
}
