/**
 * 统一路由决策事件记录端口（#1619，2026-12-28）
 *
 * 路由决策计算依赖 app 层任务信号（复杂度/研究意图/快速路径策略），而子代理 / PDCA
 * 等入口位于包或任务层，不能反向 import app。此处只定义**记录端口**：由 app 组合根
 * 注入真实实现（计算 RouteDecision 并写 `route/decision` 会话事件），各入口按文本上报。
 */
export type RouteDecisionSource = 'chat' | 'pdca' | 'subagent';

export interface RouteDecisionRecordInput {
  sessionId: string;
  text: string;
  source: RouteDecisionSource;
}

export type RouteDecisionRecorder = (
  input: RouteDecisionRecordInput
) => Promise<void> | void;

let routeDecisionRecorder: RouteDecisionRecorder | null = null;

export function registerRouteDecisionRecorder(
  recorder: RouteDecisionRecorder | null | undefined
): void {
  routeDecisionRecorder = recorder ?? null;
}

export function getRouteDecisionRecorder(): RouteDecisionRecorder | undefined {
  return routeDecisionRecorder ?? undefined;
}

/** 上报一次路由决策（未注册记录器 ⇒ no-op；永不影响主流程） */
export async function recordRouteDecision(
  input: RouteDecisionRecordInput
): Promise<void> {
  if (!routeDecisionRecorder) return;
  if (!input.sessionId || !input.text.trim()) return;
  try {
    await routeDecisionRecorder(input);
  } catch {
    // @ignore-catch — 路由遥测失败不阻断聊天/子代理/PDCA 主流程
  }
}
