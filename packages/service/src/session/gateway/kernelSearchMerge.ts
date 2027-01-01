/**
 * 会话列表筛选谓词（SessionGateway.listSessions 过滤使用）。
 * 旧搜索/统计合并辅助已随 kernel-only 改造退休（#2932）。
 */
import type { UnifiedSession, SessionFilter } from '../types/UnifiedSession.js';

/** 与旧存储 matchesFilter 同口径的会话筛选（会话列表合并后统一应用）。 */
export function matchesSessionFilter(
  session: UnifiedSession,
  filter: SessionFilter
): boolean {
  if (filter.type && session.type !== filter.type) return false;
  if (filter.status && session.status !== filter.status) return false;
  if (filter.agentId && session.agentId !== filter.agentId) return false;
  if (filter.startDate && session.createdAt < filter.startDate) return false;
  if (filter.endDate && session.createdAt > filter.endDate) return false;
  return true;
}
