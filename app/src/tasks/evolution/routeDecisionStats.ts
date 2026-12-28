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
  byTaskCategory: Record<
    | 'coding'
    | 'research'
    | 'agent'
    | 'general'
    | 'explore'
    | 'plan'
    | 'verification'
    | 'translation',
    number
  >;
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
    explore: 0,
    plan: 0,
    verification: 0,
    translation: 0,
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

export interface RouteDecisionOutcomeSummary {
  sessionsScanned: number;
  events: number;
  totalCostUsd: number;
  totalLatencyMs: number;
  successCount: number;
  failureCount: number;
  gateFailures: number;
  userCorrections: number;
  byMode: Record<string, number>;
  byTaskCategory: Record<string, number>;
  byPreset: Record<string, number>;
  byRole: Record<string, number>;
  bySource: Record<string, number>;
  byReason: Record<string, number>;
}

/**
 * #1619 扩展遥测：在基础计数之外聚合成本/延迟/成功/门禁/用户纠偏/预设/来源维度。
 * 可选字段缺省时不臆造（只累计真实写入的值）。
 */
export function summarizeRouteDecisionOutcomes(
  sessions: readonly RouteDecisionSessionInput[]
): RouteDecisionOutcomeSummary {
  const summary: RouteDecisionOutcomeSummary = {
    sessionsScanned: sessions.length,
    events: 0,
    totalCostUsd: 0,
    totalLatencyMs: 0,
    successCount: 0,
    failureCount: 0,
    gateFailures: 0,
    userCorrections: 0,
    byMode: {},
    byTaskCategory: {},
    byPreset: {},
    byRole: {},
    bySource: {},
    byReason: {},
  };
  const bump = (bucket: Record<string, number>, key: string | undefined) => {
    if (!key) return;
    bucket[key] = (bucket[key] ?? 0) + 1;
  };
  for (const { events: sessionEvents } of sessions) {
    for (const event of sessionEvents) {
      if (event.type !== 'route/decision') continue;
      const data = event.data as RouteDecisionPayload & {
        costUsd?: number;
        latencyMs?: number;
        success?: boolean;
        gateResult?: string;
        userCorrection?: boolean;
        presetId?: string;
        role?: string;
        source?: string;
      };
      summary.events += 1;
      bump(summary.byMode, data.mode);
      bump(summary.byTaskCategory, data.taskCategory);
      bump(summary.byPreset, data.presetId ?? data.taskCategory);
      bump(summary.byRole, data.role);
      bump(summary.bySource, data.source ?? 'chat');
      for (const reason of data.reasons ?? []) bump(summary.byReason, reason);
      if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd)) {
        summary.totalCostUsd += data.costUsd;
      }
      if (
        typeof data.latencyMs === 'number' &&
        Number.isFinite(data.latencyMs)
      ) {
        summary.totalLatencyMs += data.latencyMs;
      }
      if (data.success === true) summary.successCount += 1;
      if (data.success === false) summary.failureCount += 1;
      if (data.gateResult === 'failed') summary.gateFailures += 1;
      if (data.userCorrection === true) summary.userCorrections += 1;
    }
  }
  return summary;
}
