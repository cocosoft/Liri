/**
 * 路由任务类别与专用预设映射（#1619，2026-12-28）
 *
 * 从统一路由决策（RouteDecision）派生任务类别，再映射到现有模型路由 TaskType；
 * 不新增运行时/角色，复用既有 ModelRouter 任务分工与权限体系。
 */

export const ROUTE_TASK_CATEGORIES = [
  'coding',
  'research',
  'agent',
  'general',
] as const;

export type RouteTaskCategory = (typeof ROUTE_TASK_CATEGORIES)[number];

/** 仅使用既有 ModelRouter TaskType，避免第二套模型路由词表 */
export type PresetModelTaskType = 'chat' | 'coding' | 'agent';

export interface RouteTaskPreset {
  presetId: RouteTaskCategory;
  modelTaskType: PresetModelTaskType;
}

export const ROUTE_TASK_PRESETS: Readonly<
  Record<RouteTaskCategory, RouteTaskPreset>
> = {
  coding: { presetId: 'coding', modelTaskType: 'coding' },
  research: { presetId: 'research', modelTaskType: 'agent' },
  agent: { presetId: 'agent', modelTaskType: 'agent' },
  general: { presetId: 'general', modelTaskType: 'chat' },
};

export interface RouteTaskCategoryInput {
  mode: 'plan_driven' | 'code_mode' | 'standard';
  dangerousTool: boolean;
  researchIntent: boolean;
}

/**
 * 由既有路由信号派生任务类别（确定性、可回放）：
 * research 意图优先 → code_mode → plan_driven/危险工具（agent）→ general。
 */
export function classifyRouteTaskCategory(
  input: RouteTaskCategoryInput
): RouteTaskCategory {
  if (input.researchIntent) return 'research';
  if (input.mode === 'code_mode') return 'coding';
  if (input.mode === 'plan_driven' || input.dangerousTool) return 'agent';
  return 'general';
}

export function resolveRouteTaskPreset(
  category: RouteTaskCategory
): RouteTaskPreset {
  return ROUTE_TASK_PRESETS[category];
}
