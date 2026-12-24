/**
 * 会话统计内核合并：先扣除内核承载会话在旧存储中的旧计数，再叠加内核投影统计，
 * 避免内核-only/切换会话消息数为 0 或重复计数。
 */
import type { SessionStats } from "../types/UnifiedSession.js";

export async function mergeKernelSessionStats(params: {
  base: SessionStats;
  kernelStats: SessionStats;
  getOldStats: (sessionId: string) => Promise<SessionStats>;
}): Promise<SessionStats> {
  const { base, kernelStats, getOldStats } = params;
  let subtractSessions = 0;
  let subtractMessages = 0;
  let subtractActive = 0;
  let subtractArchived = 0;
  for (const id of kernelStats.sessions ?? []) {
    const old = await getOldStats(id);
    if (old.totalSessions > 0) {
      subtractSessions += old.totalSessions;
      subtractMessages += old.totalMessages;
      subtractActive += old.activeSessions;
      subtractArchived += old.archivedSessions;
    }
  }
  const mergedIds = new Set<string>(base.sessions ?? []);
  for (const id of kernelStats.sessions ?? []) {
    mergedIds.delete(id);
    mergedIds.add(id);
  }
  return {
    totalSessions:
      base.totalSessions - subtractSessions + kernelStats.totalSessions,
    activeSessions:
      base.activeSessions - subtractActive + kernelStats.activeSessions,
    archivedSessions:
      base.archivedSessions - subtractArchived + kernelStats.archivedSessions,
    averageSessionDuration: base.averageSessionDuration,
    totalMessages:
      base.totalMessages - subtractMessages + kernelStats.totalMessages,
    ...(base.lastActivityAt !== undefined
      ? { lastActivityAt: base.lastActivityAt }
      : {}),
    sessions: [...mergedIds],
  };
}
