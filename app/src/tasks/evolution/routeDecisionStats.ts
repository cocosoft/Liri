/**
 * 路由决策遥测聚合（#1619，2026-12-28）
 *
 * 只读、纯函数：消费每轮 `route/decision` 事件（log-only），按事件条数统计
 * mode / taskCategory / modelTaskType / reasons，供路由与模式收益评测基线使用。
 */
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';

type RouteDecisionPayload = LiriEventMap['route/decision'];

export interface RouteDecisionSessionInput {
  sessionId: string;
  events: readonly LiriEvent[];
}

export interface RouteDecisionSummary {
  sessionsScanned: number;
  events: number;
  sessionsWithDecision: number;
  byMode: Record<'plan_driven' | 'code_mode' | 'standard', number>;
  byTaskCategory: Record<'coding' | 'research' | 'agent' | 'general', number>;
  byModelTaskType: Record<'chat' | 'coding' | 'agent', number>;
  byReason: Record<string, number>;
}

export function summarizeRouteDecisions(
  sessions: readonly RouteDecisionSessionInput[]
): RouteDecisionSummary {
  const withDecision = new Set<string>();
  const byMode = { plan_driven: 0, code_mode: 0, standard: 0 };
  const byTaskCategory = {
    coding: 0,
    research: 0,
    agent: 0,
    general: 0,
  };
  const byModelTaskType = { chat: 0, coding: 0, agent: 0 };
  const byReason: Record<string, number> = {};
  let events = 0;
  for (const { sessionId, events: sessionEvents } of sessions) {
    for (const event of sessionEvents) {
      if (event.type !== 'route/decision') continue;
      const data = event.data as RouteDecisionPayload;
      events += 1;
      withDecision.add(sessionId);
      byMode[data.mode] = (byMode[data.mode] ?? 0) + 1;
      byTaskCategory[data.taskCategory] =
        (byTaskCategory[data.taskCategory] ?? 0) + 1;
      byModelTaskType[data.modelTaskType] =
        (byModelTaskType[data.modelTaskType] ?? 0) + 1;
      for (const reason of data.reasons) {
        byReason[reason] = (byReason[reason] ?? 0) + 1;
      }
    }
  }
  return {
    sessionsScanned: sessions.length,
    events,
    sessionsWithDecision: withDecision.size,
    byMode,
    byTaskCategory,
    byModelTaskType,
    byReason,
  };
}
